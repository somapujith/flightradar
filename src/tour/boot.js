// Cinematic add-on: auto-director tour (K), runway spotter mode (J) and screenshots (P).
// Self-installs once the app has published window.__radar with its camera controller.
import "./tour.css";
import { makeContext, shortName } from "./context.js";
import { TourUI } from "./ui.js";
import { Director } from "./director.js";
import { Spotter } from "./spotter.js";
import { saveScreenshot } from "./screenshot.js";

let installed = false;
const poll = setInterval(() => {
  const R = window.__radar;
  if (!installed && R?.ctx?.camCtl && R.ctx.layer && R.viewer) {
    installed = true;
    clearInterval(poll);
    try { install(R); } catch (e) { console.error("[tour] install failed", e); }
  }
}, 300);

function install(R) {
  const D = makeContext(R);
  const ui = new TourUI({ action: a => act(a) });
  const director = new Director(D, ui);
  const spotter = new Spotter(D, ui);
  D.director = director; D.spotter = spotter;
  ui.mountButtons();

  const anyActive = () => director.active || spotter.active;
  const stopAll = keepCamera => { director.stop(keepCamera); spotter.stop(keepCamera); };

  function toggleTour(opts) {
    if (director.active) { director.stop(); return; }
    spotter.stop(true);
    director.start(opts || {});
  }
  function toggleSpotter() {
    if (spotter.active) { spotter.stop(); return; }
    director.stop(true);
    if (!spotter.start()) ui.setSpot(false);
  }
  async function screenshot() {
    ui.flash();
    let line = "";
    try {
      const c = director.active && director.moment?.c;
      const e = c?.id && D.layer.entries.get(c.id);
      const parts = [];
      if (e) { const d = D.describe(e); parts.push(d.cs, d.type); }
      const ap = c?.ap || (spotter.active ? spotter.ap : R.state.focusAirport);
      if (ap) parts.push(`${ap.iata || ap.icao} ${shortName(ap)}`);
      parts.push(new Date(D.envTime()).toISOString().slice(0, 16).replace("T", " ") + "Z");
      line = parts.filter(Boolean).join("  ·  ");
      await saveScreenshot(R.viewer, { line, letterbox: anyActive() && ui.letterbox });
      D.api?.toast?.("Screenshot saved", 1800);
    } catch (err) {
      console.error("[tour] screenshot", err);
      D.api?.toast?.("Screenshot failed", 2500);
    }
  }
  function act(a) {
    if (a === "tour") toggleTour();
    else if (a === "spot") toggleSpotter();
    else if (a === "shot") screenshot();
    else if (a === "next") { if (director.active) director.skip(); else if (spotter.active) spotter.nextSpot(1); }
    else if (a === "lb") { if (director.active) director.toggleLetterbox(); else if (spotter.active) spotter.toggleLetterbox(); }
    else if (a === "stop") stopAll();
    else if (a === "snext") spotter.nextSpot(1);
    else if (a === "sprev") spotter.nextSpot(-1);
    else if (a === "srwy") spotter.nextRunway();
  }

  // ---------------------------------------------------------------- input: user takes over
  const ownUi = t => t && t.closest && t.closest("#tour-root button, #addon-dock, #tour-dock");
  document.addEventListener("pointerdown", e => { if (anyActive() && !ownUi(e.target)) stopAll(); }, true);
  R.viewer.scene.canvas.addEventListener("wheel", () => { if (anyActive()) stopAll(); }, { passive: true, capture: true });
  R.viewer.scene.canvas.addEventListener("touchstart", () => { if (anyActive()) stopAll(); }, { passive: true, capture: true });
  // another camera mode (follow / chase / cockpit / tower / orbit) takes over the camera
  D.camCtl.on(mode => { if (mode !== "free" && anyActive()) stopAll(true); });

  // Keys: K tour · J spotter · P screenshot · Esc stop; while active: X letterbox, ←/→ skip, R runway.
  // (Letterbox is X, not B: B belongs to the traffic explorer, whose document-level listener runs
  // before this window-level one, so B would always toggle both.)
  const typing = t => t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || ""));
  window.addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || typing(document.activeElement)) return;
    const k = (e.key || "").toLowerCase();
    if (e.repeat && k !== "arrowright" && k !== "arrowleft") return;
    if (k === "k") toggleTour();
    else if (k === "j") toggleSpotter();
    else if (k === "p") screenshot();
    else if (k === "escape") { if (anyActive()) stopAll(); }
    else if (!anyActive()) return;
    else if (k === "x") act("lb");
    else if (k === "arrowright") { e.preventDefault(); if (director.active) director.skip(); else spotter.nextSpot(1); }
    else if (k === "arrowleft") { e.preventDefault(); if (spotter.active) spotter.nextSpot(-1); }
    else if (k === "r" && spotter.active) spotter.nextRunway();
  });

  // tiny debug / automation surface
  R.tour = {
    start: opts => { if (!director.active) toggleTour(opts); },
    stop: () => stopAll(),
    spotter: () => { if (!spotter.active) toggleSpotter(); },
    skip: () => director.skip(),
    screenshot,
    capture: opts => saveScreenshot(R.viewer, { download: false, ...opts }),
    get state() {
      const c = director.moment?.c;
      return director.active
        ? { mode: "tour", phase: director.phase, shot: director.shot?.kind, label: director.shot?.label, kind: c?.kind, id: c?.id, ap: c?.ap?.icao, count: director.count }
        : spotter.active ? { mode: "spotter", ap: spotter.ap?.icao, rwy: spotter.end?.ident, target: spotter.targetId, flying: spotter.flying, queue: (spotter.queue || []).length } : { mode: null };
    },
    director, spot: spotter,
  };
}
