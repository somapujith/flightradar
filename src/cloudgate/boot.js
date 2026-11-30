// AeroScope add-on: "cloud gate". When the camera heads for an airport whose 3D scene is not built
// yet, a cumulus bank rolls in from the screen edges and closes over the view, every aircraft visual
// is hidden while the airport builds behind it, then the clouds part from the centre outward to reveal
// the finished airport and the traffic comes back. Fully automatic (no dock button).
//
// Detection is from the outside: camCtl.flyToAirport is wrapped (chips, search, airport clicks and
// add-ons all go through it), and AirportManager's scenes are polled at 5 Hz for the zoom-down case.
// An optional `airport:build` window event ({detail:{icao, phase:'start'|'done'}}) is honoured too.
// Debug handle: window.__cloudgate (state, close(icao), open(), bench()).
import "./cloudgate.css";
import { Cartesian3, JulianDate, Matrix3, PrimitiveCollection, Simon1994PlanetaryPositions, Transforms } from "cesium";
import { CloudRenderer } from "./clouds.js";
import { sunElevation, dist, smoothstep } from "../core/geo.js";

const CFG = {
  closeMs: 1050,        // edges -> fully closed
  openMs: 1250,         // centre -> fully clear
  settleMs: 200,        // after the build reports done: first-frame shader compile
  tilesMs: 2500,        // max extra wait for globe tiles once the airport is built
  safetyMs: 8000,       // always clear this long after closing
  minBuildMs: 300,      // zoom-down trigger: the build must still be running after this
  pollMs: 200,
  hideAt: 0.22,         // close progress at which aircraft are hidden
  showAt: 0.72,         // open progress at which aircraft come back
  reducedMs: 300,
  maxCamH: 40000,       // zoom-down trigger only below this camera height (m)
  nearM: 12000,         // ... and for the airport under the view centre
};

const reduced = () => { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; } };

const S = {
  R: null, rend: null, canvas: null,
  phase: "idle", // idle | closing | closed | opening
  icao: null, t0: 0, tPhase: 0, closedAt: 0, doneAt: 0, builtAt: 0,
  closeP: 0, openP: 0, raf: 0, seed: 0,
  hiddenByUs: false, sunEcef: null, night: 0,
  seen: new Set(),       // airports revealed this session (never gate them again)
  watch: new Map(),      // zoom-down candidates: icao -> first time seen building
  events: new Map(),     // icao -> 'start' | 'done' from the optional airport:build event
  layoutAt: new Map(),   // icao -> time its OSM layout arrived (fresh vs cached builds)
  stats: { gates: 0, lastMs: 0 },
};

const poll = setInterval(() => {
  const R = window.__radar;
  if (R?.ctx?.apMgr && R.ctx.camCtl && R.ctx.layer && R.viewer) { clearInterval(poll); install(R); }
}, 300);

