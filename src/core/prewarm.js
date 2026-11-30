// Shader pre-warming and non-blocking shader linking.
//
// Why: almost every main-thread hitch > 500 ms in this app is a blocking WebGL program link inside
// Cesium (ShaderProgram._bind -> gl.getProgramParameter(LINK_STATUS)). Cesium links lazily, on the
// first draw that needs a program, and waits for the driver (ANGLE/D3D11 HLSL compile: 0.1-2 s per
// program). Three mechanisms here, all installed by installPrewarm(viewer) from core/viewer.js:
//
// 1. Async linking (KHR_parallel_shader_compile). When a draw needs a program that is not linked
//    yet, an identical program (same GLSL text + attribute bindings) is compiled in the background
//    through the extension and the draw is skipped (the object simply appears a few frames later).
//    Once the driver reports COMPLETION_STATUS_KHR, Cesium's own link of the same source hits
//    Chrome's GPU program cache and costs a few ms instead of hundreds. Only plain scene draws are
//    deferred (globe / 3D tiles / opaque / translucent, render pass only): picking, compute,
//    classification, environment and overlay commands keep the stock blocking path. Post-process
//    stages report ready=false until their program is warm (the collection skips them meanwhile).
//    A program still not ready after MAX_WAIT_MS falls back to the blocking link. Without the
//    extension this part is a no-op. Kill switch: localStorage "asyncShaders" = "0". Terrain tiles stay
//    synchronous by default ("globe" defers them too: (a deferred terrain tile is a brief hole, usually < 0.5 s, mostly while
//    flying in / entering the diorama; globe jobs therefore bypass the job queue).
// 2. Program retention. Cesium's ShaderCache destroys a program as soon as its last user goes away
//    (an airport scene torn down, a post stage disabled), so revisits relink. Released programs are
//    kept (LRU, RETAIN_MAX entries) and resurrected by Cesium's own cache lookup.
// 3. A pre-warm queue for other modules: work registered here runs one task per idle slice after
//    the globe has drawn, so expensive variants are compiled before they are needed.
//
// ---------------------------------------------------------------------------------------- hook API
//   window.__prewarm.register(name, fn, { when: "idle" | "low", priority: 0 })
//     fn(h) runs once, one task per idle slice. "idle" (default): after the globe's first tiles.
//     "low": once the camera first descends below ~300 km (fog / shadow shader variants match the
//     airport views then). fn may return a Promise; the next task waits for it.
//     Modules loading before core/viewer.js may push [name, fn, opts] to window.__prewarmQueue.
//   h (helper passed to fn):
//     h.viewer, h.scene (Cesium classes: import them from "cesium")
//     h.primitive({ appearance, attributes, geometry, shadows, allowPicking, translucent })
//         -> a 1 cm hidden Primitive with that appearance (+ per-instance attributes such as
//            { color: ColorGeometryInstanceAttribute.fromColor(...) } - they change the generated
//            shader, so pass the same attribute set your real primitives use), drawn until its
//            programs are linked, then hidden and kept alive forever (programs never freed).
//     h.keep(obj, { hideWhenWarm = true })  add your own primitive / Model (it should be culled off
//            nothing: cull:false, or placed in view) - shown until warm, then hidden, kept alive.
//     h.whenWarm(maxMs = 10000) -> Promise resolved once no async shader is pending (>= 3 frames).
//     h.frames(n) -> Promise resolved after n rendered frames.
//   window.__prewarm.stats() -> counters (async jobs, skipped draws, fallbacks, retained programs)
//   window.__prewarm.async  -> true when async linking is active
import * as Cesium from "cesium";

const MAX_WAIT_MS = 6000; // a deferred draw blocks after this long (driver stuck / extension lying)
const FRAME_LINK_BUDGET_MS = 24; // cache-warm Cesium links allowed per frame before deferring more
const RETAIN_MAX = 320;
const MAX_PENDING = 6; // background compiles in flight (more only queue up inside the GPU process)
const MAX_NEW_PER_FRAME = 2; // released shader programs kept alive (LRU)
const LOW_ALT = 300000; // "low" tasks: camera below this height (m)

let installed = null;

