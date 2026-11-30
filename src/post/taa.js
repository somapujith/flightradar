// "aero-12-taa": temporal anti-aliasing (high / ultra tiers). Kills the crawl / shimmer of thin
// runway paint, sub-pixel light sprites and thin building edges while the camera moves.
//
// Jitter: a 16-sample Halton(2,3) sub-pixel offset. Cesium's PerspectiveFrustum.xOffset cannot be
// used directly: Scene renders through per-sub-frustum working copies and PerspectiveFrustum.clone
// drops the offsets (only the sky would move), and the offset is in near-plane units, so one value
// would jitter every sub-frustum by a different angle. Instead uniformState.updateFrustum is wrapped:
// every frustum the main render pass sets gets its own off-centre offset scaled by its own near
// plane (= the same NDC shift in every sub-frustum, log depth untouched). Pick passes (scene.pick,
// drillPick, pickFromRay), shadow-map cameras and the camera object itself are never jittered.
// The jitter only runs on frames the resolve is certain to process (stage linked, program warm).
//
// Resolve (own draw into a persistent RGBA16F history, ping-pong): velocity from the depth buffer
// (closest depth of the 3x3, current un-jittered vs previous un-jittered view-projection, combined
// on the CPU in double precision); rigid per-object motion for the moving aircraft that hold a 3D
// model (airframe box in the model frame + last frame's model matrix: the drone cam's subject and
// taxiing / landing traffic stay sharp instead of being rejected or ghosting); per-label screen
// motion for moving aircraft labels (screen-space, no depth of their own); Catmull-Rom history
// fetch, variance clipping in YCoCg, disocclusion rejection against the history's stored view
// depth, motion-adaptive feedback. It runs on the tonemapped, display-referred image (after
// Cesium's tonemapper), so bright HDR lights are already compressed and cannot dominate the
// history and smear. Output pass: contrast-adaptive sharpening (CAS) of the resolved image (the
// history itself stays unsharpened so sharpening never accumulates).
// Still camera: the jitter keeps running and the history converges (feedback ramps 0.92 -> 0.975,
// a running mean over the 16-sample cycle; still pixels clip against the plain min / max box) into a
// supersampled, stable still instead of switching jitter off - no pop between an aliased "still"
// and an anti-aliased "moving" look, and screenshots get the converged image (measured crisper than
// the MSAA + FXAA image).
//
// Place in the chain: right after the volumetric clouds (aero-10, own temporal resolve, its
// composite edges get anti-aliased too), before the heat haze (aero-20: its shimmer is the effect),
// shafts, DOF, motion blur and grade (camera / lens effects on a stable image). FXAA is off while
// TAA runs (builtins.js); MSAA stays tiered. Off: low / medium tiers, the diorama (its stages after
// ours rebuild world-anchored water / cloud patterns from depth and would crawl with the jitter),
// window.__post.bypass(). Kept on with prefers-reduced-motion: the jitter is sub-pixel and fully
// resolved, and TAA removes flicker rather than adding motion.
// Debug: window.__post.taa.debug = 1 velocity, 2 history weight, 3 object / label masks,
// 4 |TAA - current| x4 (ghost finder); .off = true for A/B; .sharp (CAS 0..1).
import * as Cesium from "cesium";
import { TAA_RESOLVE, TAA_OUTPUT } from "./glsl.js";

const { Cartesian2, Cartesian3, Cartesian4, Matrix4 } = Cesium;

export const STAGE_NAME = "aero-12-taa";
export const MAX_OBJ = 8;
export const MAX_LAB = 16;
const N_JIT = 16;
const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const JIT = Array.from({ length: N_JIT }, (_, i) => [halton(i + 1, 2) - 0.5, halton(i + 1, 3) - 0.5]);
const sM = new Matrix4(), sM2 = new Matrix4(), s2 = new Cartesian2();
const sRect = new Cesium.BoundingRectangle();