function install(R) {
  S.R = R;
  const cv = document.createElement("canvas");
  cv.id = "cloudgate";
  cv.setAttribute("aria-hidden", "true");
  const hud = document.getElementById("hud");
  document.body.insertBefore(cv, hud || null);
  S.canvas = cv;
  // compile the shader off the critical path so the first trigger doesn't hitch
  const init = () => { try { S.rend = new CloudRenderer(cv, 0.5); } catch (e) { console.warn("[cloudgate] disabled:", e.message); } };
  (typeof requestIdleCallback === "function" ? requestIdleCallback(init, { timeout: 3000 }) : setTimeout(init, 500));

  // every fly-to-airport goes through the camera controller
  const cam = R.ctx.camCtl;
  const orig = cam.flyToAirport;
  if (typeof orig === "function" && !orig.__cloudgate) {
    const wrapped = function (ap, opts) {
      try { onFlyTo(ap); } catch (e) { console.warn("[cloudgate]", e); }
      return orig.call(this, ap, opts);
    };
    wrapped.__cloudgate = true;
    cam.flyToAirport = wrapped;
  }
  R.ctx.layoutStore?.on?.(icao => S.layoutAt.set(icao, performance.now()));
  window.addEventListener("airport:build", e => {
    const d = e.detail || {};
    if (d.icao) S.events.set(d.icao, d.phase);
  });
  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && S.phase !== "idle") finish();
  }, true);
  setInterval(tick, CFG.pollMs);

  window.__cloudgate = {
    get state() { return { phase: S.phase, icao: S.icao, closeP: +S.closeP.toFixed(3), openP: +S.openP.toFixed(3), hidden: S.hiddenByUs, night: +S.night.toFixed(2), built: S.icao ? builtState(S.icao) : null, stats: { ...S.stats } }; },
    close: icao => gate(icao || "TEST", true),
    open: () => startOpen(),
    finish,
    CFG,
    _S: S, _built: icao => builtState(icao),
    /** GPU ms per frame; default 1280x720 = the half-res buffer of a 2560x1440 screen */
    bench: async (n = 60, w = 1280, h = 720, close = 1, open = 0) => {
      if (!S.rend || S.phase !== "idle") return null;
      const r = await S.rend.bench({ time: 3, close, open, night: 0, fade: 1, seed: 0.37, light: [0.6, 0.7, 0.2] }, n, w, h);
      S.rend.resize();
      return r;
    },
    /** debug still: draw one frame (idle only); preview(null) hides it */
    preview(close, open = 0, night = 0, time = 2) {
      if (!S.rend || S.phase !== "idle") return false;
      if (close == null) { S.canvas.style.display = "none"; S.R.ctx.layer.setHidden?.(false); return true; }
      S.canvas.style.display = "block";
      S.R.ctx.layer.setHidden?.(true);
      S.rend.draw({ time, close, open, night, fade: 1, seed: 0.37, light: screenLight() });
      return true;
    },
  };
}

// ------------------------------------------------------------------ build state (read from outside)
const apMgr = () => S.R?.ctx?.apMgr;

/** walk a primitive collection: false while any async primitive (worker geometry / model) is loading */
function primsReady(c, depth = 0) {
  if (!c || depth > 4 || c.isDestroyed?.()) return true;
  if (c instanceof PrimitiveCollection) {
    for (let i = 0; i < c.length; i++) if (!primsReady(c.get(i), depth + 1)) return false;
    return true;
  }
  return c.ready !== false || c.show === false;
}

/** 'none' (no scene yet) | 'building' | 'built' */
function builtState(icao) {
  const ev = S.events.get(icao);
  const sc = apMgr()?.sceneFor?.(icao);
  if (!sc) return "none";
  // NB: a palette rebuild (sc.oldRoot) also counts as building: auto visual modes re-colour a scene that
  // may itself still be half-built; airports revealed before are never gated again (S.seen) anyway
  if (ev === "start") return "building";
  const busy = !!(sc.job || sc.building || sc.pendingBuild);
  if (!sc.layout || busy) return "building";
  return primsReady(sc.root) ? "built" : "building";
}

/** the rest of the view behind the clouds: an auto-entered diorama painting its OSM map, and the
 *  globe's imagery / terrain tiles (tiles: at most CFG.tilesMs past the airport build) */
function extrasReady(now) {
  const dio = window.__diorama;
  if (dio?.on && dio.cur?.status === "loading") return false;
  const g = S.R.viewer.scene.globe;
  return !!g.tilesLoaded || now - S.builtAt > CFG.tilesMs;
}

function cached(icao) {
  const m = apMgr();
  return !!(m?.layoutStore?.get?.(icao) || m?.synthetic?.get?.(icao));
}

// ------------------------------------------------------------------ triggers
function onFlyTo(ap) {
  if (!ap?.icao) return;
  if (S.phase !== "idle") { // retarget a running gate (closing / closed: keep it closed)
    if (S.phase !== "opening" && S.icao !== ap.icao && builtState(ap.icao) !== "built" && !cached(ap.icao)) { S.icao = ap.icao; S.closedAt = S.closedAt && performance.now(); }
    return;
  }
  if (S.seen.has(ap.icao) || cached(ap.icao) || builtState(ap.icao) === "built") return;
  if ((ap.size || 0) < 2) return; // small fields build near-instantly: the zoom trigger catches slow ones
  gate(ap.icao);
}

