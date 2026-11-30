// Volumetric clouds, fog banks and rain shafts: a raymarched post-process stage "aero-10-clouds".
//
//  * Weather driven: every METAR / model layer becomes a volumetric layer with its own type
//    (cumulus, stratocumulus, stratus / nimbostratus overcast, altocumulus, altostratus), plus
//    cumulonimbus cells with anvils in thunderstorms and a cirrus sheet for high cloud.
//  * Lighting: Beer-Lambert with a powder term, two-lobe Henyey-Greenstein phase (silver lining),
//    multiple-scattering octaves, sky / ground ambient, earth shadow + atmospheric reddening of the
//    sun per cloud height (warm undersides at sunrise / sunset, lit tops after the ground went
//    dark), moonlight at night, local point lights for lightning / strobes (flash()).
//  * Depth aware against everything opaque (globe, terrain, buildings, aircraft): the march stops
//    at the scene depth and the full-resolution composite only lets the cloud in front of an object
//    cover it.
//  * Cost: raymarched at 1/2 (1/3 on "medium") resolution with per-pixel jitter, accumulated over
//    frames with reprojection (neighbourhood clamped) and upsampled with depth-aware weights.
//    Step counts scale with the quality tier; empty space is crossed with coarse steps; the stage
//    switches itself off when there is nothing to draw (clear sky, from space). Seen from space the
//    global satellite cloud layer (globalLayers.js) takes over (cross-fade by height).
//
// The billboard puffs in clouds.js remain the fallback for the "low" tier / no WebGL2.
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";
import { MARCH_FS, RESOLVE_FS, COMPOSITE_FS } from "./volShaders.js";
import { makeShape, makeDetail, makeWeather } from "./noiseGen.js";

export const STAGE_NAME = "aero-10-clouds";
const STAGE_ORDER = 10;
const D2R = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const finite3 = c => !!c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z);

// per quality tier: raymarch resolution divisor, cloud / light / low-slab steps, detail noise
const TIERS = {
  3: { scale: 2, steps: 104, light: 6, low: 16, detail: 1 },
  2: { scale: 2, steps: 60, light: 4, low: 12, detail: 1 },
  1: { scale: 3, steps: 44, light: 3, low: 8, detail: 1 },
};
const NOISE = { S: 64, D: 32, N: 512 };
const ANCHOR_M = 40000; // re-centre the local frame after the camera moved this far
const DRIFT_WRAP = 1.2e6; // drift offsets stay small enough for float32 noise coordinates

const C4 = () => new Cesium.Cartesian4();
const C3 = () => new Cesium.Cartesian3();

