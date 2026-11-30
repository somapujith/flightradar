// Cinematic add-on: drone cam on the selected aircraft / auto-director tour (K), runway spotter
// mode (J) and screenshots (P).
// Self-installs once the app has published window.__radar with its camera controller.
import "./tour.css";
import * as Cesium from "cesium";
import { makeContext, shortName } from "./context.js";
import { TourUI } from "./ui.js";
import { Director } from "./director.js";
import { Spotter } from "./spotter.js";
import { Drone } from "./drone.js";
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
  const drone = new Drone(D, ui);
  D.director = director; D.spotter = spotter; D.drone = drone;
  ui.mountButtons();

  // tour / spotter end on any user input; the drone cam has its own mouse controls
  const anyActive = () => director.active || spotter.active;
  const stopAll = keepCamera => { director.stop(keepCamera); spotter.stop(keepCamera); drone.stop(keepCamera); };

  function toggleTour(opts) {
    if (director.active) { director.stop(); return; }
    spotter.stop(true); drone.stop(true);
    director.start(opts || {});
  }
  function toggleSpotter() {
    if (spotter.active) { spotter.stop(); return; }
    director.stop(true); drone.stop(true);
    if (!spotter.start()) ui.setSpot(false);
  }
  function startDrone(id) {
    if (!id) return false;
    director.stop(true); spotter.stop(true);
    if (id !== R.state.selected && D.layer.entry(id)) D.api?.select?.(id); // keep card + selection in sync
    return drone.start(id);
  }
  /** K / film button: drone cam on the selected aircraft, otherwise the (explicit) auto tour */
  function cinematic() {
    if (drone.active) { drone.stop(); return; }
    if (director.active) { director.stop(); return; }
    const sel = R.state.selected;
    if (sel) { if (D.layer.entry(sel)) { pref = "drone"; startDrone(sel); } return; } // never the tour while something is selected
    toggleTour();
  }
  // Selecting an aircraft enters its default view automatically: the drone cam, or the plain
  // follow camera once the user picked "Overview" on the flight card (remembered this session).
  let pref = "drone";
  function autoView(id) {
    if (!id || director.active || spotter.active || !D.layer.entry(id)) return;
    const m = D.camCtl.mode;
    if (m !== "free" && m !== "follow") return; // chase / cockpit / tower / orbit keep their mode
    if (pref === "drone") drone.start(id);
    else if (m !== "follow") D.camCtl.setMode("follow", { targetId: id });
  }
  async function screenshot() {
    ui.flash();
    let line = "";
    try {
      const c = director.active && director.moment?.c;
      const id = drone.active ? drone.id : c?.id;
      const e = id && D.layer.entries.get(id);
      const parts = [];
      if (e) { const d = D.describe(e); parts.push(d.cs, d.type); }
      const ap = c?.ap || (spotter.active ? spotter.ap : R.state.focusAirport);
      if (ap) parts.push(`${ap.iata || ap.icao} ${shortName(ap)}`);
      parts.push(new Date(D.envTime()).toISOString().slice(0, 16).replace("T", " ") + "Z");
      line = parts.filter(Boolean).join("  ·  ");
      await saveScreenshot(R.viewer, { line, letterbox: (anyActive() || drone.active) && ui.letterbox });
      D.api?.toast?.("Screenshot saved", 1800);
    } catch (err) {
      console.error("[tour] screenshot", err);
      D.api?.toast?.("Screenshot failed", 2500);
    }
  }
  function act(a) {
    if (a === "tour") cinematic();
    else if (a === "spot") toggleSpotter();
    else if (a === "shot") screenshot();
    else if (a === "next") { if (director.active) director.skip(); else if (spotter.active) spotter.nextSpot(1); }
    else if (a === "lb") { if (director.active) director.toggleLetterbox(); else if (spotter.active) spotter.toggleLetterbox(); else if (drone.active) drone.toggleLetterbox(); }
    else if (a === "d1" || a === "d2" || a === "d3") drone.setPreset(+a[1]);
    else if (a === "dreset") drone.reset();
    else if (a === "dstop") drone.stop();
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
  D.camCtl.on(mode => { if (mode !== "free" && (anyActive() || drone.active)) stopAll(true); drone.markCard(); });

  // selection drives the drone cam: new aircraft -> fly in (or re-target), deselected -> exit
  D.api?.on?.("select", id => {
    if (!id) {
      if (!drone.active) return;
      const gone = !D.layer.entry(drone.id);
      drone.stop(true, gone ? "Drone cam ended: the aircraft left the radar" : null);
      return;
    }
    if (drone.active) { if (!drone.retarget(id)) drone.stop(true); return; }
    autoView(id);
  });
  // globe clicks (after the app's own picking handler): empty sky / an airport leaves the drone
  // cam; clicking the already-selected aircraft again re-enters its default view
  const picker = new Cesium.ScreenSpaceEventHandler(R.viewer.scene.canvas);
  picker.setInputAction(c => {
    if (director.active || spotter.active) return;
    const id = R.viewer.scene.pick(c.position)?.id;
    clearTimeout(skyExit);
    if (id?.type === "aircraft") { if (!drone.active && id.id === R.state.selected) autoView(id.id); return; }
    if (!drone.active) return;
    if (id?.type) drone.stop(); // airport: the app flies there
    else skyExit = setTimeout(() => drone.stop(), 300); // empty sky (unless it is a double-click = reset)
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  let skyExit = 0;
  R.viewer.scene.canvas.addEventListener("dblclick", () => clearTimeout(skyExit));
  // flight card Drone / Overview toggle
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-view]");
    if (!b?.dataset.drone) return;
    e.preventDefault();
    const id = b.dataset.drone;
    if (drone.active && drone.id === id) {
      pref = "overview";
      drone.stop(true);
      D.camCtl.setMode("follow", { targetId: id });
    } else { pref = "drone"; startDrone(id); }
    drone.markCard();
  });

  // Keys: K tour · J spotter · P screenshot · Esc stop; while active: X letterbox, ←/→ skip, R runway.
  // (Letterbox is X, not B: B belongs to the traffic explorer, whose document-level listener runs
  // before this window-level one, so B would always toggle both.)
  const typing = t => t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || ""));
  // Drone cam keys run in the capture phase so they win over the HUD's document-level handler
  // (its Esc would deselect the aircraft): Esc/K exit · 1/2/3 presets · R reset · X letterbox.
  window.addEventListener("keydown", e => {
    if (!drone.active || e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || typing(document.activeElement)) return;
    const k = (e.key || "").toLowerCase();
    let used = true;
    if (e.repeat) used = k === "escape" || k === "k" || k === "1" || k === "2" || k === "3" || k === "r" || k === "x";
    else if (k === "escape" || k === "k") drone.stop();
    else if (k === "1" || k === "2" || k === "3") drone.setPreset(+k);
    else if (k === "r") drone.reset();
    else if (k === "x") drone.toggleLetterbox();
    else used = false;
    if (used) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  window.addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || typing(document.activeElement)) return;
    const k = (e.key || "").toLowerCase();
    if (e.repeat && k !== "arrowright" && k !== "arrowleft") return;
    if (k === "k") cinematic();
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
    drone: id => { pref = "drone"; return startDrone(id || R.state.selected); },
    stopDrone: () => drone.stop(),
    dronePreset: n => drone.setPreset(n),
    get droneId() { return drone.active ? drone.id : null; },
    stop: () => stopAll(),
    spotter: () => { if (!spotter.active) toggleSpotter(); },
    skip: () => director.skip(),
    screenshot,
    capture: opts => saveScreenshot(R.viewer, { download: false, ...opts }),
    /** director decision log: scored candidates, picks, predicted vs actual key moments */
    get log() { return director.log; },
    timing: () => director.timingSummary(),
    /** the event candidates the director sees right now (scored), for debugging */
    events: () => {
      const cam = D.camLatLon(), evs = director.events.scan(cam);
      for (const c of evs) director.scoreEvent(c, cam, false);
      return evs.sort((a, b) => b.score - a.score).map(c => ({ k: c.kind, id: c.id, ap: c.ap?.icao, rwy: c.end?.ident, line: c.line, cine: Math.round(c.cine), s: Math.round(c.score), eta: Math.round(c.eta * 10) / 10, lead: Math.round(c.lead * 10) / 10, ok: c.ok, tags: c.tags.join(",") }));
    },
    get state() {
      const c = director.moment?.c;
      if (drone.active) return { mode: "drone", id: drone.id, preset: drone.preset, flying: drone.flying, zoom: drone.zoom, yaw: drone.uYaw, pitch: drone.uPitch };
      return director.active
        ? { mode: "tour", phase: director.phase, shot: director.shot?.kind, label: director.shot?.label, kind: c?.kind, ev: !!c?.ev, line: c?.line, id: c?.id, ap: c?.ap?.icao, count: director.count, reserved: director.reserved ? { k: director.reserved.kind, id: director.reserved.id } : null }
        : spotter.active ? { mode: "spotter", ap: spotter.ap?.icao, rwy: spotter.end?.ident, target: spotter.targetId, flying: spotter.flying, queue: (spotter.queue || []).length } : { mode: null };
    },
    director, spot: spotter, droneCam: drone,
  };
}
