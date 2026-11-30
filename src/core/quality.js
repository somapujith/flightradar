// Shared graphics-quality contract for every visual feature (terrain, 3D cities, volumetric
// clouds, post-processing, aircraft / airport effects...).
//
//   import { quality } from "../core/quality.js";
//   quality.tier            // 3 ultra | 2 high | 1 medium | 0 low   (effective tier right now)
//   quality.level           // "ultra" | "high" | "medium" | "low"
//   quality.pref            // user preference: "auto" | "ultra" | "high" | "medium" | "low"
//   quality.at("high")      // true when the effective tier is >= high
//   quality.on(fn)          // fn(tier, level) on every change; returns an unsubscribe function
//   quality.set("auto"|...) // change the preference (persisted)
//   quality.fps             // smoothed frames per second (0 until measured)
//   quality.device          // "phone" | "tablet" | "desktop"
//   quality.res             // phones / tablets: render pixel ratio (canvas px per CSS px); null on desktop
//   quality.onRes(fn)       // fn(res) whenever quality.res changes; returns an unsubscribe function
//
// "auto" starts from a GPU-based guess and adapts to the measured frame rate: it steps down when
// the scene runs below ~28 fps for 5 s and back up after 20 s above ~52 fps (never above the
// starting guess + 1). Features must react to tier changes cheaply (toggle / swap resolution),
// never rebuild heavy geometry on every change. Debug handle: window.__quality.
//
// Phones / tablets (coarse pointer, or a mobile GPU / UA on a touch screen) start at low / medium,
// never auto-upgrade past medium (phones) / high (tablets), and render at a capped pixel ratio:
// sharper than CSS pixels (Cesium's default) but at most 1.5-2 device px per CSS px within a
// per-tier megapixel budget. With "auto" the pixel ratio adapts first (0.25 steps after ~2 s
// below 28 fps, back up after ~6 s above 52 fps); the tier only drops once it is at its floor.
// src/core/viewer.js applies quality.res to viewer.resolutionScale. Desktop is unchanged.
//
// The frame-rate governor (src/core/frameGovernor.js) caps rendering at ~30 fps while nothing needs
// smoothness and reports that cap through quality._setFrameCap(fps): a deliberate cap is never
// taken for a slow GPU (see "frame-rate cap" below).

const LEVELS = ["low", "medium", "high", "ultra"];
const KEY = "gfxQuality";
const listeners = new Set();
const resListeners = new Set();

const mm = q => { try { return matchMedia(q).matches; } catch { return false; } };

function readRenderer() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return null;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).toLowerCase();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return r;
  } catch { return ""; }
}

/** "phone" | "tablet" | "desktop" from the primary pointer, touch support, GPU string and UA */
function deviceClass(r) {
  if (typeof navigator === "undefined") return "desktop";
  const ua = navigator.userAgent || "", touchPts = navigator.maxTouchPoints || 0;
  const coarse = mm("(pointer: coarse)");
  // "Apple GPU" is also what Safari reports on a Mac: only a mobile hint together with touch
  const mobileGpu = /mali|adreno|powervr|xclipse|immortalis|videocore/.test(r) || (/apple gpu/.test(r) && touchPts > 1);
  const mobileUa = /android|iphone|ipad|ipod|mobile/i.test(ua) || (/macintosh/i.test(ua) && touchPts > 1);
  if (!coarse && !((mobileGpu || mobileUa) && touchPts > 0)) return "desktop";
  const s = typeof screen !== "undefined" ? Math.min(screen.width || 0, screen.height || 0) : 0;
  return s && s < 600 ? "phone" : "tablet";
}

function guessTier(r, device) {
  if (r == null) return 0;
  if (!r) return 1;
  if (/swiftshader|llvmpipe|software|basic render/.test(r)) return 0;
  if (device !== "desktop") {
    // recent flagship mobile GPUs start at medium; everything else at low (auto may lift it a step)
    const strong = /apple gpu|apple m\d|adreno[^\d]*(7[3-9]\d|8\d\d)|immortalis|mali-g7[1-9]\d|mali-g[89]\d\d|xclipse/.test(r);
    return strong ? 1 : 0;
  }
  if (/rtx|radeon rx [5-9]|radeon pro|apple m[2-9]|apple m1 (pro|max|ultra)|arc a[57]/.test(r)) return 3;
  if (/gtx|radeon|apple m1|apple gpu|arc/.test(r)) return 2;
  if (/intel|mali|adreno|powervr/.test(r)) return 1;
  return 2;
}

const read = () => { try { const v = localStorage.getItem(KEY); return v === "auto" || LEVELS.includes(v) ? v : "auto"; } catch { return "auto"; } };

const hasDom = typeof document !== "undefined";
const renderer = hasDom ? readRenderer() : "";
const device = hasDom ? deviceClass(renderer || "") : "desktop";
const base = hasDom ? guessTier(renderer, device) : 2;
const maxAuto = device === "phone" ? 1 : device === "tablet" ? 2 : 3;
const state = { pref: typeof localStorage !== "undefined" ? read() : "auto", tier: base, fps: 0, res: null };
if (state.pref !== "auto") state.tier = LEVELS.indexOf(state.pref);