export class VolumetricClouds {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    const ctx = this.scene.context;
    this.supported = !!(ctx?.webgl2 && ctx.colorBufferFloat && Cesium.Texture3D && Cesium.Framebuffer);
    this.failed = false;
    this.enabled = true; // weather pref / diorama
    this.hidden = false; // healer quarantine
    this.want = false; // something to draw this frame
    this.active = false; // stage enabled and drawing
    this.noiseReady = false;
    this.layers = []; // volumetric layer specs
    this.cirrus = null;
    this.low = { fogSig: 0, fogDepth: 0, rainSig: 0, rainBottom: -1e5, rainLayer: 0, virga: false };
    this.drift = [[0, 0], [0, 0], [0, 0]];
    this.ciDrift = [0, 0];
    this.fogDrift = [0, 0];
    this.windDir = 240; this.windMs = 4;
    this.flashes = [];
    this.frame = 0;
    this._placeN = 0;
    this.time = 0;
    this.fadeIn = 0;
    this.offSince = 0;
    this.gpuMs = 0;
    this.stats = { frames: 0, skipped: 0, resizes: 0 };
    this.light = { Lcol: [1, 1, 1], ambTop: [0.5, 0.6, 0.8], ambBot: [0.3, 0.3, 0.3], sun: 1, shadow: 0 };
    this.U = this.makeUniformState();
    this.setTier(quality.tier);
    this.offQuality = quality.on(t => this.setTier(t));
    if (this.supported) {
      try { this.init(ctx); }
      catch (e) { this.fail(e, "init"); }
    }
  }

  get usable() { return this.supported && !this.failed && !!this.cfg; }

  setTier(t) {
    const cfg = TIERS[t] || null;
    if (cfg && this.cfg && cfg.scale !== this.cfg.scale) this.tw = 0; // re-allocate targets
    this.cfg = cfg;
  }

  // ------------------------------------------------------------------ resources
  init(ctx) {
    const px = new Uint8Array([0, 0, 0, 0]);
    this.dummy = new Cesium.Texture({ context: ctx, width: 1, height: 1, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE, source: { arrayBufferView: px, width: 1, height: 1 }, sampler: Cesium.Sampler.NEAREST, flipY: false });
    this.dummy3 = new Cesium.Texture3D({ context: ctx, width: 1, height: 1, depth: 1, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE, source: { arrayBufferView: px, width: 1, height: 1, depth: 1 }, flipY: false });
    this.startNoise();
    this.makeStage();
  }

  startNoise() {
    const done = d => {
      if (d?.error || !d?.shape) { this.fail(new Error(d?.error || "noise generation failed"), "noise"); return; }
      try { this.uploadNoise(d); } catch (e) { this.fail(e, "noise upload"); }
    };
    let w = null;
    try { w = new Worker(new URL("./noiseWorker.js", import.meta.url), { type: "module", name: "aeroscope-cloud-noise" }); }
    catch { w = null; }
    if (w) {
      w.onmessage = ev => { done(ev.data); w.terminate(); };
      w.onerror = ev => { ev.preventDefault?.(); w.terminate(); this.noiseMain(done); };
      w.postMessage(NOISE);
    } else this.noiseMain(done);
  }
  noiseMain(done) {
    // no module workers: build it on the main thread in idle time (a single ~1.5 s task)
    setTimeout(() => done({ ...NOISE, shape: makeShape(NOISE.S), detail: makeDetail(NOISE.D), weather: makeWeather(NOISE.N) }), 1500);
  }
  uploadNoise(d) {
    if (this.destroyed) return;
    const ctx = this.scene.context;
    const rep3 = new Cesium.Sampler({ wrapS: Cesium.TextureWrap.REPEAT, wrapT: Cesium.TextureWrap.REPEAT, wrapR: Cesium.TextureWrap.REPEAT, minificationFilter: Cesium.TextureMinificationFilter.LINEAR, magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR });
    const rep2 = new Cesium.Sampler({ wrapS: Cesium.TextureWrap.REPEAT, wrapT: Cesium.TextureWrap.REPEAT, minificationFilter: Cesium.TextureMinificationFilter.LINEAR, magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR });
    const tex3 = (n, data) => new Cesium.Texture3D({ context: ctx, width: n, height: n, depth: n, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE, source: { arrayBufferView: data, width: n, height: n, depth: n }, sampler: rep3, flipY: false });
    this.texShape = tex3(d.S, d.shape);
    this.texDetail = tex3(d.D, d.detail);
    this.texWeather = new Cesium.Texture({ context: ctx, width: d.N, height: d.N, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE, source: { arrayBufferView: d.weather, width: d.N, height: d.N }, sampler: rep2, flipY: false });
    this.weatherCPU = { data: d.weather, N: d.N }; // CPU copy: lightning cells, "inside cloud", coverage at the camera
    this.noiseReady = true;
  }

  makeUniformState() {
    return {
      fullSize: new Cesium.Cartesian2(1, 1), lowSize: new Cesium.Cartesian2(1, 1),
      proj: C4(), prevProj: C4(),
      viewToA: new Cesium.Matrix3(), prevAToView: new Cesium.Matrix3(),
      camA: C3(), prevCamA: C3(), upCam: C3(), camH: 0, R: 6371000, frame: 0,
      q: C4(), lA: [C4(), C4(), C4()], lB: [C4(), C4(), C4()], lC: [C4(), C4(), C4()], nl: 0,
      cirrus: C4(), cirrusW: C4(), low: C4(), low2: C4(), low3: C4(),
      L: new Cesium.Cartesian3(0, 0, 1), Lcol: C3(), Lsun: 1, ambTop: C3(), ambBot: C3(),
      flashP: [C4(), C4(), C4(), C4()], flashC: [C4(), C4(), C4(), C4()], flashN: 0,
      dist: C4(), hole: C4(), histW: 0, on: 0,
    };
  }

  makeStage() {
    const U = this.U, self = this;
    this.stage = new Cesium.PostProcessStage({
      name: STAGE_NAME,
      fragmentShader: COMPOSITE_FS,
      uniforms: {
        u_res: () => (this.res && this.res[this.cur]) || this.dummy,
        u_aux: () => this.texAux || this.dummy,
        u_lowSize: () => U.lowSize,
        u_proj: () => U.proj,
        u_on: () => U.on,
      },
    });
    this.stage.enabled = false;
    const PPS = Cesium.PostProcessStage.prototype;
    this.stage.execute = function (context, colorTexture, depthTexture, idTexture) {
      U.on = 0;
      const q = self.timerBegin(context);
      if (!self.failed) {
        try { if (self.renderPasses(context, depthTexture)) U.on = 1; }
        catch (e) { self.fail(e, "render"); }
      }
      const r = PPS.execute.call(this, context, colorTexture, depthTexture, idTexture);
      self.timerEnd(context, q);
      return r;
    };
    const coll = this.scene.postProcessStages;
    coll.add(this.stage);
    this.placeStage();
  }

  /** keep the clouds stage first among the aero-* stages (and ahead of non-aero post looks) */
  placeStage() {
    const arr = this.scene.postProcessStages?._stages;
    if (!Array.isArray(arr) || !this.stage) return;
    const i = arr.indexOf(this.stage);
    if (i < 0) return;
    const ord = s => { const m = /^aero-(\d+)-/.exec(s?.name || ""); return m ? +m[1] : Infinity; };
    // the first stage that must come after us: an aero stage with a higher order, or any other look
    const at = arr.findIndex(s => s && s !== this.stage && ord(s) > STAGE_ORDER);
    if (at < 0 || i < at) return;
    arr.splice(i, 1);
    arr.splice(at, 0, this.stage);
    // Cesium's remove() uses stage._index: keep it in step with the new order
    arr.forEach((s, k) => { if (s) s._index = k; });
    this.scene.postProcessStages._textureCacheDirty = true;
  }

  // ------------------------------------------------------------------ async shader warm-up
  ensureCommands(context, logDepth) {
    if (this.cmds && this.cmdsLog === logDepth) return;
    this.destroyCommands();
    const mk = (fs, map) => context.createViewportQuadCommand(new Cesium.ShaderSource({ defines: logDepth ? ["LOG_DEPTH"] : [], sources: [fs] }), { uniformMap: map, owner: this });
    const U = this.U;
    const marchMap = {
      u_depth: () => this.depthTex || this.dummy,
      u_shape: () => this.texShape || this.dummy3,
      u_detail: () => this.texDetail || this.dummy3,
      u_weather: () => this.texWeather || this.dummy,
      u_fullSize: () => U.fullSize, u_lowSize: () => U.lowSize, u_proj: () => U.proj,
      u_viewToA: () => U.viewToA, u_camA: () => U.camA, u_upCam: () => U.upCam, u_camH: () => U.camH, u_R: () => U.R,
      u_frame: () => U.frame, u_q: () => U.q,
      u_lA: () => U.lA, u_lB: () => U.lB, u_lC: () => U.lC, u_nl: () => U.nl,
      u_cirrus: () => U.cirrus, u_cirrusW: () => U.cirrusW,
      u_low: () => U.low, u_low2: () => U.low2, u_low3: () => U.low3,
      u_L: () => U.L, u_Lcol: () => U.Lcol, u_Lsun: () => U.Lsun, u_ambTop: () => U.ambTop, u_ambBot: () => U.ambBot,
      u_flashP: () => U.flashP, u_flashC: () => U.flashC, u_flashN: () => U.flashN,
      u_dist: () => U.dist, u_hole: () => U.hole,
    };
    const resolveMap = {
      u_cur: () => this.texMarch || this.dummy,
      u_aux: () => this.texAux || this.dummy,
      u_hist: () => (this.res && this.res[this.cur]) || this.dummy,
      u_lowSize: () => U.lowSize, u_proj: () => U.proj, u_prevProj: () => U.prevProj,
      u_viewToA: () => U.viewToA, u_prevAToView: () => U.prevAToView, u_camA: () => U.camA, u_prevCamA: () => U.prevCamA,
      u_histW: () => U.histW,
    };
    this.cmds = { march: mk(MARCH_FS, marchMap), resolve: mk(RESOLVE_FS, resolveMap) };
    this.stats.rebuilds = (this.stats.rebuilds || 0) + 1;
    this.cmdsLog = logDepth;
  }
  destroyCommands() {
    if (!this.cmds) return;
    for (const c of Object.values(this.cmds)) { try { c.shaderProgram?.destroy(); } catch { /* cached */ } }
    this.cmds = null;
  }
  /** true once the program can be linked without blocking (KHR_parallel_shader_compile), or no extension */
  warm(sp) {
    if (!sp || sp._program !== undefined) return true;
    const gl = this.scene.context._gl;
    if (this.khr === undefined) this.khr = gl.getExtension("KHR_parallel_shader_compile") || null;
    if (!this.khr) return true;
    const jobs = (this.jobs ||= new WeakMap());
    let j = jobs.get(sp);
    if (!j) {
      if (typeof sp._vertexShaderText !== "string" || typeof sp._fragmentShaderText !== "string") return true;
      const vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, sp._vertexShaderText); gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(fs, sp._fragmentShaderText); gl.compileShader(fs);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs); gl.attachShader(prog, fs);
      const locs = sp._attributeLocations;
      if (locs) for (const a in locs) if (Object.prototype.hasOwnProperty.call(locs, a)) gl.bindAttribLocation(prog, locs[a], a);
      gl.linkProgram(prog);
      j = { prog, vs, fs, t0: performance.now(), done: false };
      jobs.set(sp, j);
    }
    if (j.done) return true;
    if (!gl.getProgramParameter(j.prog, this.khr.COMPLETION_STATUS_KHR) && performance.now() - j.t0 < 12000) return false;
    if (!gl.getProgramParameter(j.prog, gl.LINK_STATUS)) {
      const log = gl.getShaderInfoLog(j.fs) || gl.getProgramInfoLog(j.prog);
      this.fail(new Error(`cloud shader failed to compile: ${String(log).slice(0, 600)}`), "compile");
    }
    gl.deleteShader(j.vs); gl.deleteShader(j.fs); gl.deleteProgram(j.prog);
    j.done = true;
    this.stats.compileMs = Math.max(this.stats.compileMs || 0, Math.round(performance.now() - j.t0));
    return true;
  }

  ensureTargets(context, W, H) {
    const s = this.cfg.scale;
    const w = Math.max(1, Math.ceil(W / s)), h = Math.max(1, Math.ceil(H / s));
    if (this.tw === w && this.th === h && this.fbMarch) return;
    this.destroyTargets();
    const tex = sampler => new Cesium.Texture({ context, width: w, height: h, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.HALF_FLOAT, sampler, flipY: false });
    const lin = new Cesium.Sampler({ wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE, wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE, minificationFilter: Cesium.TextureMinificationFilter.LINEAR, magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR });
    this.texMarch = tex(Cesium.Sampler.NEAREST);
    this.texAux = tex(Cesium.Sampler.NEAREST);
    this.fbMarch = new Cesium.Framebuffer({ context, colorTextures: [this.texMarch, this.texAux], destroyAttachments: false });
    this.res = [tex(lin), tex(lin)];
    this.fbRes = this.res.map(t => new Cesium.Framebuffer({ context, colorTextures: [t], destroyAttachments: false }));
    this.cur = 0;
    this.tw = w; this.th = h;
    this.rsLow = Cesium.RenderState.fromCache({ viewport: new Cesium.BoundingRectangle(0, 0, w, h) });
    this.histValid = false;
    this.stats.resizes++;
  }
  destroyTargets() {
    for (const o of [this.fbMarch, ...(this.fbRes || [])]) { try { o?.destroy(); } catch { /* ignore */ } }
    for (const o of [this.texMarch, this.texAux, ...(this.res || [])]) { try { o?.destroy(); } catch { /* ignore */ } }
    this.fbMarch = this.fbRes = this.texMarch = this.texAux = this.res = null;
    this.tw = this.th = 0;
  }

  // ------------------------------------------------------------------ weather -> layers
  /**
   * layers: [{cover 0..1, baseM, kind: low|mid|high}] (sorted by base)
   * wx: the normalised weather (visibility, precipitation, fog, temperature, dew point, wind)
   */
  setWeather(layers, flags, wx) {
    const out = [];
    const lowish = layers.filter(l => l.kind !== "high");
    const precip = !!wx?.precipType;
    const convective = !!flags?.convective, storm = !!flags?.storm;
    const vis = clamp(fin(wx?.visibilityM, 20000), 30, 100000);
    const foggy = !!wx?.fog || vis < 1500;
    let fogDeck = 0;
    for (const l of lowish) {
      if (out.length >= 3) break;
      const c = clamp(fin(l.cover, 0), 0, 1), base = clamp(fin(l.baseM, 1000), 30, 14000);
      // fog reported as a cloud layer on the ground (VV001, OVC001): the fog banks draw it
      if (foggy && base < 160) { fogDeck = Math.max(fogDeck, base + 110); continue; }
      let s;
      if (l.kind === "low") {
        if (c >= 0.9) s = precip ? { type: 0.1, thick: 2200, ext: 0.03, shapeS: 9500, wxS: 64000 } : { type: 0.15, thick: 650, ext: 0.034, shapeS: 9000, wxS: 60000 };
        else if (c >= 0.55) s = { type: 0.5, thick: precip ? 1200 : 760, ext: 0.05, shapeS: 4200, wxS: 42000 };
        else s = { type: 0.95, thick: convective ? 2800 : 850 + 900 * c, ext: 0.07, shapeS: 3200, wxS: 60000 };
      } else {
        s = c >= 0.7 ? { type: 0.1, thick: 900, ext: 0.02, shapeS: 8000, wxS: 60000 } : { type: 0.45, thick: 480, ext: 0.028, shapeS: 3000, wxS: 18000 };
      }
      out.push({ base, top: base + s.thick, cover: c, ...s, cells: 0 });
    }
    if (storm) {
      const base = lowish.length ? clamp(fin(lowish[0].baseM, 900), 300, 2500) : 900;
      const cb = { base, top: 10500, cover: 1, type: 2, ext: 0.055, shapeS: 5500, wxS: 40000, cells: 0.11 };
      if (out.length >= 3) out[2] = cb; else out.push(cb);
    }
    // layers must not overlap (each is marched as its own interval); cumulonimbus may
    out.sort((a, b) => a.base - b.base);
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i], b = out[i + 1];
      if (a.type > 1.5 || b.type > 1.5) continue;
      if (a.top > b.base - 60) a.top = Math.max(a.base + 150, b.base - 60);
    }
    // per-layer seeds: a new layer set gets a new sky, the same one keeps its clouds
    out.forEach((s, i) => { s.seed = [((i * 0.37 + s.base * 1e-4) % 1), ((i * 0.61 + s.type * 0.13) % 1)]; });
    this.layers = out;
    const hi = layers.filter(l => l.kind === "high");
    const hiCover = hi.length ? Math.max(...hi.map(l => clamp(fin(l.cover, 0), 0, 1))) : 0;
    this.cirrus = hiCover > 0.03 ? { h: clamp(fin(hi[0].baseM, 8500), 6000, 12500), cover: clamp(hiCover * 0.85, 0.05, 0.9), opacity: 0.32 + 0.35 * hiCover } : null;

    // fog banks / mist / morning radiation fog, rain shafts / virga
    const low = this.low;
    low.fogSig = 0; low.fogDepth = 0; low.radiation = false;
    const windKt = fin(wx?.windKt, 5);
    if (wx?.fog || vis < 1000) { low.fogSig = 3.0 / Math.max(vis, 60); low.fogDepth = Math.max(vis < 400 ? 150 : 100, fogDeck); }
    else if (wx?.mist && vis < 6000) { low.fogSig = 1.6 / vis; low.fogDepth = Math.max(70, fogDeck); }
    // calm, hazy morning near the ground: shallow radiation fog patches (only shown in the morning)
    else if (vis < 5000 && windKt < 8 && !precip) { low.fogSig = 1.2 / vis; low.fogDepth = 45; low.radiation = true; }
    const rate = fin(wx?.precipRate, 0);
    low.rainSig = 0; low.virga = false;
    const rainIdx = Math.max(0, out.findIndex(s => s.type > 1.5) >= 0 ? out.findIndex(s => s.type > 1.5) : out.findIndex(s => s.cover >= 0.5));
    if (precip && out.length) {
      low.rainSig = clamp(0.0003 * Math.pow(Math.max(rate, 0.3), 0.55), 0.0001, 0.0012) * (wx.precipType === "snow" ? 0.8 : 1);
      low.rainBottom = -400;
      low.rainLayer = rainIdx;
    } else if (out.length) {
      // virga: showers / mid-level cloud over dry air (large temperature / dew point spread)
      const spread = fin(wx?.tempC, 15) - fin(wx?.dewC, fin(wx?.tempC, 15) - 5);
      const idx = out.findIndex(s => (s.type > 0.8 || s.base > 2000) && s.cover >= 0.45);
      if (idx >= 0 && spread > 8) {
        low.rainSig = 0.00005; low.virga = true; low.rainLayer = idx;
        low.rainBottom = out[idx].base - clamp(spread * 90, 500, 1600);
      }
    }
    this.snowShafts = wx?.precipType === "snow";
    this.hasWork = out.length > 0 || !!this.cirrus || low.fogSig > 0 || low.rainSig > 0;
    this.raining = low.rainSig > 0;
    this.slabMax = out.reduce((m, s) => Math.max(m, s.top), this.cirrus ? this.cirrus.h : 0);
  }

  // ------------------------------------------------------------------ flash (lightning / strobes)
  /** Light a spot inside the clouds: cartesian (ECEF), rgb ([r,g,b] 0..1 or Cesium.Color),
   *  intensity (~1 strobe .. 6 lightning), radiusM (glow radius). Returns true if accepted. */
  flash(cartesian, rgb, intensity = 1, radiusM = 600) {
    if (!finite3(cartesian)) return false;
    const c = toRgb(rgb);
    const I = clamp(fin(intensity, 1), 0, 40), r = clamp(fin(radiusM, 600), 5, 20000);
    if (I <= 0) return false;
    const now = performance.now();
    const energy = f => f.I * Math.exp(-(now - f.t0) / f.tau);
    let slot;
    if (this.flashes.length < 4) { slot = {}; this.flashes.push(slot); }
    else {
      let min = Infinity;
      for (const f of this.flashes) { const e = energy(f); if (e < min) { min = e; slot = f; } }
      if (min > I) return false;
    }
    slot.p = Cesium.Cartesian3.clone(cartesian, slot.p);
    slot.c = c; slot.I = I; slot.r = r; slot.t0 = now; slot.tau = r > 1500 ? 140 : 90;
    return true;
  }

  // ------------------------------------------------------------------ per frame (preUpdate)
  /** f: { dt, camH, windDir, windMs, env, gloom, flash (global lightning 0..1) } */
  tick(f) {
    const dt = clamp(fin(f.dt, 0), 0, 0.5);
    this.time += dt;
    this.windDir = fin(f.windDir, 240); this.windMs = clamp(fin(f.windMs, 4), 0, 80);
    const toward = (this.windDir + 180) * D2R, ve = Math.sin(toward), vn = Math.cos(toward);
    this.layers.forEach((s, i) => {
      const k = s.type > 1.5 ? 1.6 : s.base > 6000 ? 3.0 : s.base > 2000 ? 2.2 : 1.5;
      const v = Math.min(45, this.windMs * k + 1.5);
      const d = this.drift[i];
      d[0] = wrap(d[0] - ve * v * dt); d[1] = wrap(d[1] - vn * v * dt);
    });
    const vc = Math.min(60, this.windMs * 3.2 + 3);
    this.ciDrift[0] = wrap(this.ciDrift[0] - ve * vc * dt); this.ciDrift[1] = wrap(this.ciDrift[1] - vn * vc * dt);
    const vf = Math.min(4, this.windMs * 0.3 + 0.3);
    this.fogDrift[0] = wrap(this.fogDrift[0] - ve * vf * dt); this.fogDrift[1] = wrap(this.fogDrift[1] - vn * vf * dt);
    this.computeLight(f.env || {}, clamp(fin(f.gloom, 0), 0, 1), clamp(fin(f.flash, 0), 0, 1));

    const camH = fin(f.camH, 1e7);
    // local solar time for morning radiation fog (fades in 04:30-05:30, out 10:00-11:00)
    const t = fin(f.env?.time, Date.now()), solarH = ((t / 3.6e6 + fin(f.camLon, 0) / 15) % 24 + 24) % 24;
    this.morning = smooth(4.5, 5.5, solarH) * (1 - smooth(10, 11, solarH));
    // seen from space the satellite cloud layer takes over
    this.altFade = 1 - smooth(32000, 85000, camH);
    this.want = this.usable && this.enabled && !this.hidden && this.hasWork && this.altFade > 0.002 && this.noiseReady;
    const now = performance.now();
    if (this.want) {
      this.offSince = 0;
      if (this.stage && !this.stage.enabled) this.stage.enabled = true;
    } else if (this.stage?.enabled) {
      // switch the stage off only after a few seconds without work (each flip re-plans the post chain)
      if (!this.offSince) this.offSince = now;
      if (now - this.offSince > 3000 || this.hidden || !this.usable) { this.stage.enabled = false; this.histValid = false; }
    }
    // fade in once actually drawing (programs warm), fade out quickly when switched off
    if (this.want) { if (this.active) this.fadeIn = Math.min(1, this.fadeIn + dt / 1.5); }
    else this.fadeIn = Math.max(0, this.fadeIn - dt / 0.8);
    if (!this.stage?.enabled) this.active = false;
    if (this.stage && ++this._placeN % 120 === 0) this.placeStage();
    // compile the march / resolve programs in the background long before clouds are first needed
    if (this.usable && this.noiseReady && !this.warmDone) {
      try {
        const sc = this.scene, ctx = sc.context;
        this.ensureCommands(ctx, !!(sc.frameState?.useLogDepth ?? sc.logarithmicDepthBuffer));
        if (this.warm(this.cmds.march.shaderProgram) && this.warm(this.cmds.resolve.shaderProgram)) this.warmDone = true;
      } catch (e) { this.fail(e, "warm-up"); }
    }
  }

  computeLight(env, gloom, flash) {
    const e = fin(env.sunElev, 30), L = this.light;
    const day = smooth(-3, 14, e), twi = smooth(-12, -1, e), gold = smooth(16, 2, e) * smooth(-6, 0, e);
    L.sun = e > -7 ? 1 : 0;
    if (L.sun) {
      // the shader reddens per cloud height; this is the top-of-atmosphere colour
      const k = 1.12 * lerp(0.85, 1, day);
      L.Lcol = [1.0 * k, 0.975 * k, 0.94 * k];
    } else {
      const m = 0.16 * (1 - gloom * 0.6);
      L.Lcol = [0.55 * m, 0.66 * m, 0.92 * m];
    }
    const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
    let top = mix3([0.016, 0.02, 0.034], [0.2, 0.19, 0.29], twi);
    top = mix3(top, [0.36, 0.44, 0.58], day);
    top = mix3(top, [0.6, 0.5, 0.5], gold * 0.45);
    let bot = mix3([0.05, 0.034, 0.022], [0.1, 0.085, 0.09], twi);
    bot = mix3(bot, [0.17, 0.17, 0.165], day);
    bot = mix3(bot, [0.22, 0.16, 0.13], gold * 0.4);
    const g = 1 - 0.38 * gloom;
    L.ambTop = top.map(v => v * g + flash * 0.25);
    L.ambBot = bot.map(v => v * (1 - 0.25 * gloom) + flash * 0.2);
    L.day = day;
    L.gloom = gloom;
  }

  // ------------------------------------------------------------------ render (inside the stage)
  renderPasses(context, depthTexture) {
    if (!this.cfg || !this.noiseReady || !depthTexture) { this.stats.skipped++; return false; }
    if (!this.want && this.fadeIn <= 0.002) { this.active = false; this.stats.idle = (this.stats.idle || 0) + 1; return false; }
    const scene = this.scene, cam = scene.camera;
    const logDepth = !!(scene.frameState?.useLogDepth ?? scene.logarithmicDepthBuffer);
    this.ensureCommands(context, logDepth);
    if (!this.warm(this.cmds.march.shaderProgram) || !this.warm(this.cmds.resolve.shaderProgram) || this.failed) { this.stats.cold = (this.stats.cold || 0) + 1; return false; }
    if (!finite3(cam.positionWC)) return false;
    this.depthTex = depthTexture;
    const W = depthTexture.width, H = depthTexture.height;
    this.ensureTargets(context, W, H);
    if (!this.frameUniforms(W, H)) { this.stats.badU = (this.stats.badU || 0) + 1; return false; }
    // march -> aux / march; resolve (history = res[cur]) -> res[next]
    const c = this.cmds;
    c.march.framebuffer = this.fbMarch; c.march.renderState = this.rsLow;
    c.march.execute(context);
    const next = 1 - this.cur;
    c.resolve.framebuffer = this.fbRes[next]; c.resolve.renderState = this.rsLow;
    c.resolve.execute(context); // reads res[cur] as history
    this.cur = next;
    this.histValid = true;
    this.active = true;
    this.stats.frames++;
    return true;
  }

  frameUniforms(W, H) {
    const U = this.U, scene = this.scene, cam = scene.camera, cfg = this.cfg;
    const camWC = cam.positionWC;
    const ell = Cesium.Ellipsoid.WGS84;
    // ---- local frame (re-anchored after ANCHOR_M; noise offsets follow so the clouds stay put)
    const carto = ell.cartesianToCartographic(camWC, this._carto || (this._carto = new Cesium.Cartographic()));
    if (!carto || !Number.isFinite(carto.height)) return false;
    const ground = Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, 0, ell, this._gnd || (this._gnd = C3()));
    if (!this.anchor || Cesium.Cartesian3.distance(ground, this.anchor) > ANCHOR_M) this.reanchor(ground, carto.latitude);
    const toA = this.toA;
    const rel = Cesium.Cartesian3.subtract(camWC, this.anchor, this._rel || (this._rel = C3()));
    Cesium.Matrix3.multiplyByVector(toA, rel, U.camA);
    const R = this.R;
    U.R = R;
    const p = U.camA, rz = p.z + R;
    U.camH = (p.x * p.x + p.y * p.y + p.z * p.z + 2 * R * p.z) / (Math.sqrt(p.x * p.x + p.y * p.y + rz * rz) + R);
    Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromElements(p.x, p.y, rz, U.upCam), U.upCam);
    const invView = Cesium.Matrix4.getMatrix3(cam.inverseViewMatrix, this._iv || (this._iv = new Cesium.Matrix3()));
    Cesium.Matrix3.multiply(toA, invView, U.viewToA);
    const pm = cam.frustum.projectionMatrix;
    Cesium.Cartesian4.fromElements(pm[0], pm[5], pm[8], pm[9], U.proj);
    if (!(Number.isFinite(U.proj.x) && U.proj.x !== 0 && U.proj.y !== 0)) return false;
    // ---- previous frame (re-expressed in the current frame)
    const prev = this.prev;
    const fromA = Cesium.Matrix3.transpose(toA, this._fromA || (this._fromA = new Cesium.Matrix3()));
    let histW = this.histValid && prev ? 0.9 : 0;
    if (prev) {
      Cesium.Matrix3.multiply(prev.viewRot, fromA, U.prevAToView);
      Cesium.Matrix3.multiplyByVector(toA, Cesium.Cartesian3.subtract(prev.camWC, this.anchor, this._rel2 || (this._rel2 = C3())), U.prevCamA);
      Cesium.Cartesian4.clone(prev.proj, U.prevProj);
      const moved = Cesium.Cartesian3.distance(prev.camWC, camWC);
      if (moved > 3000 || !Number.isFinite(moved)) histW = 0; // camera jump: no history
    }
    const pv = this.prev || (this.prev = { viewRot: new Cesium.Matrix3(), camWC: C3(), proj: C4() });
    Cesium.Matrix4.getMatrix3(cam.viewMatrix, pv.viewRot);
    Cesium.Cartesian3.clone(camWC, pv.camWC);
    Cesium.Cartesian4.clone(U.proj, pv.proj);
    U.histW = this.noHistory ? 0 : histW;

    U.fullSize.x = W; U.fullSize.y = H; U.lowSize.x = this.tw; U.lowSize.y = this.th;
    U.frame = (this.frame = (this.frame + 1) % 4096);
    // rain shafts are narrow, far-away features: the low slab gets more samples while it rains
    Cesium.Cartesian4.fromElements(cfg.steps, cfg.light, this.raining || this.low.fogSig > 0 ? Math.min(40, cfg.low * 2) : cfg.low, cfg.detail, U.q);

    // ---- layers
    const n = Math.min(3, this.layers.length);
    U.nl = n;
    for (let i = 0; i < 3; i++) {
      const s = this.layers[i];
      if (!s) { Cesium.Cartesian4.fromElements(-1e5, -1e5 + 1, 0, 0, U.lA[i]); continue; }
      Cesium.Cartesian4.fromElements(s.base, s.top, s.cover, s.type, U.lA[i]);
      Cesium.Cartesian4.fromElements(this.drift[i][0], this.drift[i][1], s.ext, s.cells || 0, U.lB[i]);
      Cesium.Cartesian4.fromElements(s.shapeS, s.wxS, s.seed[0], s.seed[1], U.lC[i]);
    }
    const toward = (this.windDir + 180) * D2R;
    // wind direction in the A-frame (east, north): streak direction for cirrus, anvil drift for Cb
    const wd = [Math.sin(toward), Math.cos(toward)];
    if (this.cirrus) Cesium.Cartesian4.fromElements(this.cirrus.h, this.cirrus.cover, this.cirrus.opacity, 52000, U.cirrus);
    else Cesium.Cartesian4.fromElements(0, 0, 0, 52000, U.cirrus);
    Cesium.Cartesian4.fromElements(this.ciDrift[0], this.ciDrift[1], wd[0], wd[1], U.cirrusW);
    const low = this.low;
    const groundH = fin(this.groundH, 0);
    const fogK = low.radiation ? this.morning : 1;
    Cesium.Cartesian4.fromElements(low.fogSig * fogK, fogK > 0.01 ? low.fogDepth : 0, n ? low.rainSig : 0, groundH + low.rainBottom, U.low);
    const lean = 0.12 + Math.min(0.35, this.windMs * 0.02);
    Cesium.Cartesian4.fromElements(groundH, Math.min(low.rainLayer || 0, Math.max(0, n - 1)), wd[0] * lean, wd[1] * lean, U.low2);
    Cesium.Cartesian4.fromElements(this.fogDrift[0], this.fogDrift[1], this.time % 10000, 0, U.low3);

    // ---- light: the sun, or the moon at night (directions from Cesium's uniform state = this frame)
    const us = scene.context.uniformState, L = this.light;
    let dirWC;
    if (L.sun) dirWC = us.sunDirectionWC;
    else {
      // moonDirectionEC -> world
      const m = us.moonDirectionEC;
      dirWC = finite3(m) ? Cesium.Matrix3.multiplyByVector(invView, m, this._md || (this._md = C3())) : us.sunDirectionWC;
    }
    if (!finite3(dirWC)) return false;
    Cesium.Cartesian3.normalize(Cesium.Matrix3.multiplyByVector(toA, dirWC, U.L), U.L);
    Cesium.Cartesian3.fromArray(L.Lcol, 0, U.Lcol);
    U.Lsun = L.sun;
    Cesium.Cartesian3.fromArray(L.ambTop, 0, U.ambTop);
    Cesium.Cartesian3.fromArray(L.ambBot, 0, U.ambBot);

    // ---- flashes
    const now = performance.now();
    let k = 0;
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const f = this.flashes[i];
      const e = f.I * Math.exp(-(now - f.t0) / f.tau);
      if (!(e > 0.01)) { this.flashes.splice(i, 1); continue; }
    }
    for (const f of this.flashes) {
      if (k >= 4) break;
      const e = f.I * Math.exp(-(now - f.t0) / f.tau);
      const q = Cesium.Matrix3.multiplyByVector(toA, Cesium.Cartesian3.subtract(f.p, this.anchor, this._fr || (this._fr = C3())), this._fq || (this._fq = C3()));
      if (!finite3(q)) continue;
      Cesium.Cartesian4.fromElements(q.x, q.y, q.z, f.r, U.flashP[k]);
      Cesium.Cartesian4.fromElements(f.c[0] * e, f.c[1] * e, f.c[2] * e, 0, U.flashC[k]);
      k++;
    }
    U.flashN = k;

    // ---- distances, fade, ground shadows
    const camH = U.camH;
    const vis = fin(this.visM, 20000);
    const haze = clamp(Math.max(vis * 2.6, 26000), 26000, 75000) + camH * 2.5;
    const maxD = clamp(70000 + camH * 4, 70000, 320000);
    const maxCover = this.layers.reduce((m, s) => Math.max(m, s.type > 1.5 ? 0.4 : s.cover), 0);
    const shadow = L.sun ? 0.4 * L.day * (1 - smooth(0.85, 1, maxCover)) * (1 - 0.6 * L.gloom) : 0;
    Cesium.Cartesian4.fromElements(maxD, haze, clamp(this.altFade * this.fadeIn, 0, 1), shadow, U.dist);
    // clearing over the focused airport (as the billboard clouds did)
    const hl = this.hole;
    let hq = null;
    if (hl && Number.isFinite(hl.lat) && Number.isFinite(hl.lon) && Number.isFinite(hl.r)) hq = this.toLocal(Cesium.Cartesian3.fromDegrees(hl.lon, hl.lat, 0, undefined, this._hw || (this._hw = C3())), this._hl || (this._hl = C3()));
    if (hq) Cesium.Cartesian4.fromElements(hq.x, hq.y, clamp(hl.r, 500, 20000), 1, U.hole);
    else Cesium.Cartesian4.fromElements(0, 0, 0, 0, U.hole);
    return true;
  }

  reanchor(ground, lat) {
    const ell = Cesium.Ellipsoid.WGS84;
    const frame = Cesium.Transforms.eastNorthUpToFixedFrame(ground, ell, new Cesium.Matrix4());
    const rot = Cesium.Matrix4.getMatrix3(frame, new Cesium.Matrix3());
    const toA = Cesium.Matrix3.transpose(rot, new Cesium.Matrix3());
    if (this.anchor && this.toA) {
      // keep the clouds where they are: shift the noise offsets by the anchor move (old frame)
      const d = Cesium.Matrix3.multiplyByVector(this.toA, Cesium.Cartesian3.subtract(ground, this.anchor, C3()), C3());
      if (finite3(d) && Math.hypot(d.x, d.y) < 400000) {
        for (const o of [...this.drift, this.ciDrift, this.fogDrift]) { o[0] = wrap(o[0] + d.x); o[1] = wrap(o[1] + d.y); }
      }
    }
    this.anchor = Cesium.Cartesian3.clone(ground, this.anchor);
    this.toA = toA;
    // Gaussian mean radius of curvature at this latitude (sphere approximation of the ellipsoid)
    const a = 6378137, e2 = 0.00669437999014, s = Math.sin(lat);
    const w = 1 - e2 * s * s;
    this.R = Math.sqrt((a * (1 - e2) / Math.pow(w, 1.5)) * (a / Math.sqrt(w)));
    this.histValid = false;
  }

  // ------------------------------------------------------------------ CPU-side queries
  /** weather-map channel (0..1) at A-frame xy for layer i (matches the shader's coverage lookup) */
  sampleWeather(u, v, ch) {
    const W = this.weatherCPU;
    if (!W) return 0;
    const N = W.N;
    const x = (u - Math.floor(u)) * N - 0.5, y = (v - Math.floor(v)) * N - 0.5;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const at = (i, j) => W.data[((((j % N) + N) % N) * N + (((i % N) + N) % N)) * 4 + ch] / 255;
    return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  }
  /** ECEF -> A-frame (null before the first rendered frame) */
  toLocal(cart, out = C3()) {
    if (!this.anchor || !finite3(cart)) return null;
    return Cesium.Matrix3.multiplyByVector(this.toA, Cesium.Cartesian3.subtract(cart, this.anchor, out), out);
  }
  fromLocal(x, y, h, out = C3()) {
    if (!this.anchor) return null;
    // point at height h above the sphere under A-frame (x, y)
    const R = this.R;
    const v = new Cesium.Cartesian3(x, y, R);
    const k = (R + h) / Cesium.Cartesian3.magnitude(v);
    const local = new Cesium.Cartesian3(x * k, y * k, R * k - R);
    const fromA = Cesium.Matrix3.transpose(this.toA, new Cesium.Matrix3());
    return Cesium.Cartesian3.add(this.anchor, Cesium.Matrix3.multiplyByVector(fromA, local, out), out);
  }
  /** rough cloud density at the camera (0..1): drives "in cloud" for other effects */
  inCloud() {
    if (!this.active || !this.anchor) return 0;
    const p = this.U.camA, h = this.U.camH;
    let best = 0;
    this.layers.forEach((s, i) => {
      if (!(h > s.base && h < s.top)) return;
      const h01 = (h - s.base) / (s.top - s.base);
      let c;
      if (s.type > 1.5) c = this.cellAt(p.x, p.y);
      else {
        const d = this.drift[i], u = (p.x + d[0]) / s.wxS + s.seed[0], v = (p.y + d[1]) / s.wxS + s.seed[1];
        const r = this.sampleWeather(u, v, 0), b = this.sampleWeather(u, v, 2);
        const t = clamp(s.type, 0, 1), n = lerp(lerp(r, b, 0.45), lerp(b, r, 0.25), t), soft = lerp(0.32, 0.18, t);
        c = smooth(1 - s.cover - soft * 0.4, 1 - s.cover + soft, n);
      }
      best = Math.max(best, c * smooth(0, 0.15, h01) * (1 - smooth(0.7, 1, h01)));
    });
    return best;
  }
  /** cumulonimbus cell strength (0..1) at A-frame xy, or the densest layer coverage */
  cellAt(x, y) {
    const i = this.layers.findIndex(s => s.type > 1.5);
    if (i < 0) return 0;
    const s = this.layers[i], d = this.drift[i];
    const v = this.sampleWeather((x + d[0]) / (s.wxS * 4) + s.seed[0], (y + d[1]) / (s.wxS * 4) + s.seed[1], 1);
    return clamp((v - (1 - s.cells)) / 0.12, 0, 1);
  }
  /** find a thunderstorm cell near A-frame (x, y): {x, y, base, top} or null */
  findCell(x, y, rMax = 30000, tries = 40) {
    const i = this.layers.findIndex(s => s.type > 1.5);
    if (i < 0) return null;
    const s = this.layers[i];
    let best = null, bestV = 0.25;
    for (let k = 0; k < tries; k++) {
      const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * rMax;
      const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r;
      const v = this.cellAt(px, py);
      if (v > bestV) { bestV = v; best = { x: px, y: py, base: s.base, top: s.top, v }; }
    }
    return best;
  }

  /** debug: read back the low-res targets at (u, v) 0..1 -> {march, aux, res} (RGBA floats) */
  probe(u = 0.5, v = 0.5) {
    const ctx = this.scene.context, gl = ctx._gl;
    if (!this.fbMarch || !this.tw) return null;
    const x = Math.min(this.tw - 1, Math.floor(u * this.tw)), y = Math.min(this.th - 1, Math.floor(v * this.th));
    const read = (fb, att) => {
      const buf = new Float32Array(4);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb._framebuffer);
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + att);
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, buf);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      return Array.from(buf, n => +n.toFixed(4));
    };
    try { return { march: read(this.fbMarch, 0), aux: read(this.fbMarch, 1), res: read(this.fbRes[this.cur], 0), on: this.U.on, histW: this.U.histW, dist: [this.U.dist.x, this.U.dist.y, this.U.dist.z, this.U.dist.w] }; }
    catch (e) { return { error: e.message }; }
  }

  // ------------------------------------------------------------------ GPU timer (debug)
  timerBegin(context) {
    if (!this.measure) return null;
    const gl = context._gl;
    if (this.tq === undefined) this.tq = gl.getExtension("EXT_disjoint_timer_query_webgl2") || null;
    if (!this.tq) return null;
    this.pendingQ ||= [];
    for (let i = this.pendingQ.length - 1; i >= 0; i--) {
      const q = this.pendingQ[i];
      if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
        if (!gl.getParameter(this.tq.GPU_DISJOINT_EXT)) { const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; (this.gpuLog ||= []).push(+ms.toFixed(2)); if (this.gpuLog.length > 40) this.gpuLog.shift(); if (ms < 200) this.gpuMs = this.gpuMs ? this.gpuMs * 0.9 + ms * 0.1 : ms; }
        gl.deleteQuery(q); this.pendingQ.splice(i, 1);
      }
    }
    if (this.pendingQ.length > 4) return null;
    const q = gl.createQuery();
    gl.beginQuery(this.tq.TIME_ELAPSED_EXT, q);
    return q;
  }
  timerEnd(context, q) {
    if (!q) return;
    const gl = context._gl;
    gl.endQuery(this.tq.TIME_ELAPSED_EXT);
    this.pendingQ.push(q);
  }

  // ------------------------------------------------------------------ lifecycle
  fail(e, where) {
    if (!this.failed) console.error(`[weather] volumetric clouds disabled (${where}) - using the billboard clouds`, e);
    this.failed = true;
    this.active = false;
    if (this.stage) this.stage.enabled = false;
  }
  /** healer: hide / show (no state is lost) */
  setHidden(v) { this.hidden = !!v; if (v && this.stage) { this.stage.enabled = false; this.active = false; } }

  info() {
    return {
      supported: this.supported, failed: this.failed, active: this.active, want: this.want, tier: quality.level, cfg: this.cfg,
      layers: this.layers.map(s => ({ base: Math.round(s.base), top: Math.round(s.top), cover: +s.cover.toFixed(2), type: s.type })),
      cirrus: this.cirrus, low: { ...this.low }, flashes: this.flashes.length, size: [this.tw, this.th], gpuMs: +this.gpuMs.toFixed(2), stats: { ...this.stats },
      stageIndex: this.scene.postProcessStages?._stages?.indexOf(this.stage),
    };
  }

  destroy() {
    this.destroyed = true;
    this.offQuality?.();
    try { if (this.stage) this.scene.postProcessStages.remove(this.stage); } catch { /* ignore */ }
    this.destroyTargets();
    this.destroyCommands();
    for (const t of [this.texShape, this.texDetail, this.texWeather, this.dummy, this.dummy3]) { try { t?.destroy(); } catch { /* ignore */ } }
  }
}

function wrap(v) { return v > DRIFT_WRAP ? v - 2 * DRIFT_WRAP : v < -DRIFT_WRAP ? v + 2 * DRIFT_WRAP : v; }
function toRgb(c) {
  if (!c) return [1, 1, 1];
  let r, g, b;
  if (Array.isArray(c) || ArrayBuffer.isView(c)) [r, g, b] = c;
  else if ("red" in c) ({ red: r, green: g, blue: b } = c);
  else if ("r" in c) ({ r, g, b } = c);
  else if ("x" in c) ({ x: r, y: g, z: b } = c);
  return [clamp(fin(r, 1), 0, 4), clamp(fin(g, 1), 0, 4), clamp(fin(b, 1), 0, 4)];
}
