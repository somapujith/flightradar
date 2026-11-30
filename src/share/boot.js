// AeroScope add-on: shareable links.
//  - Deep links (see link.js for the scheme): ?flight=BAW123&view=drone|follow|overview,
//    ?airport=EGLL, optional &cam=lat,lon,alt,heading,pitch. Applied once the startup screen has
//    gone; a flight also waits for the live feed and is retried for a short while.
//  - The address bar follows the selection / open airport panel (history.replaceState only: no
//    history entries), so copying it always gives a working link.
//  - Share icons in the flight card and airport panel headers: the system share sheet where the
//    browser has one (navigator.share), otherwise the link is copied to the clipboard.
// window.__radar.share: link(kind, id) / shareFlight(id) / shareAirport(code) / sync() / state.
import "./share.css";
import { BoundingSphere, Cartesian3, HeadingPitchRange } from "cesium";
import { parseLink, buildSearch, linkName, resolveFlight } from "./link.js";

const D2R = Math.PI / 180;
const FEED_WAIT_MS = 60000;   // a flight link waits this long for the live feed's first data...
const FLIGHT_WAIT_MS = 15000; // ...then keeps looking for the flight this long
const SYNC_MS = 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let installed = false;
const poll = setInterval(() => {
  const R = window.__radar;
  if (installed || !R?.api || !R.ctx?.layer || !R.ctx.live || !R.ctx.camCtl || !R.ctx.airports || !R.viewer) return;
  installed = true;
  clearInterval(poll);
  if (R.share) return; // HMR / double import guard
  try { install(R); } catch (e) { console.error("[share] install failed", e); }
}, 300);

