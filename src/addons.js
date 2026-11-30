// Add-on loader: every feature folder with a boot.js (src/<feature>/boot.js) is bundled as its own
// lazy chunk. Add-ons self-install by waiting for window.__radar (see main.js), so load order does
// not matter for correctness (the dock orders its buttons by CSS) - it only decides what competes
// with the startup for bandwidth and main-thread time:
//   1. nothing loads before the globe is ready: the startup screen stays up until the globe's first
//      tiles are in (main.js), and add-ons that add imagery / terrain (night lights, weather,
//      terrain) would keep the globe busy and the screen up for longer
//   2. then in priority waves (each wave after the previous one has loaded and the main thread is
//      idle): what changes the look of the current view, then everything with UI (dock, panels,
//      shortcuts, automatic airport modes), then near-ground effects
//   3. a near-ground add-on loads as soon as its cheap "needed now?" predicate (public state only:
//      camera height, focused airport, selection) says the view needs it, and otherwise anyway once
//      the rest is in and the page has been idle for a while - nothing is skipped
// Unknown (new) add-ons default to the UI wave. Debug: window.__addons.
// Also registers the service worker (public/sw.js) once the visible add-ons are in.
const mods = import.meta.glob("./*/boot.js");
const nameOf = k => k.split("/")[1];

const radar = () => window.__radar;
const camHeight = () => radar()?.viewer?.scene?.camera?.positionCartographic?.height ?? Infinity;
const focused = () => !!radar()?.state?.focusAirport;

// wave 0: visible at the initial orbit view (and cloudgate must wrap the camera's flyToAirport
// before the first click). wave 1: UI. wave 2: only matters near the ground.
const PLAN = {
  post: { wave: 0 }, terrain: { wave: 0 }, weather: { wave: 0 }, nightlights: { wave: 0 }, cloudgate: { wave: 0 },
  nearme: { wave: 1 }, audio: { wave: 1 }, traffic: { wave: 1 }, atc: { wave: 1 }, tour: { wave: 1 },
  collection: { wave: 1 }, radarscope: { wave: 1 }, diorama: { wave: 1 }, illustrate: { wave: 1 },
  groundfx: { wave: 1 }, citylife: { wave: 1 },
  // a deep link (?flight= / ?airport=) is applied as soon as the startup screen is gone
  share: { wave: /[?&](flight|airport|cam)=/.test(location.search) ? 0 : 1 },
  // near-ground effects (no UI): buildings below ~10 km, airfield edge detail below 8 km near an
  // airport, aircraft effects below ~360 km or on the selected aircraft. Generous margins: the
  // camera's flight down from orbit gives the chunk time to arrive.
  cities: { wave: 2, needed: () => camHeight() < 150e3 || focused() },
  terrainfx: { wave: 2, needed: () => camHeight() < 150e3 || focused() || !!window.__diorama?.on },
  aircraftfx: { wave: 2, needed: () => camHeight() < 1.2e6 || !!radar()?.state?.selected },
};
const DEFAULT_WAVE = 1;
const LATE_IDLE_MS = 20000; // wave 2 loads anyway this long after the UI wave

const A = (window.__addons = { t0: performance.now(), order: [], loaded: {}, failed: {}, done: null, all: null, started: null });
const entries = Object.entries(mods).map(([k, load]) => ({ k, name: nameOf(k), load, ...(PLAN[nameOf(k)] || { wave: DEFAULT_WAVE }) }));
if (import.meta.env.DEV) console.debug("[addons]", entries.map(e => `${e.name}:${e.wave}`).join(" "));

const idle = (fn, timeout = 1500) => (typeof requestIdleCallback === "function" ? requestIdleCallback(fn, { timeout }) : setTimeout(fn, 200));
const pending = new Set(entries);
function load(e) {
  if (!pending.has(e)) return Promise.resolve();
  pending.delete(e);
  A.order.push(e.name);
  return e.load().then(
    () => { A.loaded[e.name] = Math.round(performance.now()); },
    err => { A.failed[e.name] = String(err?.message || err); console.error(`[addons] ${e.k} failed to load`, err); },
  );
}
const wave = n => Promise.all(entries.filter(e => e.wave === n).map(load));
const allDone = () => { if (!pending.size && A.all == null) A.all = Math.round(performance.now()); };

let started = false;
async function start() {
  if (started) return;
  started = true;
  A.started = Math.round(performance.now());
  await wave(0);
  await new Promise(r => idle(r));
  await wave(1);
  A.done = Math.round(performance.now());
  idle(registerServiceWorker, 4000);
  // wave 2: on demand, or once the page has been idle for a while
  const late = entries.filter(e => e.wave >= 2);
  const check = () => {
    for (const e of late) if (pending.has(e)) { try { if (e.needed?.()) load(e).then(allDone); } catch { /* predicate must never break loading */ } }
    if (late.some(e => pending.has(e))) setTimeout(check, 500);
  };
  check();
  setTimeout(() => idle(() => Promise.all(late.map(load)).then(allDone), 5000), LATE_IDLE_MS);
  allDone();
}

// Start once the globe is ready: first frame after boot positioned the camera with all visible
// tiles loaded, or the startup screen is gone, or 10 s after the first frame. Hard fallback so
// add-ons never wait forever.
setTimeout(start, 20000);
(function waitGlobe() {
  const R = radar(), scene = R?.viewer?.scene;
  if (!scene?.postRender) { if (!started) setTimeout(waitGlobe, 50); return; }
  let first = 0;
  const off = scene.postRender.addEventListener(() => {
    const now = performance.now();
    first ||= now;
    const booted = !!R.ctx?.camCtl; // boot() created the camera controller and set the initial view
    if ((booted && scene.globe.tilesLoaded && now - first > 100) || (booted && !document.getElementById("loading")) || now - first > 10000) {
      off();
      idle(start, 1000);
    }
  });
})();

// ------------------------------------------------------------------ service worker
// Production only. Caches the build for repeat visits (see public/sw.js). localStorage.sw = "off"
// unregisters it (debugging / kill switch).
function registerServiceWorker() {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator) || !window.isSecureContext) return;
  let off = false;
  try { off = localStorage.getItem("sw") === "off"; } catch { /* storage unavailable */ }
  const sw = navigator.serviceWorker;
  if (off) { sw.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => {}); return; }
  const report = () => {
    // what this page loaded before the worker controlled it (copied from the HTTP cache, no network)
    const urls = performance.getEntriesByType("resource").map(e => e.name).filter(u => u.startsWith(location.origin));
    sw.controller?.postMessage({ type: "seen", urls });
  };
  sw.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL })
    .then(() => { if (sw.controller) report(); else sw.addEventListener("controllerchange", report, { once: true }); })
    .catch(e => console.warn("[sw] registration failed:", e?.message || e));
}
