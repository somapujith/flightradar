// Frame-rate governor + layout-free canvas resizing for Cesium's render loop (battery / heat).
//
// Stock Cesium renders on every requestAnimationFrame tick (191 fps at the globe view with vsync
// off; 120 / 144 Hz laptops and phones run the GPU flat out) and resizes per frame: the default loop
// calls CesiumWidget.resize() (canvas.clientWidth / clientHeight) and a Cesium Viewer (the app now
// uses a bare CesiumWidget) adds Viewer.resize() on scene.postUpdate (container size, right after the
// preUpdate listeners - HUD - have mutated the DOM). Each read forces a synchronous style + layout
// whenever the DOM is dirty.
//
// Rendering: our own rAF loop replaces Cesium's default one with the same contract
// (viewer.useDefaultRenderLoop; a render error stops it and shows Cesium's error panel; setting
// useDefaultRenderLoop = true restarts it, see src/aircraftfx/boot.js) and draws only when due:
//   full  (MAX, 60 fps): input in the last 3 s, camera moving (and 1 s after), camera flight /
//         camera-mode blend or any non-free camera mode (follow, chase, cockpit, tower, orbit),
//         tour / drone cam / spotter, replay playing, camera below 40 km (airport views, close-ups:
//         aircraft, vehicles, rain move visibly), globe tiles loading, the first seconds after
//         start or after the tab becomes visible, and any hold() from another module
//   idle  (30 fps): everything else - globe / regional view with a still camera and no input,
//         where aircraft move far less than a pixel per frame
//   deep  (20 fps): globe view (camera above 1,500 km) after 20 s without input
// Frames are evenly paced on whole vsync periods (n = round(refresh / cap)): 60 Hz -> 60 / 30 / 20,
// 120 Hz -> 60 / 30 / 20, 144 Hz -> 72 / 29 / 21. While idle the loop sleeps on a timer until just
// before the next due vsync instead of waking every vsync; any input wakes it at once and the first
// input frame renders on the next vsync. The canvas keeps showing the last frame in between (WebGL
// only presents when drawn to). Explicit widget.render() / viewer.render() calls (screenshots,
// src/tour/screenshot.js) are not governed. quality.js is told the cap (quality._setFrameCap), so a
// deliberate 30 fps is never read as a slow GPU. TAA / motion blur / prewarm count rendered frames
// (frameNumber) and real time, so they are unaffected by the gaps.
//
// Resizing: a ResizeObserver on the canvas (+ a devicePixelRatio media query) marks the size dirty;
// widget.resize() only does work when dirty or when Cesium forced it (resolutionScale /
// useBrowserRecommendedResolution setters - quality.onRes changes come in that way), and a Viewer's
// per-frame postUpdate resize (if any) is removed. A size change seen by the observer is applied and
// drawn inside the observer callback (before that frame paints): no stretched or blank frame. The
// canvas's clientWidth / clientHeight are served from the observer's last values (own getters on the
// canvas element), so the many per-frame reads elsewhere (Cesium's SceneTransforms / camera
// controller, the aircraft layer, lens flare, TAA labels, hover) never flush layout either.
//
// Kill switches: localStorage "frameGovernor" = "off" (stock loop, stock resize); "fpsCap" = "0"
// (no cap: display rate when active) or a number (the full-rate cap, default 60).
// Debug / automation: window.__frameGov  .state()  .set({ enabled, max, idle, deep })
//   .hold(key, on)  (keep full rate while on, e.g. an animation)  .wake(ms)  (full rate for ms)
import { quality } from "./quality.js";

// camera height below which the view is an airport view / close-up (full rate); every airport
// framing (core/camera.js flyToAirport: range <= 60 km at -34 deg, i.e. <= ~34 km up) is below it
const NEAR_M = 40000;
const SPACE_M = 1.5e6;    // globe view: deep idle after DEEP_MS without input
const INPUT_MS = 3000;    // full rate after the last input
const MOTION_MS = 1000;   // full rate after the camera last moved
const DEEP_MS = 20000;
const START_MS = 8000;    // full rate after start (splash, first tiles, shader prewarm)
const WAKE_MS = 1500;     // full rate after the tab becomes visible again
const ERROR_TITLE = "An error occurred while rendering.  Rendering has stopped.";

const ls = k => { try { return localStorage.getItem(k); } catch { return null; } };