export class Taa {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    const ctx = this.scene.context;
    this.supported = !!(ctx?.webgl2 && Cesium.Framebuffer && Cesium.Texture && Cesium.ShaderSource && ctx.halfFloatingPointTexture && ctx.colorBufferHalfFloat);
    this.failed = false;
    this.want = false;     // tier / mode wants TAA
    this.active = false;   // jittering this frame (only while the resolve is warm and will run)
    this.ran = false;      // resolved this frame (the output pass shows the history)
    this.jit = new Cartesian2();
    this.idx = 0;
    // per-frame uniforms
    this.curP = new Matrix4();
    this.reproj = new Matrix4();
    this.prevVP = new Matrix4();
    this.prevV = new Matrix4();
    this.prevP = new Matrix4();
    this.prevPos = new Cartesian3();
    this.prevDir = new Cartesian3();
    this.hasPrev = false;
    this.k = new Cartesian4(0, 0.92, 0.85, 0); // x history on, y feedback (still), z feedback (moving), w debug
    this.g = new Cartesian2(1.35, 0.95);         // clip box width (sigmas): still pixels, moving pixels
    this.still = 0;                              // frames the camera has not moved
    this.sharp = 0.25;
    this.feedback = [0.92, 0.85, 0.975]; // still pixels, moving pixels, still camera (converged)
    this.debug = 0; // 1 velocity, 2 history weight / rejection, 3 moving-object mask, 4 |TAA - current| x4
    this.off = false; // debug / A-B switch (window.__post.taa.off = true)
    this.objInv = Array.from({ length: MAX_OBJ }, () => new Matrix4());
    this.objPrev = Array.from({ length: MAX_OBJ }, () => new Matrix4());
    this.objBox = Array.from({ length: MAX_OBJ }, () => new Cartesian4());
    this.objN = 0;
    this.prevModel = new WeakMap(); // aircraft entry -> { M, s, f } of the last rendered frame
    // aircraft labels: screen rectangle (uv) + screen motion (uv / frame) of the labels that moved
    this.labRect = Array.from({ length: MAX_LAB }, () => new Cartesian4());
    this.labVel = Array.from({ length: MAX_LAB }, () => new Cartesian2());
    this.labN = 0;
    this.prevLab = new WeakMap(); // Label -> { x, y, f }
    this.lastFrame = -10;
    this.valid = false;
    this.cur = 0;
    this.tw = 0; this.th = 0;
    this.stats = { frames: 0, resets: 0, resizes: 0, objects: 0 };
    if (!this.supported) return;