export function installPrewarm(viewer) {
  if (installed) return installed;
  const scene = viewer.scene;
  const context = scene.context;
  const gl = context?._gl;
  const stats = { jobs: 0, pending: 0, done: 0, failed: 0, skipped: 0, budgetDeferred: 0, fallbacks: 0, queued: 0, warmLinks: 0, warmLinkMs: 0, maxWarmLinkMs: 0, syncLinks: 0, syncLinkMs: 0, retained: 0, resurrected: 0, evicted: 0, tasks: 0, taskNames: [] };
  const links = []; // slow (> 50 ms) Cesium links seen by the draw hook, for profiling
  // declared before anything can call register() (no temporal-dead-zone if a later step throws)
  const tasks = [];
  let started = false, running = false;
  const api = { async: false, stats: () => ({ ...stats, taskNames: stats.taskNames.slice(), slowLinks: links.slice() }), register, version: 1 };

  // default: terrain tiles link synchronously (never a hole in the ground; a few longer hitches).
  // localStorage "asyncShaders" = "globe" defers terrain too, "0" disables async linking entirely.
  let off = false, noGlobe = true;
  try {
    const v = localStorage.getItem("asyncShaders");
    off = v === "0";
    noGlobe = v !== "globe";
  } catch { /* storage blocked */ }
  const ext = !off && gl ? gl.getExtension("KHR_parallel_shader_compile") : null;
  let frameLinkMs = 0, frameNo = 0;
  scene.preRender.addEventListener(() => { frameLinkMs = 0; frameNo++; });

  // ------------------------------------------------------------------ 1. async linking
  const jobs = new WeakMap(); // Cesium ShaderProgram -> { prog, vs, fs, t0, state }
  const PENDING = 1, READY = 2, FAILED = 3;
  const pendingSet = new Set();

  const startJob = sp => {
    const vsText = sp._vertexShaderText, fsText = sp._fragmentShaderText;
    if (typeof vsText !== "string" || typeof fsText !== "string") return null;
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vsText);
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fsText);
    gl.compileShader(fs);
    const prog = gl.createProgram();
    prog.__asyncWarm = true; // tag for profiling tools
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    // identical bindings (same iteration order as Cesium's createAndLinkProgram) -> same cache key
    const locs = sp._attributeLocations;
    if (locs) for (const a in locs) if (Object.prototype.hasOwnProperty.call(locs, a)) gl.bindAttribLocation(prog, locs[a], a);
    gl.linkProgram(prog);
    const j = { prog, vs, fs, t0: performance.now(), state: PENDING };
    jobs.set(sp, j);
    pendingSet.add(j);
    stats.jobs++;
    stats.pending = pendingSet.size;
    return j;
  };
  const poll = j => {
    if (j.state !== PENDING) return j.state;
    if (!gl.getProgramParameter(j.prog, ext.COMPLETION_STATUS_KHR)) return PENDING;
    // complete: resolving the status is now free; Cesium's identical link will hit the program cache
    const ok = gl.getProgramParameter(j.prog, gl.LINK_STATUS);
    gl.deleteShader(j.vs);
    gl.deleteShader(j.fs);
    gl.deleteProgram(j.prog);
    j.prog = j.vs = j.fs = null;
    j.state = ok ? READY : FAILED;
    pendingSet.delete(j);
    stats.pending = pendingSet.size;
    if (ok) stats.done++; else stats.failed++;
    return j.state;
  };
  /** true when the program may be linked now (warm, failed -> let Cesium report it, or timed out) */
  const asked = new WeakMap(); // programs waiting for a free job slot -> first request time
  let newJobsFrame = -1, newJobs = 0;
  const warm = (sp, urgent = false) => {
    let j = jobs.get(sp);
    if (!j) {
      const now = performance.now();
      if (!asked.has(sp)) asked.set(sp, now);
      if (newJobsFrame !== frameNo) { newJobsFrame = frameNo; newJobs = 0; }
      // globe tiles jump the queue: a deferred tile is a visible hole, a deferred model just pops in later
      if (!urgent && (pendingSet.size >= MAX_PENDING || newJobs >= MAX_NEW_PER_FRAME)) {
        if (now - asked.get(sp) > MAX_WAIT_MS) { stats.fallbacks++; return true; }
        stats.queued++;
        return false;
      }
      newJobs++;
      j = startJob(sp);
      if (!j) return true;
      j.t0 = asked.get(sp);
    }
    const st = poll(j);
    if (st !== PENDING) return true;
    if (performance.now() - j.t0 > MAX_WAIT_MS) { stats.fallbacks++; j.state = FAILED; pendingSet.delete(j); stats.pending = pendingSet.size; return true; }
    return false;
  };
  // poll pending jobs once per frame even when nothing draws them any more (frees the GL objects)
  scene.postRender.addEventListener(() => { if (pendingSet.size) for (const j of [...pendingSet]) poll(j); });

  const ContextProto = Cesium.Context?.prototype;
  const Pass = Cesium.Pass;
  const deferPass = Pass ? new Set([Pass.CESIUM_3D_TILE, Pass.OPAQUE, Pass.TRANSLUCENT, ...(noGlobe ? [] : [Pass.GLOBE])]) : null;
  const sampleOk = (() => { // private-field sanity check (Cesium internals this relies on)
    try {
      const sp = new Cesium.ShaderProgram({ gl, vertexShaderText: "void main(){}", fragmentShaderText: "void main(){}", attributeLocations: {} });
      return "_program" in sp && typeof sp._vertexShaderText === "string" && typeof sp._fragmentShaderText === "string";
    } catch { return false; }
  })();
  if (ext && ContextProto?.draw && deferPass && sampleOk) {
    api.async = true;
    const fsOf = () => scene.frameState || scene._frameState;
    const draw = ContextProto.draw;
    ContextProto.draw = function (drawCommand, passState, shaderProgram, uniformMap) {
      const sp = shaderProgram ?? drawCommand._shaderProgram;
      if (this === context && sp && sp._program === undefined) {
        const passes = fsOf()?.passes;
        if (passes && passes.render && !passes.pick && !passes.pickVoxel && deferPass.has(drawCommand._pass)) {
          if (!warm(sp, drawCommand._pass === Pass.GLOBE)) { stats.skipped++; return; }
          if (frameLinkMs > FRAME_LINK_BUDGET_MS) { stats.budgetDeferred++; return; }
        }
        const t = performance.now();
        draw.call(this, drawCommand, passState, shaderProgram, uniformMap);
        const ms = performance.now() - t;
        frameLinkMs += ms;
        const j = jobs.get(sp);
        if (j) { stats.warmLinks++; stats.warmLinkMs += ms; if (ms > stats.maxWarmLinkMs) stats.maxWarmLinkMs = Math.round(ms); }
        else { stats.syncLinks++; stats.syncLinkMs += ms; }
        if (ms > 50 && links.length < 200) links.push({ ms: Math.round(ms), pass: drawCommand._pass, warm: j ? j.state : 0, waited: j ? Math.round(t - j.t0) : 0, render: !!passes?.render, pick: !!passes?.pick });
        return;
      }
      return draw.call(this, drawCommand, passState, shaderProgram, uniformMap);
    };
    // Primitive's createShaderProgram -> validateShaderMatching reads sp.vertexAttributes right
    // after creating the program (only to validate attribute names), which forces a blocking link
    // outside any draw. The prototype accessor is non-configurable, so programs handed out by the
    // cache get an own accessor that answers {} until the program is linked.
    const SCp = Cesium.ShaderCache?.prototype;
    const spCache = context.shaderCache || context._shaderCache;
    const attrDesc = Object.getOwnPropertyDescriptor(Cesium.ShaderProgram.prototype, "vertexAttributes");
    if (SCp?.getShaderProgram && spCache && attrDesc?.get) {
      const NONE = Object.freeze({});
      const getSP = SCp.getShaderProgram;
      SCp.getShaderProgram = function (options) {
        const sp = getSP.call(this, options);
        if (this === spCache && sp && !Object.prototype.hasOwnProperty.call(sp, "vertexAttributes")) {
          try {
            Object.defineProperty(sp, "vertexAttributes", { configurable: true, get() { return this._program !== undefined ? attrDesc.get.call(this) : NONE; } });
          } catch { /* frozen / changed internals: keep the stock (blocking) accessor */ }
        }
        return sp;
      };
    }
    // post-process stages: kept "not ready" (the collection skips them, input passes through) until
    // their program is warm. `ready` itself is a non-configurable accessor, so update() - which
    // recomputes the private _ready flag every frame and builds the draw command - is wrapped; the
    // collection re-checks readiness right after updating its stages.
    const PPS = Cesium.PostProcessStage?.prototype;
    if (PPS?.update && PPS.execute) {
      const update = PPS.update;
      PPS.update = function (ctx, useLogDepth) {
        update.call(this, ctx, useLogDepth);
        if (!this._ready || ctx !== context) return;
        const sp = this._command?.shaderProgram;
        if (sp && sp._program === undefined && !warm(sp)) { this._ready = false; stats.skipped++; }
      };
    }
  }

  // ------------------------------------------------------------------ 2. program retention
  const cache = context?.shaderCache || context?._shaderCache;
  const SC = Cesium.ShaderCache?.prototype;
  if (cache && SC?.destroyReleasedShaderPrograms && "_shadersToRelease" in cache) {
    const destroyReleased = SC.destroyReleasedShaderPrograms;
    const retained = new Map(); // keyword -> cachedShader (insertion order = LRU)
    SC.destroyReleasedShaderPrograms = function () {
      if (this !== cache) return destroyReleased.call(this);
      const rel = this._shadersToRelease;
      let any = false;
      for (const k in rel) {
        if (!Object.prototype.hasOwnProperty.call(rel, k)) continue;
        retained.delete(k);
        retained.set(k, rel[k]);
        any = true;
      }
      if (!any) return;
      this._shadersToRelease = {};
      if (retained.size > RETAIN_MAX) {
        const evict = {};
        for (const [k, cs] of retained) {
          if (retained.size <= RETAIN_MAX) break;
          retained.delete(k);
          // resurrected (back in use) or already replaced: just forget it
          if (cs.count > 0 || this._shaders[k] !== cs) { stats.resurrected++; continue; }
          evict[k] = cs;
          stats.evicted++;
        }
        this._shadersToRelease = evict;
        destroyReleased.call(this);
      }
      stats.retained = retained.size;
    };
  }

  // ------------------------------------------------------------------ 3. pre-warm task queue
  const hidden = new Cesium.PrimitiveCollection({ show: true, destroyPrimitives: true });
  scene.primitives.add(hidden);
  const frameWaiters = [];
  scene.postRender.addEventListener(() => {
    for (let i = frameWaiters.length - 1; i >= 0; i--) if (frameNo >= frameWaiters[i].n) { frameWaiters[i].r(); frameWaiters.splice(i, 1); }
  });
  const frames = n => new Promise(r => frameWaiters.push({ n: frameNo + n, r }));
  const whenWarm = async (maxMs = 10000) => {
    const t0 = performance.now();
    let quiet = 0;
    while (performance.now() - t0 < maxMs) {
      await frames(1);
      quiet = pendingSet.size ? 0 : quiet + 1;
      if (quiet >= 3) return true;
    }
    return false;
  };
  const keep = async (obj, { hideWhenWarm = true } = {}) => {
    if (!obj) return obj;
    if (!hidden.contains(obj)) hidden.add(obj);
    obj.show = true;
    await frames(2);
    await whenWarm();
    if (hideWhenWarm) obj.show = false;
    return obj;
  };
  const primitive = (opts = {}) => {
    const geometry = opts.geometry || Cesium.BoxGeometry.fromDimensions({
      dimensions: new Cesium.Cartesian3(0.01, 0.01, 0.01),
      vertexFormat: opts.appearance?.vertexFormat || Cesium.VertexFormat.POSITION_NORMAL_AND_ST,
    });
    const p = new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({ geometry, attributes: opts.attributes || {} }),
      appearance: opts.appearance, asynchronous: false, cull: false, allowPicking: !!opts.allowPicking,
      shadows: opts.shadows ?? Cesium.ShadowMode.DISABLED, releaseGeometryInstances: true,
    });
    return keep(p);
  };
  /** compiles (in the background) and links a program Cesium will request later with the same
   *  sources, and holds a cache reference so it is never freed. Returns the ShaderProgram. */
  const program = async ({ vertexShaderSource, fragmentShaderSource, attributeLocations }) => {
    const sp = Cesium.ShaderProgram.fromCache({ context, vertexShaderSource, fragmentShaderSource, attributeLocations });
    if (api.async) {
      const t0 = performance.now();
      while (!warm(sp) && performance.now() - t0 < MAX_WAIT_MS + 1000) await frames(1);
    }
    void sp.numberOfVertexAttributes; // links now (a cache hit once warm)
    return sp;
  };
  const helper = { viewer, scene, primitive, keep, whenWarm, frames, program };

  function register(name, fn, opts = {}) {
    if (typeof name === "function") { opts = fn || {}; fn = name; name = fn.name || `task${tasks.length}`; }
    tasks.push({ name, fn, when: opts.when || "idle", priority: opts.priority || 0 });
    tasks.sort((a, b) => b.priority - a.priority);
    kick();
  }
  const t0 = performance.now();
  const ric = window.requestIdleCallback ? cb => window.requestIdleCallback(cb, { timeout: 800 }) : cb => setTimeout(cb, 120);
  function kick() { if (started && !running) ric(runNext); }
  async function runNext() {
    if (running) return;
    const camH = scene.camera.positionCartographic?.height ?? Infinity;
    const i = tasks.findIndex(t => t.when !== "low" || camH < LOW_ALT);
    if (i < 0) return; // only "low" tasks left: the camera listener retries
    const t = tasks.splice(i, 1)[0];
    running = true;
    try { await t.fn(helper); } catch (e) { console.warn(`[prewarm] task ${t.name} failed:`, e); }
    stats.tasks++;
    stats.taskNames.push(t.name);
    running = false;
    if (tasks.length) setTimeout(kick, 50);
  }
  // start once the globe has drawn its first tiles (or after 10 s), one task per idle slice
  const onFrame = () => {
    if (!started && ((scene.globe?.tilesLoaded && performance.now() - t0 > 1500) || performance.now() - t0 > 10000)) { started = true; kick(); }
    if (started && !running && tasks.length && frameNo % 30 === 0) kick();
  };
  scene.postRender.addEventListener(onFrame);

  // built-in: Cesium's one-shot compute shaders, linked synchronously the first time a PBR model
  // (BRDF lookup table, ~1.5 s) or a CloudCollection (noise texture) appears; same sources/bindings
  // as BrdfLutGenerator / CloudCollection -> the same cached program objects
  register("cesium-compute", async h => {
    const quad = { position: 0, textureCoordinates: 1 };
    if (Cesium._shadersViewportQuadVS && Cesium._shadersBrdfLutGeneratorFS)
      await h.program({ vertexShaderSource: Cesium._shadersViewportQuadVS, fragmentShaderSource: Cesium._shadersBrdfLutGeneratorFS, attributeLocations: quad });
    if (Cesium._shadersCloudNoiseVS && Cesium._shadersCloudNoiseFS)
      await h.program({ vertexShaderSource: Cesium._shadersCloudNoiseVS, fragmentShaderSource: Cesium._shadersCloudNoiseFS, attributeLocations: { position: 0 } });
  }, { priority: 10 });

  // built-in: the plain per-instance-colour appearances used by airports / ground traffic
  register("per-instance-color", async h => {
    const color = { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.WHITE) };
    for (const [o, shadows] of [[{ flat: false, translucent: false }, Cesium.ShadowMode.RECEIVE_ONLY], [{ flat: false, translucent: false, closed: true }, Cesium.ShadowMode.ENABLED]]) {
      await h.primitive({ appearance: new Cesium.PerInstanceColorAppearance(o), attributes: color, shadows });
    }
  }, { when: "low" });

  // publish last: register() is only reachable once every part above is initialised
  const early = Array.isArray(window.__prewarmQueue) ? window.__prewarmQueue : [];
  installed = api;
  window.__prewarm = api;
  window.__prewarmQueue = { push: q => register(...q) };
  for (const q of early) { try { register(...q); } catch { /* bad entry */ } }
  return api;
}
