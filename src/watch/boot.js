// AeroScope add-on: watch a flight. The bell in the flight card header toggles a watch (kept in this
// browser for 24 h, or until 30 min after landing). Watched flights are followed in the background,
// on or off screen, and their milestones (taxi-out, take-off, top of descent, landing, lost from
// radar, schedule delays) show as a banner at the top; a click opens the flight in the drone cam.
// A system notification is sent too while the page is not in front, if the user allowed them: the
// browser asks once, on the first click of a watch bell (never on load).
// window.__radar.watch: has(id) / toggle(id) / list() (+ cfg, tick() for automation).
import "./watch.css";
import { WatchStore, newWatch, MAX_WATCHES } from "./store.js";
import { Monitor, CFG } from "./monitor.js";
import { WatchBanner } from "./banner.js";

const ASKED_KEY = "aeroscope.watch.asked";
const pad2 = n => String(n).padStart(2, "0");
const hhmm = ms => { const d = new Date(ms); return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}Z`; };
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

let installed = false;
const poll = setInterval(() => {
  const R = window.__radar;
  if (installed || !R?.api || !R.ctx?.layer || !R.ctx.live || !R.ctx.airports) return;
  installed = true;
  clearInterval(poll);
  if (R.watch) return; // HMR / double import guard
  try { install(R); } catch (e) { console.error("[watch] install failed", e); }
}, 300);

function install(R) {
  const watches = new WatchStore();
  const banner = new WatchBanner(id => openFlight(R, id));
  const monitor = new Monitor(R, watches, (w, kind, x) => onEvent(w, kind, x || {}));
  const name = w => w.cs || w.fl || w.reg || w.id.toUpperCase();
  const route = w => (w.from || w.to ? `${w.from || "?"} → ${w.to || "?"}` : "");

  // ---------------------------------------------------------------- events -> banner + notification
  function onEvent(w, kind, x) {
    if (kind === "rekey") { mark(x.old); mark(w.id); return; }
    const now = Date.now();
    let verb = "", parts = [];
    if (kind === "taxi") { verb = "Taxiing out"; parts = [route(w) || (x.at ? `at ${x.at}` : "")]; }
    else if (kind === "takeoff") { verb = x.late ? "Has departed" : "Took off"; parts = [route(w) || (x.at ? `from ${x.at}` : "")]; }
    else if (kind === "tod") { verb = "Starting descent"; parts = [w.to ? `into ${w.to}` : ""]; }
    else if (kind === "landing") { verb = x.late ? "Has landed" : "Landed"; parts = [x.at ? `at ${x.at}` : w.to ? `at ${w.to}` : ""]; }
    else if (kind === "lost") { verb = "Lost from radar"; parts = [`no position for ${Math.max(1, x.min || 0)} min`]; }
    else if (kind === "back") { verb = "Back on radar"; parts = [route(w)]; }
    else if (kind === "delay") { verb = x.kind === "departure" ? "Departure delayed" : "Arrival delayed"; parts = [`+${x.min} min`, `now ${hhmm(x.est * 1000)}`]; }
    else return;
    if (kind !== "delay") parts.push(hhmm(now));
    const it = { id: w.id, cs: name(w), verb, parts: parts.filter(Boolean) };
    banner.show(it);
    systemNotify(it);
  }

  function systemNotify(it) {
    const N = window.Notification;
    if (typeof N !== "function" || N.permission !== "granted") return;
    // the banner already tells a user who is looking at the page
    if (document.visibilityState === "visible" && document.hasFocus()) return;
    try {
      const n = new N(`${it.cs} · ${it.verb}`, {
        body: it.parts.join(" · "), tag: `aeroscope-watch-${it.id}`, icon: "/brand/favicon-64.png", lang: "en",
      });
      n.onclick = () => { try { window.focus(); } catch { /* ignore */ } n.close(); openFlight(R, it.id); };
    } catch { /* e.g. Android Chrome needs a service worker for notifications: the banner remains */ }
  }

  // ---------------------------------------------------------------- toggle (flight card bell)
  function askPermissionOnce() {
    const N = window.Notification;
    if (typeof N !== "function" || N.permission !== "default" || store.get(ASKED_KEY)) return;
    store.set(ASKED_KEY, String(Date.now()));
    try { const p = N.requestPermission(); p?.catch?.(() => {}); } catch { /* old callback-only API: ignore */ }
  }

  function toggle(id) {
    if (!id) return false;
    if (watches.has(id)) {
      const w = watches.get(id);
      watches.remove(id);
      banner.forget(id);
      watches.save();
      mark(id);
      R.api.toast?.(`Stopped watching ${name(w)}`, 2200);
      return false;
    }
    const t = R.ctx.live.get(id);
    if (!t) { R.api.toast?.("Flight not on radar right now", 2500); return false; }
    if (watches.size >= MAX_WATCHES) { R.api.toast?.(`You can watch up to ${MAX_WATCHES} flights at a time`, 3000); return false; }
    askPermissionOnce(); // inside the click: browsers only show the prompt for a user gesture
    const w = watches.add(newWatch(t));
    monitor.tick(Date.now()); // learn its current state now (and fetch its schedule)
    watches.save();
    mark(id);
    R.api.toast?.(`Watching ${name(w)} — alerts for takeoff, landing and delays`, 3200);
    return true;
  }

  /** sync every bell for this flight (the card re-renders on its own; this covers the open one) */
  function mark(id) {
    if (!id) return;
    const on = watches.has(id);
    for (const b of document.querySelectorAll("[data-watch]")) {
      if (b.dataset.watch !== id) continue;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
      b.setAttribute("aria-label", on ? "Stop watching this flight" : "Watch this flight");
      b.dataset.tip = on ? "Stop watching" : "Watch: takeoff & landing alerts";
    }
  }

  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-watch]");
    if (!b || !b.dataset.watch) return;
    e.preventDefault();
    toggle(b.dataset.watch);
  });

  // ---------------------------------------------------------------- loop
  const tick = () => {
    const now = Date.now();
    try { monitor.tick(now); } catch (e) { console.warn("[watch]", e); }
    const gone = watches.prune(now);
    for (const w of gone) { banner.forget(w.id); mark(w.id); }
    if (watches.dirty) watches.save();
  };
  setInterval(tick, CFG.tickMs);
  // another tab of the app changed the list: adopt it (otherwise the next save here would undo it)
  window.addEventListener("storage", e => {
    if (e.key !== watches.key) return;
    const ids = new Set([...watches.map.keys()]);
    watches.reload();
    for (const id of watches.map.keys()) ids.add(id);
    for (const id of ids) { if (!watches.has(id)) banner.forget(id); mark(id); }
  });

  R.watch = {
    has: id => watches.has(id),
    toggle,
    list: () => watches.list().map(w => ({ id: w.id, cs: w.cs, reg: w.reg, from: w.from, to: w.to, t: w.t, st: { ...w.st }, ev: { ...w.ev } })),
    get size() { return watches.size; },
    cfg: CFG,
    tick,
  };
  // bells rendered before this add-on loaded
  for (const b of document.querySelectorAll("[data-watch]")) { b.hidden = false; mark(b.dataset.watch); }
}

/** open a flight in the drone cam (banner / notification click) */
function openFlight(R, id) {
  const e = R.ctx.layer.entry(id);
  if (!e || e.lat == null) { R.api.toast?.("Flight not on radar right now", 2800); return; }
  if (R.tour?.drone) R.tour.drone(id);
  else R.api.select(id, true);
}