function tick() {
  const m = apMgr();
  if (!m || !S.rend) return;
  const now = performance.now();
  if (S.phase === "idle") { watchZoom(m, now); return; }
  if (S.phase === "closed" || S.phase === "closing") {
    const st = builtState(S.icao);
    if (st === "built") {
      if (!S.builtAt) S.builtAt = now;
      if (extrasReady(now)) { if (!S.doneAt) S.doneAt = now; } else S.doneAt = 0;
    } else S.doneAt = S.builtAt = 0;
    if (S.phase === "closed") {
      if (S.doneAt && now - S.doneAt >= CFG.settleMs) startOpen();
      else if (now - S.closedAt > CFG.safetyMs) startOpen();
    }
  }
}

function watchZoom(m, now) {
  const f = m.focusPoint;
  if (!f || f.camH > CFG.maxCamH || m.transit) { S.watch.clear(); return; }
  let best = null, bd = Infinity;
  for (const [icao, sc] of m.scenes) {
    const ap = sc.ap;
    if (!ap || S.seen.has(icao)) continue;
    const d = dist(f.lat, f.lon, ap.lat, ap.lon);
    if (d < CFG.nearM && d < bd) { bd = d; best = icao; }
  }
  for (const k of S.watch.keys()) if (k !== best) S.watch.delete(k);
  if (!best) return;
  const st = builtState(best);
  if (st === "built") { S.seen.add(best); S.watch.delete(best); return; }
  if (!S.watch.has(best)) {
    // a revisit rebuilt from a layout cached well before this scene appeared (or a small field's
    // instant procedural layout) is skipped; a layout that only just arrived is a fresh build
    const t = S.layoutAt.get(best);
    const old = m.layoutStore?.get?.(best) && (t == null || now - t > 1500);
    if (old || (m.synthetic?.get?.(best) && (m.scenes.get(best)?.ap?.size || 0) < 2)) { S.seen.add(best); return; }
    S.watch.set(best, now);
    return;
  }
  if (now - S.watch.get(best) >= CFG.minBuildMs) { S.watch.delete(best); gate(best); }
}

// ------------------------------------------------------------------ state machine
function gate(icao) {
  if (!S.rend) return;
  S.icao = icao;
  S.phase = "closing";
  S.t0 = S.tPhase = performance.now();
  S.closedAt = 0; S.doneAt = 0; S.builtAt = 0;
  S.closeP = 0; S.openP = 0;
  S.seed = Math.random();
  S.stats.gates++;
  computeLight(icao);
  S.canvas.style.display = "block";
  document.body.classList.add("cloudgate-on");
  whoosh(true);
  if (!S.raf) S.raf = requestAnimationFrame(frame);
}

function startOpen() {
  if (S.phase === "idle" || S.phase === "opening") return;
  if (S.phase === "closing") S.closeP = Math.max(S.closeP, 0.999);
  S.phase = "opening";
  S.tPhase = performance.now();
  if (S.icao) S.seen.add(S.icao);
  S.stats.lastMs = Math.round(S.tPhase - S.t0);
  whoosh(false);
}

function finish() {
  if (S.icao) S.seen.add(S.icao);
  S.phase = "idle";
  S.closeP = 0; S.openP = 0;
  setAircraftHidden(false);
  if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
  if (S.canvas) S.canvas.style.display = "none";
  document.body.classList.remove("cloudgate-on");
}

function frame() {
  S.raf = 0;
  if (S.phase === "idle") return;
  const now = performance.now();
  const rm = reduced();
  const dur = rm ? CFG.reducedMs : null;
  let fade = 1;
  if (S.phase === "closing") {
    S.closeP = Math.min(1, (now - S.tPhase) / (dur || CFG.closeMs));
    if (rm) fade = S.closeP;
    if (S.closeP >= CFG.hideAt || rm) setAircraftHidden(true);
    // fully closed: hold a beat (>= 300 ms) even when the airport finished building under the closing bank
    if (S.closeP >= 1) { S.phase = "closed"; S.closedAt = now; if (S.doneAt) S.doneAt = Math.max(S.doneAt, now - CFG.settleMs + 300); }
  } else if (S.phase === "closed") {
    setAircraftHidden(true);
  } else if (S.phase === "opening") {
    S.openP = Math.min(1, (now - S.tPhase) / (dur || CFG.openMs));
    if (rm) fade = 1 - S.openP;
    if (S.openP >= CFG.showAt) setAircraftHidden(false);
    if (S.openP >= 1) { finish(); return; }
  }
  const light = screenLight();
  try {
    S.rend.draw({
      time: (now - S.t0) / 1000, close: rm ? 1 : S.closeP, open: rm ? 0 : S.openP,
      night: S.night, fade, seed: S.seed, light,
    });
  } catch (e) { console.warn("[cloudgate]", e); finish(); return; }
  S.raf = requestAnimationFrame(frame);
}

