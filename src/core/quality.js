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
//
// "auto" starts from a GPU-based guess and adapts to the measured frame rate: it steps down when
// the scene runs below ~28 fps for 5 s and back up after 20 s above ~52 fps (never above the
// starting guess + 1). Features must react to tier changes cheaply (toggle / swap resolution),
// never rebuild heavy geometry on every change. Debug handle: window.__quality.

const LEVELS = ["low", "medium", "high", "ultra"];
const KEY = "gfxQuality";
const listeners = new Set();

function guessTier() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return 0;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).toLowerCase();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    if (/swiftshader|llvmpipe|software|basic render/.test(r)) return 0;
    if (/rtx|radeon rx [5-9]|radeon pro|apple m[2-9]|apple m1 (pro|max|ultra)|arc a[57]/.test(r)) return 3;
    if (/gtx|radeon|apple m1|apple gpu|arc/.test(r)) return 2;
    if (/intel|mali|adreno|powervr/.test(r)) return 1;
    return 2;
  } catch { return 1; }
}

const read = () => { try { const v = localStorage.getItem(KEY); return v === "auto" || LEVELS.includes(v) ? v : "auto"; } catch { return "auto"; } };

const base = typeof document !== "undefined" ? guessTier() : 2;
const state = { pref: typeof localStorage !== "undefined" ? read() : "auto", tier: base, fps: 0 };
if (state.pref !== "auto") state.tier = LEVELS.indexOf(state.pref);

function emit() { for (const fn of listeners) { try { fn(state.tier, LEVELS[state.tier]); } catch (e) { console.warn("[quality] listener", e); } } }
function setTier(t) { t = Math.max(0, Math.min(3, t)); if (t === state.tier) return; state.tier = t; emit(); }

export const quality = {
  get tier() { return state.tier; },
  get level() { return LEVELS[state.tier]; },
  get pref() { return state.pref; },
  get fps() { return state.fps; },
  at(level) { return state.tier >= LEVELS.indexOf(level); },
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  set(pref) {
    if (pref !== "auto" && !LEVELS.includes(pref)) return;
    state.pref = pref;
    try { localStorage.setItem(KEY, pref); } catch { /* storage blocked */ }
    setTier(pref === "auto" ? base : LEVELS.indexOf(pref));
  },
};

// ---- adaptive "auto": measure fps from the Cesium render loop once the app is up
let low = 0, high = 0, last = 0, ema = 0, attached = false;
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
      if (state.pref === "auto" && !document.hidden) {
        if (ema < 28) { low += dt; high = 0; } else if (ema > 52) { high += dt; low = 0; } else { low = Math.max(0, low - dt); high = Math.max(0, high - dt); }
        if (low > 5000) { low = 0; setTier(state.tier - 1); }
        if (high > 20000 && state.tier < Math.min(3, base + 1)) { high = 0; setTier(state.tier + 1); }
      }
    }
    last = now;
  });
  return true;
}
if (typeof window !== "undefined") {
  window.__quality = quality;
  const t = setInterval(() => { if (attached || attach()) clearInterval(t); }, 500);
}
