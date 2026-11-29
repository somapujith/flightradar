// Add-on loader: every feature folder with a boot.js (src/<feature>/boot.js) is bundled as its own
// lazy chunk and started once the app has rendered its first frame and the main thread is idle, so
// the core globe boots without parsing / running add-on code. Add-ons self-install by waiting for
// window.__radar (see main.js), so load order does not matter (the dock orders its buttons by CSS).
const mods = import.meta.glob("./*/boot.js");
if (import.meta.env.DEV) console.debug("[addons]", Object.keys(mods));

let started = false;
function start() {
  if (started) return;
  started = true;
  for (const [k, load] of Object.entries(mods)) load().catch(e => console.error(`[addons] ${k} failed to load`, e));
}
const idle = fn => (typeof requestIdleCallback === "function" ? requestIdleCallback(fn, { timeout: 1500 }) : setTimeout(fn, 200));

// first rendered frame -> idle -> start; hard fallback so add-ons never wait forever
setTimeout(start, 15000);
(function waitFirstFrame() {
  const scene = window.__radar?.viewer?.scene;
  if (!scene?.postRender) { if (!started) setTimeout(waitFirstFrame, 50); return; }
  const off = scene.postRender.addEventListener(() => { off(); idle(start); });
})();