    const self = this;
    this.stage = new Cesium.PostProcessStage({
      name: STAGE_NAME, fragmentShader: TAA_OUTPUT,
      uniforms: {
        u_res: () => (this.ran && this.res ? (this.debug && this.dbg ? this.dbg.tex : this.res[this.cur]) : this.dummy()),
        u_on: () => (this.ran ? 1 : 0), u_sharp: () => (this.debug ? 0 : this.sharp),
      },
    });
    this.stage.enabled = false;
    const PPS = Cesium.PostProcessStage.prototype;
    this.stage.execute = function (context, colorTexture, depthTexture, idTexture) {
      self.ran = false;
      if (!self.failed) {
        try { self.ran = self.resolve(context, colorTexture, depthTexture); } catch (e) { self.fail(e); }
      }
      return PPS.execute.call(this, context, colorTexture, depthTexture, idTexture);
    };
    this.scene.postProcessStages.add(this.stage);
    this.hookJitter();
  }

  fail(e) {
    if (this.failed) return;
    this.failed = true;
    this.active = false;
    console.warn("[post] TAA disabled:", e?.message || e);
  }

  dummy() {
    if (!this._dummy) {
      this._dummy = new Cesium.Texture({
        context: this.scene.context, width: 1, height: 1, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
        source: { arrayBufferView: new Uint8Array(4), width: 1, height: 1 }, sampler: Cesium.Sampler.NEAREST, flipY: false,
      });
    }
    return this._dummy;
  }

  // ------------------------------------------------------------------ sub-pixel jitter
  hookJitter() {
    const scene = this.scene, us = scene.context.uniformState, self = this;
    const orig = us.updateFrustum;
    let scratch = null;
    const hook = function (frustum) {
      if (self.active && frustum && frustum.fov !== undefined) {
        const p = scene.frameState?.passes, cf = scene.camera.frustum;
        // the main render pass only, and only frusta derived from the camera's (not shadow cameras)
        if (p && p.render && !p.pick && !p.pickVoxel && frustum.fov === cf.fov && frustum.aspectRatio === cf.aspectRatio) {
          scratch = frustum.clone(scratch || undefined);
          const top = Math.tan(scratch.fovy * 0.5) * scratch.near;
          // content shifts by +jit px: offsets are in near-plane units, so scale by this frustum's near
          scratch.xOffset = (frustum.xOffset || 0) - (2 * self.jit.x / scene.drawingBufferWidth) * top * scratch.aspectRatio;
          scratch.yOffset = (frustum.yOffset || 0) - (2 * self.jit.y / scene.drawingBufferHeight) * top;
          return orig.call(this, scratch);
        }
      }
      return orig.call(this, frustum);
    };
    us.updateFrustum = hook;
    this.unhook = () => { if (us.updateFrustum === hook) delete us.updateFrustum; };
  }

  // ------------------------------------------------------------------ resolve program warm-up
  ensureCommand(context, logDepth) {
    if (this.cmd && this.cmdLog === logDepth) return;
    if (this.cmd) { try { this.cmd.shaderProgram?.destroy(); } catch { /* cached */ } }
    const fs = new Cesium.ShaderSource({ defines: logDepth ? ["LOG_DEPTH"] : [], sources: [TAA_RESOLVE] });
    this.cmd = context.createViewportQuadCommand(fs, {
      owner: this,
      uniformMap: {
        colorTexture: () => this.inColor, depthTexture: () => this.inDepth,
        u_hist: () => (this.res ? this.res[this.cur] : this.dummy()),
        u_curP: () => this.curP, u_reproj: () => this.reproj,
        u_objInv: () => this.objInv, u_objPrev: () => this.objPrev, u_objBox: () => this.objBox, u_objN: () => this.objN,
        u_labRect: () => this.labRect, u_labVel: () => this.labVel, u_labN: () => this.labN,
        u_k: () => this.k, u_g: () => this.g,
      },
    });
    this.cmdLog = logDepth;
    this.warmDone = false;
  }

  /** true once the resolve program links without blocking (KHR_parallel_shader_compile) */
  warm() {
    if (this.warmDone) return true;
    const sp = this.cmd?.shaderProgram;
    if (!sp) return false;
    if (sp._program !== undefined) return (this.warmDone = true);
    const gl = this.scene.context._gl;
    if (this.khr === undefined) this.khr = gl.getExtension("KHR_parallel_shader_compile") || null;
    if (!this.khr || typeof sp._vertexShaderText !== "string" || typeof sp._fragmentShaderText !== "string") return (this.warmDone = true);
    let j = this.job;
    if (!j || j.sp !== sp) {
      const vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, sp._vertexShaderText); gl.compileShader(vs);
      const fsh = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(fsh, sp._fragmentShaderText); gl.compileShader(fsh);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs); gl.attachShader(prog, fsh);
      const locs = sp._attributeLocations;
      if (locs) for (const a in locs) if (Object.prototype.hasOwnProperty.call(locs, a)) gl.bindAttribLocation(prog, locs[a], a);
      gl.linkProgram(prog);
      j = this.job = { sp, prog, vs, fs: fsh, t0: performance.now() };
    }
    if (!gl.getProgramParameter(j.prog, this.khr.COMPLETION_STATUS_KHR) && performance.now() - j.t0 < 12000) return false;
    if (!gl.getProgramParameter(j.prog, gl.LINK_STATUS)) this.fail(new Error(`resolve shader: ${String(gl.getShaderInfoLog(j.fs) || gl.getProgramInfoLog(j.prog)).slice(0, 500)}`));
    gl.deleteShader(j.vs); gl.deleteShader(j.fs); gl.deleteProgram(j.prog);
    this.job = null;
    this.compileMs = Math.round(performance.now() - j.t0);
    return (this.warmDone = true);
  }

  /** background compile of the resolve program (prewarm task / first frames); true when warm */
  prepare() {
    if (!this.supported || this.failed) return true;
    try {
      const sc = this.scene;
      this.ensureCommand(sc.context, !!(sc.frameState?.useLogDepth ?? sc.logarithmicDepthBuffer));
      return this.warm();
    } catch (e) { this.fail(e); return true; }
  }

  ensureTargets(context, w, h) {
    if (this.tw === w && this.th === h && this.res) return;
    this.destroyTargets();
    const lin = new Cesium.Sampler({ wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE, wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE, minificationFilter: Cesium.TextureMinificationFilter.LINEAR, magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR });
    const tex = () => new Cesium.Texture({ context, width: w, height: h, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.HALF_FLOAT, sampler: lin, flipY: false });
    this.res = [tex(), tex()];
    this.fbs = this.res.map(t => new Cesium.Framebuffer({ context, colorTextures: [t], destroyAttachments: false }));
    this.rs = Cesium.RenderState.fromCache({ viewport: new Cesium.BoundingRectangle(0, 0, w, h) });
    this.tw = w; this.th = h; this.cur = 0;
    this.valid = false;
    this.stats.resizes++;
  }
  destroyTargets() {
    for (const o of [...(this.fbs || []), ...(this.res || []), this.dbg?.fb, this.dbg?.tex]) { try { o?.destroy(); } catch { /* ignore */ } }
    this.fbs = this.res = this.dbg = null;
    this.tw = this.th = 0;
  }

  // ------------------------------------------------------------------ per frame (preRender)
  /** f: { tier, dio, bypass } */
  update(f) {
    if (!this.supported) return;
    const want = !this.failed && !this.off && !f.bypass && f.tier >= 2 && !f.dio;
    this.want = want;
    if (want && !this.warmDone) this.prepare();
    if (this.stage.enabled !== (want || !!this.forced)) this.stage.enabled = want || !!this.forced;
    // jitter only when this frame is certain to be resolved (stage linked, resolve program warm)
    this.active = want && this.stage.ready && this.warmDone && !this.failed;
    if (this.active) {
      const j = JIT[this.idx++ % N_JIT];
      this.jit.x = j[0]; this.jit.y = j[1];
    } else { this.jit.x = 0; this.jit.y = 0; this.valid = false; }
  }

  // ------------------------------------------------------------------ inside the stage
  resolve(context, color, depth) {
    if (!this.active || !color || !depth) { this.valid = false; return false; }
    const scene = this.scene, cam = scene.camera;
    this.ensureCommand(context, !!(scene.frameState?.useLogDepth ?? scene.logarithmicDepthBuffer));
    if (!this.warm()) return false;
    this.ensureTargets(context, color.width, color.height);
    const fn = scene.frameState.frameNumber;

    // un-jittered matrices: the camera's own frustum is never offset
    const P = cam.frustum.projectionMatrix, V = cam.viewMatrix, Vi = cam.inverseViewMatrix;
    Matrix4.clone(P, this.curP);
    const moved = Cartesian3.distance(cam.positionWC, this.prevPos);
    const dirDot = Cartesian3.dot(cam.directionWC, this.prevDir);
    const h = Math.max(30, cam.positionCartographic?.height ?? 1000);
    const cut = !this.hasPrev || dirDot < 0.9 || moved > h * 0.5 + 200 || !Number.isFinite(moved);
    if (this.hasPrev) {
      // still camera: exactly the current matrix (zero velocity, the history is never resampled)
      if (Matrix4.equals(V, this.prevV) && Matrix4.equals(P, this.prevP)) Matrix4.clone(P, this.reproj);
      else Matrix4.multiply(this.prevVP, Vi, this.reproj); // previous clip <- current eye (double precision)
    }
    const histOk = this.valid && this.lastFrame === fn - 1 && !cut;
    if (!histOk) this.stats.resets++;
    // still camera: the accumulation converges (running mean over the jitter cycle, capped) and still
    // pixels clip against the plain min / max box - a variance clip keeps pulling a converged pixel
    // toward the current jittered sample and the still image keeps flickering
    const stillCam = this.hasPrev && Matrix4.equals(V, this.prevV) && Matrix4.equals(P, this.prevP);
    this.still = stillCam && histOk ? this.still + 1 : 0;
    this.k.x = histOk ? 1 : 0;
    this.k.y = Math.min(this.feedback[2], Math.max(this.feedback[0], 1 - 1 / (this.still + 1)));
    this.k.z = this.feedback[1];
    this.k.w = 0;
    this.g.x = this.still > 4 ? 8 : 1.35;
    this.objects(fn, V, P, histOk);
    this.labels(fn, histOk);

    this.inColor = color; this.inDepth = depth;
    const next = 1 - this.cur;
    this.cmd.framebuffer = this.fbs[next];
    this.cmd.renderState = this.rs;
    this.cmd.execute(context); // reads res[cur] as the history
    if (this.debug) { // debug view: the same resolve once more into a scratch target (history untouched)
      if (!this.dbg || this.dbg.w !== this.tw || this.dbg.h !== this.th) {
        if (this.dbg) { this.dbg.fb.destroy(); this.dbg.tex.destroy(); }
        const tex = new Cesium.Texture({ context, width: this.tw, height: this.th, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.HALF_FLOAT, sampler: Cesium.Sampler.NEAREST, flipY: false });
        this.dbg = { tex, fb: new Cesium.Framebuffer({ context, colorTextures: [tex], destroyAttachments: false }), w: this.tw, h: this.th };
      }
      this.k.w = this.debug;
      this.cmd.framebuffer = this.dbg.fb;
      this.cmd.execute(context);
      this.k.w = 0;
    }
    this.cur = next;
    this.valid = true;
    this.lastFrame = fn;
    this.stats.frames++;

    Matrix4.multiply(P, V, this.prevVP);
    Matrix4.clone(V, this.prevV);
    Matrix4.clone(P, this.prevP);
    Cartesian3.clone(cam.positionWC, this.prevPos);
    Cartesian3.clone(cam.directionWC, this.prevDir);
    this.hasPrev = true;
    return true;
  }

  /**
   * Aircraft labels are screen-space (no depth of their own: the text sits at the anchor depth, the
   * translucent box shows the depth behind it), so a world reprojection is wrong once the aircraft
   * moves. Each label that moved since the last frame gets its own rectangle + screen motion
   * (Cesium's own label placement, un-jittered camera).
   */
  labels(fn, histOk) {
    this.labN = 0;
    const L = window.__radar?.ctx?.layer, Label = Cesium.Label;
    if (!L?.labelled || typeof Label?.getScreenSpaceBoundingBox !== "function") return;
    const scene = this.scene, W = this.tw, H = this.th;
    const pr = W / Math.max(1, scene.canvas.clientWidth);
    const cand = this._labC || (this._labC = []);
    const pool = this._labP || (this._labP = []);
    let used = 0;
    cand.length = 0;
    for (const e of L.labelled) {
      const lab = e.label;
      if (!lab || !lab.show) continue;
      const p = lab.computeScreenSpacePosition(scene, s2);
      let prev = this.prevLab.get(lab);
      if (!prev) { prev = { x: 0, y: 0, f: -10 }; this.prevLab.set(lab, prev); }
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { prev.f = -10; continue; }
      if (prev.f === fn - 1 && histOk) {
        const vx = p.x - prev.x, vy = p.y - prev.y;
        const r = Label.getScreenSpaceBoundingBox(lab, p, sRect);
        if ((vx * vx + vy * vy) > 1e-4 && vx * vx + vy * vy < 2500 && r.x < scene.canvas.clientWidth && r.y < scene.canvas.clientHeight && r.x + r.width > 0 && r.y + r.height > 0) {
          const c = pool[used] || (pool[used] = {});
          used++;
          c.x0 = r.x - 2; c.y0 = r.y - 2; c.x1 = r.x + r.width + 2; c.y1 = r.y + r.height + 2; c.vx = vx; c.vy = vy; c.v = vx * vx + vy * vy;
          cand.push(c);
        }
      }
      prev.x = p.x; prev.y = p.y; prev.f = fn;
    }
    cand.sort((a, b) => b.v - a.v);
    const n = Math.min(MAX_LAB, cand.length);
    for (let i = 0; i < n; i++) {
      const c = cand[i], R = this.labRect[i], v = this.labVel[i];
      // CSS px (y down) -> uv of the drawing buffer (y up)
      R.x = c.x0 * pr / W; R.z = c.x1 * pr / W;
      R.y = 1 - c.y1 * pr / H; R.w = 1 - c.y0 * pr / H;
      v.x = c.vx * pr / W; v.y = -c.vy * pr / H;
    }
    this.labN = n;
    this.stats.labels = n;
  }

  /**
   * moving aircraft with a 3D model: model frame <- current eye, previous clip <- model frame and a
   * box around the airframe (metres, model frame), for the largest MAX_OBJ on screen that moved
   */
  objects(fn, V, P, histOk) {
    this.objN = 0;
    const R = window.__radar, L = R?.ctx?.layer, fleet = R?.ctx?.fleet;
    if (!L?.modelled || !fleet) return;
    const P11 = P[5];
    const cand = this._cand || (this._cand = []);
    const pool = this._pool || (this._pool = []);
    let used = 0;
    cand.length = 0;
    for (const e of L.modelled) {
      const m = e.model;
      if (!m || !m.show || !m.modelMatrix) continue;
      const M = m.modelMatrix, s = m.scale || 1;
      let prev = this.prevModel.get(e);
      if (!prev) { prev = { M: new Matrix4(), s: 1, f: -10 }; this.prevModel.set(e, prev); }
      if (prev.f === fn - 1 && histOk && !(Matrix4.equals(M, prev.M) && prev.s === s)) {
        const meta = fleet[m._type];
        const r = (meta ? Math.max(meta.length || 0, meta.span || 0) : 40) * s * 0.6;
        // eye-space centre (double precision), screen radius (px), on-screen test
        const wx = M[12], wy = M[13], wz = M[14];
        const ex = V[0] * wx + V[4] * wy + V[8] * wz + V[12];
        const ey = V[1] * wx + V[5] * wy + V[9] * wz + V[13];
        const ez = V[2] * wx + V[6] * wy + V[10] * wz + V[14];
        const d = Math.max(1, -ez), rn = (r / d) * P11;
        const nx = (P[0] * ex + P[8] * ez) / d, ny = (P11 * ey + P[9] * ez) / d;
        const onScreen = -ez < r || (Math.abs(nx) < 1 + rn * 1.6 && Math.abs(ny) < 1 + rn);
        const px = rn * 0.5 * this.th;
        if (ez < r && onScreen && px > 1.5) {
          const c = pool[used] || (pool[used] = { Mp: new Matrix4() });
          used++;
          c.M = M; c.s = s; c.sp = prev.s; c.meta = meta; c.px = px;
          Matrix4.clone(prev.M, c.Mp); // last frame's model matrix, before it is overwritten below
          cand.push(c);
        }
      }
      Matrix4.clone(M, prev.M);
      prev.s = s;
      prev.f = fn;
    }
    cand.sort((a, b) => b.px - a.px);
    const n = Math.min(MAX_OBJ, cand.length);
    for (let i = 0; i < n; i++) {
      const c = cand[i], meta = c.meta || {}, s = c.s;
      // model frame (metres) <- current eye: rigid inverse of view * model (double precision, the
      // product is camera-relative so nothing large reaches float32)
      Matrix4.multiply(V, c.M, sM);
      Matrix4.inverseTransformation(sM, this.objInv[i]);
      // previous clip <- model frame: P_prev * V_prev * M_prev * S(s_prev / s)
      Matrix4.multiply(this.prevV, c.Mp, sM2);
      Matrix4.multiplyByUniformScale(sM2, c.sp / s, sM2); // rigid * scale (bottom row 0 0 0 1)
      Matrix4.multiply(this.prevP, sM2, this.objPrev[i]);
      const Lh = 0.56 * (meta.length || 40) * s, Sh = 0.56 * (meta.span || 36) * s, g = (meta.groundOffset || 3) * s;
      const b = this.objBox[i];
      b.x = Lh; b.y = Sh; b.z = -g + 0.35 * s; b.w = 0.3 * (meta.length || 40) * s + 2;
    }
    this.objN = n;
    this.stats.objects = n;
  }
}
