// AeroScope ATC add-on: makes the focused airport "talk" — ATIS from the live METAR + active runways,
// a Tower / Ground / Approach transcript generated from real movements (exact sim timelines, inferred
// live events), optional speech, and a live info card. Shortcut: A. Debug handle: window.__atc
import "./atc.css";
import { AtcEngine } from "./engine.js";
import { Speaker } from "./speech.js";
import { AtcUI } from "./ui.js";

const TICK_MS = 500; // event detection at 2 Hz (no per-frame work)

function install(R) {
  const engine = new AtcEngine(R);
  const speaker = new Speaker();
  const api = {
    select: (id, follow) => (R.api?.select ? R.api.select(id, follow) : null),
    toast: (m, ms) => R.api?.toast?.(m, ms),
  };
  const ui = new AtcUI(engine, speaker, api);
  let timer = 0;
  const tick = () => {
    try { engine.tick(Date.now()); } catch (e) { console.error("[atc] tick", e); }
  };
  const run = () => { clearInterval(timer); timer = setInterval(tick, document.hidden ? 2000 : TICK_MS); };
  run();
  document.addEventListener("visibilitychange", run);
  R.api?.on?.("focus", () => tick());
  R.api?.on?.("mode", () => { engine.setAirport(null); tick(); });
  document.addEventListener("keydown", e => {
    const t = e.target;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|SELECT|TEXTAREA)$/.test(t?.tagName) || t?.isContentEditable) return;
    if (e.key === "a" || e.key === "A") ui.toggle();
  });
  // the HUD may rebuild the dock later: re-attach the toggle if it got detached
  let n = 0;
  const re = setInterval(() => {
    const dock = document.getElementById("addon-dock");
    if (dock && ui.dockBtn && !dock.contains(ui.dockBtn)) { ui.dockBtn.classList.remove("atc-dockfix"); dock.appendChild(ui.dockBtn); }
    if (++n > 10) clearInterval(re);
  }, 1500);
  window.__atc = {
    engine, ui, speaker,
    get atis() { return engine.atis; },
    get lines() { return engine.lines.map(l => `${new Date(l.ts).toISOString().slice(11, 19)} [${l.unit}] ${l.who === "atc" ? l.station : l.cs}: ${l.t}`); },
    info: () => engine.info(),
    open: (tab) => { ui.hidden = false; ui.applyVisible(); ui.setOpen(true); if (tab) ui.setTab(tab); },
    close: () => ui.setOpen(false),
  };
}

const poll = setInterval(() => {
  const R = window.__radar;
  if (R?.ctx?.apMgr && R.ctx.sim && R.ctx.layer) { clearInterval(poll); install(R); }
}, 300);