// ---- render pixel ratio (phones / tablets only; desktop keeps Cesium's CSS-pixel default)
const RES_CAP = [1.0, 1.5, 1.75, 2.0];   // canvas px per CSS px, per tier
const RES_MP = [0.9, 1.6, 2.4, 3.2];     // canvas megapixel budget, per tier
const RES_MIN = 0.75, RES_STEP = 0.25;
/** highest pixel ratio the tier allows on this screen (null on desktop) */
function resCap(tier) {
  if (device === "desktop" || typeof window === "undefined") return null;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const budget = Math.sqrt((RES_MP[tier] * 1e6) / Math.max(1, innerWidth * innerHeight));
  return Math.max(RES_MIN, Math.min(dpr, RES_CAP[tier], budget));
}
function setRes(v) {
  const cap = resCap(state.tier);
  if (v == null || cap == null) return;
  v = Math.round(Math.max(RES_MIN, Math.min(cap, v)) * 100) / 100;
  if (v === state.res) return;
  state.res = v;
  for (const fn of resListeners) { try { fn(v); } catch (e) { console.warn("[quality] res listener", e); } }
}
if (device !== "desktop") state.res = Math.round(resCap(state.tier) * 100) / 100;
const step = (v, d) => Math.round((v + d) * 4) / 4;

function emit() { for (const fn of listeners) { try { fn(state.tier, LEVELS[state.tier]); } catch (e) { console.warn("[quality] listener", e); } } }
function setTier(t) {
  t = Math.max(0, Math.min(3, t));
  if (t === state.tier) return;
  state.tier = t;
  emit();
  // auto keeps its adapted ratio (clamped to the new ceiling); a manual tier gets its full ratio
  if (state.res != null) setRes(state.pref === "auto" ? state.res : resCap(t));
}

export const quality = {
  get tier() { return state.tier; },
  get level() { return LEVELS[state.tier]; },
  get pref() { return state.pref; },
  get fps() { return state.fps; },
  get device() { return device; },
  get res() { return state.res; },
  at(level) { return state.tier >= LEVELS.indexOf(level); },
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  onRes(fn) { resListeners.add(fn); return () => resListeners.delete(fn); },
  set(pref) {
    if (pref !== "auto" && !LEVELS.includes(pref)) return;
    state.pref = pref;
    try { localStorage.setItem(KEY, pref); } catch { /* storage blocked */ }
    setTier(pref === "auto" ? base : LEVELS.indexOf(pref));
    if (state.res != null) setRes(resCap(state.tier));
  },
};

// ---- frame-rate cap (src/core/frameGovernor.js): while the governor deliberately renders at an
// idle rate (30 / 20 fps), the measured rate says nothing about the GPU. Then "slow" means clearly
// below the cap (< 80 %), there is no "fast" evidence (no upgrades), and the first 1.5 s after a
// cap change are ignored while the smoothed rate catches up.
let frameCap = Infinity, capAt = 0;
quality._setFrameCap = fps => {
  const v = fps > 0 ? fps : Infinity;
  if (v === frameCap) return;
  frameCap = v;
  capAt = typeof performance !== "undefined" ? performance.now() : 0;
};

// ---- adaptive "auto": measure fps from the Cesium render loop once the app is up
let low = 0, high = 0, highRes = 0, last = 0, ema = 0, attached = false;
function attach() {
  const v = window.__radar?.viewer;
  if (!v) return false;
  attached = true;
  v.scene.postRender.addEventListener(() => {
    const now = performance.now();
    if (last) {
      const dt = Math.min(1000, now - last);
      ema = ema ? ema * 0.95 + (1000 / dt) * 0.05 : 1000 / dt;
      state.fps = ema;
      if (state.pref === "auto" && !document.hidden && now - capAt > 1500) {
        const capped = frameCap < 55, lowAt = capped ? Math.min(28, frameCap * 0.8) : 28;
        if (ema < lowAt) { low += dt; high = 0; highRes = 0; }
        else if (ema > 52 && !capped) { high += dt; highRes += dt; low = 0; }
        else if (capped) low = Math.max(0, low - dt); // keep upgrade progress for the next full-rate stretch
        else { low = Math.max(0, low - dt); high = Math.max(0, high - dt); highRes = Math.max(0, highRes - dt); }
        const res = state.res;
        if (res != null && low > 2000 && res > RES_MIN) { low = 0; setRes(step(res, -RES_STEP)); } // fewer pixels first
        else if (low > 5000) { low = 0; setTier(state.tier - 1); }
        if (res != null && highRes > 6000 && res < resCap(state.tier) - 0.01) { highRes = 0; setRes(step(res, RES_STEP)); }
        if (high > 20000 && state.tier < Math.min(maxAuto, base + 1)) { high = 0; setTier(state.tier + 1); }
      }
    }
    last = now;
  });
  return true;
}
if (typeof window !== "undefined") {
  window.__quality = quality;
  const t = setInterval(() => { if (attached || attach()) clearInterval(t); }, 500);
  // rotation / window resizes move the megapixel budget; a devicePixelRatio change (zoom, another
  // screen) moves the ratio ceiling without necessarily resizing the window
  if (device !== "desktop") {
    const refit = () => setRes(state.pref === "auto" ? state.res : resCap(state.tier));
    addEventListener("resize", refit);
    let mq = null;
    const onDpr = () => { refit(); armDpr(); };
    const armDpr = () => {
      try {
        mq?.removeEventListener("change", onDpr);
        mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
        mq.addEventListener("change", onDpr);
      } catch { /* no media-query listeners: resize still refits */ }
    };
    armDpr();
  }
}