function install(R) {
  const { api, ctx } = R;
  const link = parseLink(location.search);
  const S = { applying: link.any, applied: null };

  // ---------------------------------------------------------------- current state -> URL
  function viewOf(id) {
    if (R.tour?.droneId === id) return "drone";
    const m = ctx.camCtl.mode;
    return m === "follow" || m === "chase" || m === "cockpit" || (m === "tower" && ctx.camCtl.targetId === id) ? "follow" : "overview";
  }
  function openAirportCode() {
    const el = document.getElementById("airport");
    if (!el || el.hidden || el.classList.contains("closing")) return "";
    return el.querySelector('[data-share="airport"]')?.dataset.code || "";
  }
  function current() {
    const sel = R.state.selected;
    const t = sel && ctx.live.get(sel);
    if (t) return { flight: linkName(t), view: viewOf(sel) };
    const ap = openAirportCode();
    return ap ? { airport: ap } : {};
  }
  function sync() {
    if (S.applying) return; // the deep link is still being applied: keep it in the address bar
    const search = buildSearch(location.search, current());
    if (search === location.search) return;
    try { history.replaceState(history.state, "", `${location.pathname}${search}${location.hash}`); }
    catch { /* sandboxed / file: URL */ }
  }
  let syncT = 0;
  const soon = () => { clearTimeout(syncT); syncT = setTimeout(sync, 250); }; // let the camera mode settle (drone cam starts on select)
  api.on("select", soon);
  api.on("camera", soon);
  api.on("focus", soon);
  const apEl = document.getElementById("airport");
  if (apEl) new MutationObserver(soon).observe(apEl, { attributes: true, attributeFilter: ["hidden", "class"], childList: true });
  setInterval(sync, SYNC_MS); // drone cam on / off has no event

  // ---------------------------------------------------------------- share
  const absolute = search => `${location.origin}${location.pathname}${search}`;
  function flightLink(id) {
    const t = id && ctx.live.get(id);
    if (!t) return null;
    return absolute(buildSearch("", { flight: linkName(t), view: id === R.state.selected ? viewOf(id) : "drone" }));
  }
  // (no cam= here: near an airport the automatic diorama / cloud gate re-frame the view anyway)
  function airportLink(code) {
    const ap = code && ctx.airports.get(code);
    return ap ? absolute(buildSearch("", { airport: ap.icao })) : null;
  }

  async function copyText(text) {
    try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall back */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch { return false; }
  }
  async function share(data) {
    if (typeof navigator.share === "function") {
      try { await navigator.share(data); return "shared"; }
      catch (e) { if (e?.name === "AbortError") return "cancelled"; /* not allowed / failed: copy instead */ }
    }
    const ok = await copyText(data.url);
    api.toast?.(ok ? "Link copied to clipboard" : "Couldn’t copy the link — it’s in the address bar", ok ? 2200 : 3500);
    return ok ? "copied" : "failed";
  }
  function shareFlight(id = R.state.selected) {
    const url = flightLink(id);
    if (!url) { api.toast?.("Flight not on radar right now", 2500); return Promise.resolve("failed"); }
    const m = ctx.live.get(id).meta;
    const who = m.cs || m.fl || m.reg || id.toUpperCase();
    const route = m.from || m.to ? `${m.from || "?"} → ${m.to || "?"}` : "";
    return share({ title: `${[who, route].filter(Boolean).join(" · ")} — AeroScope`, text: `Follow ${who}${route ? ` (${route})` : ""} live in 3D`, url });
  }
  function shareAirport(code) {
    const ap = code && ctx.airports.get(code);
    const url = airportLink(code);
    if (!ap || !url) return Promise.resolve("failed");
    return share({ title: `${ap.iata || ap.icao} · ${ap.name} — AeroScope`, text: `Live 3D traffic at ${ap.name}`, url });
  }
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-share]");
    if (!b) return;
    e.preventDefault();
    if (b.dataset.share === "flight") shareFlight(b.dataset.id || R.state.selected);
    else if (b.dataset.share === "airport") shareAirport(b.dataset.code);
  });

  // ---------------------------------------------------------------- deep link
  function flyCam(c) {
    ctx.camCtl.setMode("free");
    R.viewer.camera.flyTo({
      destination: Cartesian3.fromDegrees(c.lon, c.lat, c.alt),
      orientation: { heading: c.heading * D2R, pitch: c.pitch * D2R, roll: 0 }, duration: 2.4,
    });
  }
  /** selected, free camera looking down on the aircraft and its surroundings. On the ground it stays
   *  above ~18 km: lower, the dock's automatic airport modes (diorama) would take the camera over. */
  function overview(id, cam) {
    if (cam) { flyCam(cam); return; }
    const e = ctx.layer.entry(id);
    ctx.camCtl.setMode("free");
    if (!e || e.lat == null) return;
    R.viewer.camera.flyToBoundingSphere(new BoundingSphere(Cartesian3.fromDegrees(e.lon, e.lat, e.h || 0), 1), {
      offset: new HeadingPitchRange(0, (e.gnd ? -55 : -62) * D2R, e.gnd ? 22000 : 260000), duration: 2.4,
    });
  }
  function openFlight(id, view, cam) {
    api.select(id, view === "follow")?.catch?.(() => {}); // the drone cam add-on starts on "select"
    if (view === "drone") {
      if (R.tour?.drone) { if (R.tour.droneId !== id) R.tour.drone(id); }
      else ctx.camCtl.setMode("follow", { targetId: id });
      return;
    }
    if (R.tour?.droneId) R.tour.stopDrone();
    if (view === "follow") ctx.camCtl.setMode("follow", { targetId: id });
    else overview(id, cam);
  }
  async function findFlight(q) {
    const t0 = performance.now();
    while (!(ctx.live.count > 0 && ctx.layer.entries.size > 0)) {
      if (performance.now() - t0 > FEED_WAIT_MS) return null;
      await sleep(500);
    }
    const t1 = performance.now();
    for (;;) {
      if (R.state.selected) return "cancel"; // the user picked a flight meanwhile: theirs wins
      const t = resolveFlight(ctx.live.tracks, ctx.layer.entries, q);
      if (t) return t;
      if (performance.now() - t1 > FLIGHT_WAIT_MS) return null;
      await sleep(1000);
    }
  }
  async function apply(l) {
    // the startup screen owns the view until it has gone (it waits for the backend and first data)
    const t0 = performance.now();
    while (document.getElementById("loading")) {
      if (performance.now() - t0 > 180000) return "timeout";
      await sleep(250);
    }
    await sleep(300);
    if (l.flight) {
      const t = await findFlight(l.flight);
      if (t === "cancel") return "cancelled";
      if (t) { openFlight(t.id, l.view, l.cam); return `flight:${t.id}`; }
      api.toast?.("Flight not on radar right now", 4000);
      if (l.airport) api.flyToAirport(l.airport);
      if (l.cam) flyCam(l.cam);
      return "not-found";
    }
    if (l.airport) {
      if (!api.flyToAirport(l.airport)) { api.toast?.("Airport not found", 3000); if (l.cam) flyCam(l.cam); return "no-airport"; }
      if (l.cam) flyCam(l.cam); // opens the panel, then takes the shared view instead of the default framing
      return `airport:${l.airport}`;
    }
    if (l.cam) { flyCam(l.cam); return "cam"; }
    return "none";
  }

  R.share = {
    link: (kind, id) => (kind === "airport" ? airportLink(id) : flightLink(id)),
    shareFlight, shareAirport, sync,
    parse: () => parseLink(location.search),
    get state() { return { applying: S.applying, applied: S.applied, current: current() }; },
  };
  for (const b of document.querySelectorAll("[data-share]")) b.hidden = false; // icons rendered before this add-on loaded

  if (link.any) {
    apply(link)
      .then(r => { S.applied = r; }, e => { S.applied = "error"; console.warn("[share] deep link", e); })
      .finally(() => { S.applying = false; setTimeout(sync, 1500); }); // after the camera has settled
  }
}