export function installFrameGovernor(viewer) {
  if (ls("frameGovernor") === "off" || typeof requestAnimationFrame !== "function") return null;
  // `viewer` is the app's bare CesiumWidget (core/viewer.js); a Cesium Viewer wraps one (.cesiumWidget)
  // and adds its own per-frame Viewer.resize on scene.postUpdate, which is handled below as well
  const widget = viewer.cesiumWidget ?? viewer, scene = viewer.scene, canvas = scene.canvas;
  const wproto = Object.getPrototypeOf(widget);
  const stockRender = wproto.render, stockResize = wproto.resize;
  const viewerResize = widget !== viewer ? Object.getPrototypeOf(viewer).resize : null;
  if (typeof stockRender !== "function" || typeof stockResize !== "function") return null;

  const capPref = ls("fpsCap");
  const cfg = { enabled: true, max: capPref != null && capPref !== "" && Number.isFinite(+capPref) ? +capPref : 60, idle: 30, deep: 20 };
  const now = () => performance.now();

  // ------------------------------------------------------------------ activity signals
  const t0 = now();
  let inputUntil = 0, lastInput = t0, motionUntil = 0, wakeUntil = t0 + START_MS, forceNext = true;
  const holds = new Set();
  let mode = "full", reason = "startup", cap = cfg.max;
  const onInput = e => {
    // a hovering mouse only matters over the globe (hover highlight); anything else anywhere
    if (e.type === "pointermove" && !e.buttons && e.target !== canvas) return;
    const t = now();
    inputUntil = t + INPUT_MS; lastInput = t;
    if (mode !== "full") { forceNext = true; nudge(); } // first input frame on the next vsync
  };
  const inputOpts = { capture: true, passive: true };
  for (const ev of ["pointerdown", "pointermove", "pointerup", "wheel", "touchstart", "touchmove", "keydown", "keyup"]) window.addEventListener(ev, onInput, inputOpts);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    forceNext = true; wakeUntil = Math.max(wakeUntil, now() + WAKE_MS); nudge();
  });

  // camera motion, measured on rendered frames (position relative to height; direction / up to
  // ~0.02 px; fov for zoom-by-fov views)
  const last = new Float64Array(10);
  let rendered = 0;
  scene.postRender.addEventListener(() => {
    rendered++;
    const cam = scene.camera, p = cam.positionWC, d = cam.directionWC, u = cam.upWC;
    const tol = Math.max(1, cam.positionCartographic?.height ?? 1) * 2e-6;
    const fov = cam.frustum?.fovy ?? 0;
    const dx = p.x - last[0], dy = p.y - last[1], dz = p.z - last[2];
    if (dx * dx + dy * dy + dz * dz > tol * tol || 1 - (d.x * last[3] + d.y * last[4] + d.z * last[5]) > 1e-10 ||
        1 - (u.x * last[6] + u.y * last[7] + u.z * last[8]) > 1e-10 || Math.abs(fov - last[9]) > 1e-7) motionUntil = now() + MOTION_MS;
    last[0] = p.x; last[1] = p.y; last[2] = p.z; last[3] = d.x; last[4] = d.y; last[5] = d.z;
    last[6] = u.x; last[7] = u.y; last[8] = u.z; last[9] = fov;
  });

  function decide(t) {
    if (holds.size) return "hold";
    if (t < inputUntil) return "input";
    if (t < motionUntil) return "motion";
    if (t < wakeUntil) return "startup";
    const cam = scene.camera;
    if (cam._currentFlight) return "flight";
    const R = window.__radar, cc = R?.ctx?.camCtl;
    if (cc && (cc.blend || (cc.mode && cc.mode !== "free"))) return "camera";
    const T = R?.tour;
    if (T && (T.droneId || T.director?.active || T.spot?.active)) return "tour";
    const rp = R?.replay?.controller;
    if (rp?.active && !rp.paused) return "replay";
    const h = cam.positionCartographic?.height ?? 0;
    if (h < NEAR_M) return "near";
    if (scene.globe && !scene.globe.tilesLoaded) return "tiles";
    return h > SPACE_M && t - lastInput > DEEP_MS ? "deep" : "idle";
  }

  // ------------------------------------------------------------------ pacing
  // vsync period estimate: 25th percentile of the intervals between back-to-back rAF ticks (a slow
  // frame only lengthens some of them). Without vsync it follows the tick rate.
  const deltas = new Float64Array(32), sorted = new Float64Array(32);
  let lastTick = 0, nd = 0, period = 1000 / 60, ticks = 0, eff = 0;
  function sample(t, chained) {
    const d = t - lastTick; lastTick = t; ticks++;
    if (chained && d > 0.05 && d < 200) deltas[nd++ & 31] = d;
    if ((ticks & 31) === 0 && nd >= 8) {
      const n = Math.min(nd, 32);
      sorted.set(deltas.subarray(0, n));
      period = sorted.subarray(0, n).sort()[n >> 2];
      notify();
    }
  }
  /** vsync periods per rendered frame at a cap */
  const every = fps => Math.max(1, Math.round(1000 / period / fps - 0.1));
  /** rendered-frame rate a cap gives on this display (whole vsync periods) */
  const effective = fps => (fps > 0 && Number.isFinite(fps) ? 1000 / (every(fps) * period) : 1000 / period);
  /** tell quality.js the frame rate the governor deliberately allows (Infinity: uncapped) */
  function notify() {
    const e = !cfg.enabled ? Infinity : cap > 0 ? effective(cap) : Infinity;
    if (e === eff || Math.abs(e - eff) < 0.5) return;
    eff = e;
    try { quality._setFrameCap?.(e); } catch { /* optional */ }
  }
  let lastRender = -1e9;
  function shouldRender(t) {
    const r = decide(t);
    const m = r === "deep" ? "deep" : r === "idle" ? "idle" : "full";
    const c = m === "deep" ? cfg.deep : m === "idle" ? cfg.idle : cfg.max;
    if (m !== mode || c !== cap) { mode = m; cap = c; notify(); }
    reason = r;
    if (forceNext || !(c > 0)) return true;
    return t - lastRender >= (every(c) - 0.5) * period;
  }

  // ------------------------------------------------------------------ resize
  let dirty = true, roActive = false;
  const nativeW = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth")?.get;
  const nativeH = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")?.get;
  // The canvas's CSS size, as of the last layout. Cesium (SceneTransforms.worldToWindowCoordinates,
  // the camera controller, picking) and add-ons (aircraft layer, lens flare, TAA labels) read
  // canvas.clientWidth / clientHeight every frame - each read flushes style + layout when the DOM is
  // dirty. Served from this cache (own getters on the canvas element); the observer refreshes it.
  let cw = 0, ch = 0;
  if (typeof ResizeObserver === "function" && nativeW && nativeH) {
    try {
      new ResizeObserver(() => {
        // layout is clean inside observer callbacks: these native reads are free
        const w = nativeW.call(canvas), h = nativeH.call(canvas);
        cw = w; ch = h;
        if (!cfg.enabled) return;
        if (w === widget._canvasClientWidth && h === widget._canvasClientHeight && window.devicePixelRatio === widget._lastDevicePixelRatio) return;
        dirty = true;
        // apply and draw now, before this frame paints (setting canvas.width clears the buffer)
        if (running && widget._useDefaultRenderLoop && !widget.isDestroyed()) {
          try { viewer.resize(); stockRender.call(widget); } catch (e) { console.warn("[frameGov] resize render", e); }
        }
      }).observe(canvas);
      cw = nativeW.call(canvas); ch = nativeH.call(canvas);
      Object.defineProperty(canvas, "clientWidth", { configurable: true, get() { return cfg.enabled ? cw : nativeW.call(this); } });
      Object.defineProperty(canvas, "clientHeight", { configurable: true, get() { return cfg.enabled ? ch : nativeH.call(this); } });
      roActive = true;
    } catch (e) { console.warn("[frameGov] ResizeObserver unavailable:", e?.message || e); }
  }
  let dprMq = null;
  const onDpr = () => { dirty = true; forceNext = true; armDpr(); nudge(); };
  function armDpr() {
    try {
      dprMq?.removeEventListener("change", onDpr);
      dprMq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMq.addEventListener("change", onDpr);
    } catch { /* old browser: window resize still marks dirty below */ }
  }
  armDpr();
  if (!roActive) window.addEventListener("resize", () => { dirty = true; nudge(); });

  let viewerResizeHooked = true;
  const hookViewerResize = on => {
    if (typeof viewerResize !== "function" || on === viewerResizeHooked) return;
    if (on) scene.postUpdate.addEventListener(viewerResize, viewer);
    else scene.postUpdate.removeEventListener(viewerResize, viewer);
    viewerResizeHooked = on;
  };
  widget.resize = function () {
    if (!cfg.enabled || !roActive) return stockResize.call(this);
    if (!dirty && !this._forceResize) return;
    dirty = false;
    stockResize.call(this);
    forceNext = true; // a resized canvas is blank until drawn: draw in this same tick
  };
  // the Viewer's per-frame layout read (credits / widget layout): only on observed size changes
  if (roActive) { hookViewerResize(false); viewer.resize(); }

  // ------------------------------------------------------------------ the render loop
  let rafId = 0, sleepTimer = 0, running = false, chained = false;
  function stop() {
    running = false; widget._renderLoopRunning = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = 0; }
  }
  function frame(ts) {
    rafId = 0;
    if (!running) return;
    if (widget.isDestroyed() || !widget._useDefaultRenderLoop || !cfg.enabled) { stop(); return; }
    try {
      sample(ts, chained);
      widget.resize();
      if (shouldRender(ts)) { forceNext = false; lastRender = ts; stockRender.call(widget); }
    } catch (error) { // same as Cesium's loop: stop and show the error panel
      widget._useDefaultRenderLoop = false; stop();
      if (widget._showRenderLoopErrors) widget.showErrorPanel(ERROR_TITLE, undefined, error);
      return;
    }
    if (!widget._useDefaultRenderLoop) { stop(); return; } // scene.renderError stopped the loop
    // idle: sleep until ~3/4 of a vsync before the next due frame (one wake-up per frame)
    if (mode !== "full" && !forceNext && cap > 0) {
      const delay = lastRender + (every(cap) - 0.75) * period - now();
      if (delay > 2) { chained = false; sleepTimer = setTimeout(wake, delay); return; }
    }
    chained = true;
    rafId = requestAnimationFrame(frame);
  }
  function wake() { sleepTimer = 0; if (running && !rafId) { chained = false; rafId = requestAnimationFrame(frame); } }
  function nudge() { if (sleepTimer) { clearTimeout(sleepTimer); wake(); } }
  function start() {
    if (running) return;
    running = true; widget._renderLoopRunning = true; chained = false;
    rafId = requestAnimationFrame(frame);
  }
  // viewer.useDefaultRenderLoop (Viewer forwards to the widget): our loop while enabled
  const loopProp = {
    configurable: true,
    get() { return this._useDefaultRenderLoop; },
    set(v) {
      if (this._useDefaultRenderLoop === v) return;
      this._useDefaultRenderLoop = v;
      if (v) start(); else stop();
    },
  };
  /** Cesium's loop is already ticking: its pending tick sees _useDefaultRenderLoop = false and
   *  exits; ours starts in the same frame, right after it (rAF callbacks run in order). */
  function takeOver() {
    const wasOn = widget._useDefaultRenderLoop;
    widget._useDefaultRenderLoop = false;
    requestAnimationFrame(ts => {
      if (!cfg.enabled || widget.isDestroyed()) return;
      Object.defineProperty(widget, "useDefaultRenderLoop", loopProp);
      if (!wasOn) return; // stopped (render error): a later useDefaultRenderLoop = true restarts it
      widget._useDefaultRenderLoop = true;
      running = true; widget._renderLoopRunning = true; chained = false;
      frame(ts);
    });
  }
  /** back to Cesium's own loop (runtime kill switch / A-B measurements) */
  function handBack() {
    const wasOn = widget._useDefaultRenderLoop;
    stop();
    delete widget.useDefaultRenderLoop;
    widget._useDefaultRenderLoop = false;
    if (wasOn) widget.useDefaultRenderLoop = true; // prototype setter: starts Cesium's loop
  }
  takeOver();

  // ------------------------------------------------------------------ debug / automation
  let rateT = now(), rateN = 0, rateTicks = 0, rate = 0, tickRate = 0;
  const api = {
    get mode() { return mode; },
    get reason() { return reason; },
    get cap() { return cap; },
    state() {
      const t = now(), dt = (t - rateT) / 1000;
      if (dt > 0.5) { rate = (rendered - rateN) / dt; tickRate = (ticks - rateTicks) / dt; rateT = t; rateN = rendered; rateTicks = ticks; }
      return { enabled: cfg.enabled, running, mode, reason, cap, target: +(cap > 0 ? effective(cap) : 1000 / period).toFixed(1), refreshHz: +(1000 / period).toFixed(1), fps: +rate.toFixed(1), ticks: +tickRate.toFixed(1), resizeObserver: roActive, cfg: { ...cfg } };
    },
    set(o = {}) {
      for (const k of ["max", "idle", "deep"]) if (Number.isFinite(o[k]) && o[k] >= 0) cfg[k] = o[k];
      if (typeof o.enabled === "boolean" && o.enabled !== cfg.enabled) {
        cfg.enabled = o.enabled;
        hookViewerResize(!cfg.enabled || !roActive);
        dirty = true; forceNext = true;
        if (cfg.enabled) takeOver(); else handBack();
        notify();
      }
      nudge();
      return api.state();
    },
    hold(key, on = true) { if (on) holds.add(key); else holds.delete(key); if (on && mode !== "full") { forceNext = true; nudge(); } },
    wake(ms = INPUT_MS) { wakeUntil = Math.max(wakeUntil, now() + ms); if (mode !== "full") { forceNext = true; nudge(); } },
  };
  window.__frameGov = api;
  return api;
}