// ------------------------------------------------------------------ aircraft visibility
function setAircraftHidden(on) {
  if (S.hiddenByUs === on) return;
  const layer = S.R?.ctx?.layer;
  if (!layer?.setHidden) return;
  layer.setHidden(on);
  S.hiddenByUs = on;
}

// ------------------------------------------------------------------ lighting
const LIGHT = [0, 1, 0];
function computeLight(icao) {
  const R = S.R;
  const ap = R.ctx.airports?.get?.(icao);
  const t = R.ctx.env?.time || Date.now();
  const lat = ap?.lat ?? R.ctx.apMgr?.focusPoint?.lat ?? 0, lon = ap?.lon ?? R.ctx.apMgr?.focusPoint?.lon ?? 0;
  let elev = 0;
  try { elev = sunElevation(t, lat, lon); } catch { elev = 0; }
  S.night = smoothstep(3, -8, elev);
  S.sunEcef = null;
  try {
    const jd = JulianDate.fromDate(new Date(t));
    const p = Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd, new Cartesian3());
    const m = Transforms.computeIcrfToFixedMatrix(jd, new Matrix3()) || Transforms.computeTemeToPseudoFixedMatrix(jd, new Matrix3());
    S.sunEcef = Cartesian3.normalize(Matrix3.multiplyByVector(m, p, p), p);
  } catch { /* fall back to light from above */ }
}

/** sun (by day) or moon-from-above (at night) direction in screen space: [x, y(up), backlit] */
function screenLight() {
  const cam = S.R.viewer.scene.camera, s = S.sunEcef;
  if (!s || S.night > 0.6) { LIGHT[0] = 0.25; LIGHT[1] = 1; LIGHT[2] = 0.35; return LIGHT; }
  const C = Cartesian3;
  const x = C.dot(s, cam.rightWC), y = C.dot(s, cam.upWC), z = C.dot(s, cam.directionWC);
  const l = Math.hypot(x, y) || 1;
  // blend toward "from above" when the projected direction is degenerate (sun straight ahead/behind)
  const k = Math.min(1, l * 1.5);
  LIGHT[0] = (x / l) * k; LIGHT[1] = (y / l) * k + (1 - k);
  LIGHT[2] = Math.max(0, z);
  return LIGHT;
}

// ------------------------------------------------------------------ sound (only if audio is on)
function whoosh(closing) {
  try {
    const A = window.__audio, st = A?.state;
    if (!st || st.muted || st.hidden || st.idle || st.ctx !== "running") return;
    const eng = A._S?.eng, ctx = eng?.ctx;
    if (!ctx || !eng.pink) return;
    const t = ctx.currentTime + 0.01, dur = closing ? 1.25 : 1.4;
    const src = ctx.createBufferSource();
    src.buffer = eng.pink;
    src.playbackRate.value = closing ? 0.8 : 1;
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass"; bp.Q.value = 0.9;
    bp.frequency.setValueAtTime(closing ? 260 : 900, t);
    bp.frequency.exponentialRampToValueAtTime(closing ? 1100 : 320, t + dur * 0.7);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(closing ? 0.32 : 0.22, t + dur * 0.45);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(eng.ambBus || eng.master);
    src.start(t, Math.random() * 2);
    src.stop(t + dur + 0.05);
    src.onended = () => { src.disconnect(); bp.disconnect(); g.disconnect(); };
  } catch { /* sound is optional */ }
}
