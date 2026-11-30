import "./core/apiBase.js"; // must be first: routes /api + /ws to VITE_API_URL on split deploys
import "./core/quality.js"; // shared graphics-quality tier (window.__quality) used by every visual feature
import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/CesiumWidget/CesiumWidget.css"; // a bare CesiumWidget (core/viewer.js): no Viewer widget CSS
import "./style.css";
import "./ui/interface.css";
import { createViewer, setMapStyle } from "./core/viewer.js";
import { Environment } from "./core/env.js";
import { HeightModel } from "./core/heights.js";
import { CameraController } from "./core/camera.js";
import { D2R, FT, clamp, dist, gcPoint, sunElevation } from "./core/geo.js";
import { AirportDB } from "./data/airports.js";
import { AIRLINE_NAMES } from "./data/aircraftTypes.js";
import { LiveFeed } from "./feed/liveFeed.js";
import { SimWorld } from "./sim/simWorld.js";
import { AircraftLayer } from "./render/aircraftLayer.js";
import { AirportManager, LayoutStore } from "./airport/airportManager.js";
import { HUD, fmtUtc } from "./ui/hud.js";
import { FlightPreview } from "./ui/flightPreview.js";
import { setStartupLoading, updateStartupTraffic } from "./ui/startup.js";
import "./ui/dock.js"; // compact right dock + automatic airport visual modes (self-installing)
import "./ui/sheet.js"; // phones / tablets: bottom sheets, compact layout, fat-finger touch picking (self-installing)

const state = {
  mode: "live", // live-only (see setMode)
  labels: true, shadows: true, nightLights: true,
  selected: null, selectedDetails: null, focusAirport: null, timeOffset: 0,
};

const { viewer, layers } = createViewer("cesium");
const scene = viewer.scene;
let hud;
document.addEventListener("keydown", () => { document.documentElement.dataset.inputModality = "keyboard"; }, true);
document.addEventListener("pointerdown", () => { document.documentElement.dataset.inputModality = "pointer"; }, { capture: true, passive: true });

async function boot() {
  hud = new HUD(handlers);
  hud.setLoading("Loading airports and runways…", false, "airports");
  const [airports, fleet] = await Promise.all([AirportDB.load(), fetch("/models/fleet.json").then(r => r.json())]);
  const heights = new HeightModel(airports);
  const env = new Environment(viewer, layers);
  const layoutStore = new LayoutStore();
  const sim = new SimWorld(airports, heights, layoutStore);
  const live = new LiveFeed(heights);
  const layer = new AircraftLayer(viewer, fleet);
  const camCtl = new CameraController(viewer, layer, fleet);
  const preview = new FlightPreview();
  const apMgr = new AirportManager(viewer, airports, layoutStore, {
    onFocus: ap => onFocusAirport(ap),
    busy: () => !!camCtl.blend, // camera-mode transition in progress: defer airport builds / focus
    onLayout: (ap, lay, osm) => { if (osm) sim.onLayout(ap.icao, lay); },
    onStatus: () => {}, // build stats are developer detail: no toast for users
  });
  Object.assign(ctx, { airports, fleet, heights, env, layoutStore, sim, live, layer, camCtl, apMgr, preview });
  SRC.sim.push(sim); SRC.live.push(live); SRC.both.push(live, sim);

  camCtl.on(mode => { ctx.clearHover?.(); hud.setCameraMode(mode); emit("camera", mode); });
  hud.setControls(state);
  live.on(onLiveEvent);
  hud.setLoading("Contacting live flight feeds…", false, "traffic");
  live.connect();
  setMode();

  // initial view: over the user's longitude
  const lon = -(new Date().getTimezoneOffset() / 60) * 15;
  scene.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, 28, 1.75e7) });

  // picking
  const handler = new Cesium.ScreenSpaceEventHandler(scene.canvas);
  handler.setInputAction(click => {
    const picked = scene.pick(click.position);
    const id = picked?.id;
    if (id?.type === "aircraft") select(id.id);
    else if (id?.type === "airport") openAirport(airports.get(id.icao));
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  // hover cursor: a GPU scene.pick per mouse move cost ~15 ms each (and compiles the pick shaders on
  // first hover), so hover uses a cheap CPU hit-test against icon / airport-dot screen positions at
  // <= 10 Hz and never while a button is down (camera drag). GPU picking stays for clicks only.
  let hoverAt = null, hoverTimer = 0, hoverLast = 0, buttons = 0, cameraMoving = false;
  const finePointer = matchMedia("(hover: hover) and (pointer: fine)");
  const clearHover = () => {
    hoverAt = null;
    clearTimeout(hoverTimer); hoverTimer = 0;
    layer.hoverId = null;
    preview.hide();
    scene.canvas.style.cursor = "";
  };
  scene.canvas.addEventListener("pointerdown", e => { buttons = e.buttons; clearHover(); });
  window.addEventListener("pointerup", e => { buttons = e.buttons; });
  scene.canvas.addEventListener("pointerleave", clearHover);
  scene.canvas.addEventListener("pointercancel", () => { buttons = 0; clearHover(); });
  window.addEventListener("blur", () => { buttons = 0; clearHover(); });
  window.addEventListener("resize", clearHover);
  document.addEventListener("keydown", event => { if (event.key === "Escape") clearHover(); }, true);
  document.addEventListener("visibilitychange", () => { if (document.hidden) { buttons = 0; clearHover(); } });
  scene.camera.moveStart.addEventListener(() => { cameraMoving = true; clearHover(); });
  scene.camera.moveEnd.addEventListener(() => {
    cameraMoving = false;
    if (hoverAt && !hoverTimer) hoverTimer = setTimeout(runHover, 0);
  });
  finePointer.addEventListener("change", clearHover);
  ctx.clearHover = clearHover;
  const runHover = () => {
    hoverTimer = 0;
    hoverLast = performance.now();
    if (buttons || !hoverAt || cameraMoving || layer.hidden || document.getElementById("loading")) { clearHover(); return; }
    const hit = hoverHit(scene, layer, apMgr, hoverAt);
    const cur = hit ? "pointer" : "";
    if (scene.canvas.style.cursor !== cur) scene.canvas.style.cursor = cur;
    layer.hoverId = finePointer.matches && hit?.type === "aircraft" ? hit.id : null;
    const entry = layer.hoverId && layer.entry(layer.hoverId);
    if (entry) {
      preview.show(entry, hoverAt);
      // Keep a stationary pointer honest as traffic moves beneath it.
      hoverTimer = setTimeout(runHover, 100);
    } else preview.hide();
  };
  handler.setInputAction(move => {
    hoverAt = Cesium.Cartesian2.clone(move.endPosition, hoverAt || undefined);
    if (buttons || cameraMoving || hoverTimer) return;
    hoverTimer = setTimeout(runHover, Math.max(0, 100 - (performance.now() - hoverLast)));
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

  // main loop (no per-frame allocations: focus point / sources are cached objects)
  let lastHud = 0, frames = 0, fpsT = performance.now(), fps = 0, lastView = 0;
  const bootT = performance.now();
  let loading = true;
  scene.preUpdate.addEventListener(() => {
    const now = Date.now();
    const fp = apMgr.focusPoint || NO_FOCUS;
    const camH = scene.camera.positionCartographic.height;
    env.update(now, fp.lat, fp.lon, camH);
    layer.night = env.night;
    layer.showLabels = state.labels;
    layer.update(now, sources());
    apMgr.update(now, env.night);
    camCtl.update(now);
    if (now - lastView > 500) { lastView = now; live.setView(fp.lat, fp.lon, clamp(camH * 1.4 / 1000, 40, 1200)); }
    frames++;
    const pn = performance.now();
    if (pn - fpsT > 1000) { fps = Math.round(frames * 1000 / (pn - fpsT)); frames = 0; fpsT = pn; }
    if (now - lastHud > 250) {
      lastHud = now;
      tickHud(now, fps);
    }
    // keep the splash up until the globe has drawn its first tiles (max 12 s)
    if (loading && ((scene.globe.tilesLoaded && pn - bootT > 600) || pn - bootT > 12000)) {
      loading = false;
      hud.setLoading(null, false, scene.globe.tilesLoaded ? "ready" : "globe-pending");
    }
  });
  hud.setLoading("Preparing your 3D airspace…", false, "globe");
  updateFeedState();
}

const NO_FOCUS = { lat: 0, lon: 0, camH: 1e7 };

// ------------------------------------------------------------------ hover hit-test (CPU)
const HOV = { win: new Cesium.Cartesian2(), v: new Cesium.Cartesian3(), q: new Cesium.Cartesian3() };
const HORIZON_R = 6356000; // polar radius: never hides something that is actually visible
/** true when the segment camera -> p passes through the earth (p is beyond the horizon) */
function behindEarth(cam, p) {
  const v = Cesium.Cartesian3.subtract(p, cam, HOV.v);
  const vv = Cesium.Cartesian3.dot(v, v);
  if (vv < 1) return false;
  const t = -Cesium.Cartesian3.dot(cam, v) / vv;
  if (t <= 0 || t >= 1) return false;
  const q = Cesium.Cartesian3.add(cam, Cesium.Cartesian3.multiplyByScalar(v, t, HOV.q), HOV.q);
  return Cesium.Cartesian3.magnitudeSquared(q) < HORIZON_R * HORIZON_R;
}
/** Is an aircraft icon/model or an airport dot under the cursor? (screen-space, no GPU pick) */
function hoverHit(scene, layer, apMgr, at) {
  const cam = scene.camera.positionWC;
  const pxPerRad = scene.canvas.clientHeight / (2 * Math.tan((scene.camera.frustum.fovy || 1) / 2));
  const near = (p, r) => {
    if (behindEarth(cam, p)) return false;
    const w = Cesium.SceneTransforms.worldToWindowCoordinates(scene, p, HOV.win);
    return !!w && Math.abs(w.x - at.x) < r && Math.abs(w.y - at.y) < r && (w.x - at.x) ** 2 + (w.y - at.y) ** 2 < r * r;
  };
  for (const e of layer.entries.values()) {
    if (!e.bb?.show && !e.model?.show) continue;
    // icon ~14 px; a close-up 3D model covers roughly its length on screen
    const len = e.model ? ((ctx.fleet?.[e.model._type] || ctx.fleet?.narrow)?.length || 40) : 0;
    const r = e.model ? Math.max(14, 0.5 * len * pxPerRad / Math.max(1, Math.sqrt(e.d2))) : 14;
    if (near(e.pos, r)) return e.id;
  }
  const dots = apMgr?.dots;
  if (dots) {
    for (let i = 0, n = dots.length; i < n; i++) {
      const b = dots.get(i);
      if (!b.show) continue;
      const ddc = b.distanceDisplayCondition, p = b.position;
      if (ddc) { const d = Cesium.Cartesian3.distance(cam, p); if (d < ddc.near || d > ddc.far) continue; }
      if (near(p, 10)) return true;
    }
  }
  return false;
}

const ctx = {};
let lastBoard = 0;
const SRC = { sim: [], live: [], both: [] };
const sources = () => SRC.live;

// tiny event bus for add-ons (window.__radar.api.on)
const bus = new Map();
function emit(ev, arg) {
  const set = bus.get(ev);
  if (set) for (const fn of set) { try { fn(arg); } catch (e) { console.error(`[radar] ${ev} listener`, e); } }
}
const findAircraft = id => ctx.live.get(id) || ctx.sim.get(id);

// Live-only: the simulator (src/sim) stays in the repo because other modules import it, but it is
// never activated: no simulated aircraft, no simulated airport boards, no automatic SIM fallback.
function setMode() {
  const { sim } = ctx;
  state.mode = "live";
  try { localStorage.removeItem("mode"); } catch { /* storage unavailable */ }
  hud.setMode("live");
  sim.setGlobal(false);
  sim.setFocusEnabled(false);
  emit("mode", "live");
}

// ------------------------------------------------------------------ live feed state
// Never falls back to anything: shows a non-blocking "connecting / offline / waiting" pill while
// the feed (which reconnects forever with backoff) has no aircraft.
function updateFeedState() {
  const { live } = ctx;
  updateStartupTraffic(live.connected, live.count);
  let msg = null;
  if (!live.connected) msg = wasConnected ? "Live feed offline — retrying…" : "Connecting to live feeds…";
  else if (!(live.count > 0)) msg = "Waiting for live data…";
  hud.setFeedState(msg);
}
let wasConnected = false, dropToastShown = false;
function onLiveEvent(ev) {
  if (ev.type === "connection") {
    if (ev.ok) {
      if (dropToastShown) hud.toast("Live feed reconnected", 2500, "conn");
      wasConnected = true; dropToastShown = false;
    } else if (wasConnected && !dropToastShown) {
      dropToastShown = true;
      hud.toast("Live feed disconnected — reconnecting…", 3000, "conn");
    }
  }
  updateFeedState();
}

// ------------------------------------------------------------------ selection
async function select(id, fly) {
  ctx.clearHover?.();
  const { layer, live, sim, camCtl, airports } = ctx;
  const ac = findAircraft(id);
  if (!ac) { hud.toast("That flight is not on the radar right now", 2500, "sel"); return; }
  const prev = state.selected && state.selected !== id ? findAircraft(state.selected) : null;
  if (prev?.kind === "live") prev.history = null;
  const changed = state.selected !== id;
  state.selected = id;
  state.selectedDetails = null;
  layer.selectedId = id;
  if (ac.kind === "live") { ac.history = ac.history || []; }
  hud.showFlight(flightCard(ac));
  const e = layer.entry(id);
  if (fly) {
    if (e) camCtl.setMode("follow", { targetId: id });
  } else if (e && (camCtl.mode === "follow" || camCtl.mode === "chase" || camCtl.mode === "cockpit" || camCtl.mode === "tower")) {
    // keep the current camera mode, just switch its target
    if (camCtl.mode === "tower") camCtl.targetId = id;
    else camCtl.setMode(camCtl.mode, { targetId: id });
  }
  if (changed) emit("select", id);
  updateTrail(true);
  if (ac.kind === "live") {
    try {
      const r = await fetch(`/api/flight/${id}`).then(r => r.json());
      if (state.selected !== id) return;
      state.selectedDetails = r.details && !r.details.error ? r.details : null;
      hud.showFlight(flightCard(ac));
      updateTrail(true);
    } catch { /* details are optional */ }
  }
}

function deselect() {
  ctx.clearHover?.();
  const { layer, live, camCtl } = ctx;
  if (!layer) return;
  const ac = state.selected && findAircraft(state.selected);
  if (ac?.kind === "live") ac.history = null;
  const had = !!state.selected;
  state.selected = null;
  layer.selectedId = null;
  layer.setTrail(null);
  layer.setRoute(null);
  hud.hideFlight();
  if (camCtl.mode === "follow" || camCtl.mode === "chase" || camCtl.mode === "cockpit") camCtl.setMode("free");
  else if (camCtl.mode === "tower") camCtl.targetId = null;
  if (had) emit("select", null);
}

function flightCard(ac) {
  const { airports } = ctx;
  const m = ac.meta, d = state.selectedDetails;
  const apInfo = (code, det, times) => {
    const ap = airports.get(det?.icao) || airports.get(code) || airports.get(det?.iata);
    return {
      code: det?.iata || code || ap?.iata || ap?.icao || "", icao: det?.icao || ap?.icao || "",
      name: det?.name || ap?.name || "", city: det?.city || ap?.city || "", country: det?.country || ap?.country || "", ap,
      tz: det?.tz || "", tzOffset: Number.isFinite(det?.tzOffset) ? det.tzOffset : null,
      extra: [det?.terminal ? `Terminal ${det.terminal}` : "", det?.gate ? `Gate ${det.gate}` : ""].filter(Boolean).join(" · "),
      ...times,
    };
  };
  const card = { id: ac.id, kind: ac.kind, meta: m, category: ac.category, details: d, route: {} };
  if (ac.kind === "sim") {
    const info = ac.info(Date.now());
    const touch = () => ac.tArr + (ac.arr?.tTouch ?? ac.arr?.dur ?? 0);
    const nowS = Date.now() / 1000;
    card.route.from = apInfo(null, null, { actual: nowS >= ac.tTakeoff ? ac.tTakeoff : null, est: ac.tTakeoff });
    card.route.to = apInfo(null, null, { actual: nowS >= touch() ? touch() : null, est: touch() });
    Object.assign(card.route.from, { code: ac.origin.iata || ac.origin.icao, icao: ac.origin.icao, name: ac.origin.name, city: ac.origin.city, country: ac.origin.country, ap: ac.origin,
      extra: [info.standOut ? `Stand ${info.standOut}` : "", `RWY ${info.depRwy}`].filter(Boolean).join(" · ") });
    Object.assign(card.route.to, { code: ac.dest.iata || ac.dest.icao, icao: ac.dest.icao, name: ac.dest.name, city: ac.dest.city, country: ac.dest.country, ap: ac.dest,
      extra: `RWY ${info.arrRwy}` });
    card.details = { airline: AIRLINE_NAMES[m.al] || "" };
    card.extra = [["Cruise level", `FL${Math.round(info.cruiseFt / 100)}`], ["Great-circle distance", `${Math.round(info.distKm).toLocaleString()} km`]];
    card.sim = {
      // exact simulator timeline (times in s); the arrival stand is only known ~1 min before landing
      timeline(now) {
        const i = ac.info(now), o = ac.origin.iata || ac.origin.icao, de = ac.dest.iata || ac.dest.icao;
        const parked = Number.isFinite(ac.tParked);
        return [
          { label: "Pushback", t: ac.tPush, sub: i.standOut ? `${o} stand ${i.standOut}` : o },
          { label: "Takeoff", t: ac.tTakeoff, sub: `RWY ${i.depRwy}` },
          { label: "Top of climb", t: ac.tCruise, sub: `FL${Math.round(i.cruiseFt / 100)}` },
          { label: "Top of descent", t: ac.tArr, sub: "" },
          { label: "Touchdown", t: touch(), sub: `${de} RWY ${i.arrRwy}` },
          { label: "On stand", t: parked ? ac.tParked : ac.tRoll + 360, approx: !parked, sub: i.standIn ? `${de} stand ${i.standIn}` : de },
        ];
      },
    };
  } else {
    const T = d?.time || {};
    card.route.from = apInfo(m.from, d?.origin, { sched: T.schedDep || null, actual: T.realDep || null, est: T.estDep || null });
    card.route.to = apInfo(m.to, d?.destination, { sched: T.schedArr || null, actual: T.realArr || null, est: T.estArr || T.eta || null });
  }
  state.card = card;
  return card;
}

let lastTrail = 0;
function updateTrail(force) {
  const { layer, heights } = ctx;
  const now = Date.now();
  if (!state.selected || (!force && now - lastTrail < 4000)) return;
  lastTrail = now;
  const ac = findAircraft(state.selected);
  if (!ac) return;
  if (ac.kind === "sim") {
    layer.setTrail(ac.pastPath(now).map(([lon, lat, h]) => [lon, lat, h, heights.toMslFt(h, lat, lon)]));
    layer.setRoute(ac.futurePath(now));
    return;
  }
  const pts = [];
  const d = state.selectedDetails;
  if (d?.trail?.length) for (const [lat, lon, alt] of d.trail) pts.push([lon, lat, alt * FT + heights.correctionAt(lat, lon), alt]);
  const lastT = d?.trail?.length ? d.trail.at(-1)[3] * 1000 : 0;
  for (const p of ac.history || []) if (p.t > lastT) pts.push([p.lon, p.lat, p.h, heights.toMslFt(p.h, p.lat, p.lon)]);
  const e = layer.entry(ac.id);
  if (e) pts.push([e.lon, e.lat, e.h, e.altFt]);
  layer.setTrail(pts);
  // planned route: great circle to the destination with a simple descent profile
  const dest = state.card?.route?.to?.ap;
  if (e && dest && !e.gnd) {
    const D = dist(e.lat, e.lon, dest.lat, dest.lon);
    const route = [];
    for (let i = 0; i <= 64; i++) {
      const f = i / 64;
      const [lat, lon] = gcPoint(e.lat, e.lon, dest.lat, dest.lon, f);
      const remain = D * (1 - f);
      route.push([lon, lat, Math.min(e.h, remain * Math.tan(3 * D2R) + 20)]);
    }
    layer.setRoute(route);
  } else layer.setRoute(null);
}

// ------------------------------------------------------------------ airport focus
const metarCache = new Map(); // icao -> { t, m }
function onFocusAirport(ap) {
  state.focusAirport = ap;
  ctx.sim.setFocusAirport(ap);
  if (ap) showAirport(ap);
  emit("focus", ap);
}

function showAirport(ap) {
  if (hud.ap === ap) return;
  hud.showAirport(ap);
  const ops = ctx.sim.ops.get(ap);
  hud.setActive(ops.activeLabel || "");
  lastBoard = Date.now();
  loadBoard(ap);
  const apply = m => {
    if (hud.ap !== ap) return;
    hud.setMetar(m);
    if (m && Number.isFinite(m.wdir)) { ops.setWind(m.wdir, m.wspd); hud.setActive(ops.activeLabel); }
  };
  const c = metarCache.get(ap.icao);
  if (c && Date.now() - c.t < 10 * 60e3) { apply(c.m); return; }
  fetch(`/api/metar/${ap.icao}`).then(r => r.json()).then(m => {
    const v = m && !m.error ? m : null;
    metarCache.set(ap.icao, { t: Date.now(), m: v });
    apply(v);
  }).catch(() => apply(null));
}

function openAirport(ap) {
  if (!ap) return;
  showAirport(ap);
  ctx.camCtl.flyToAirport(ap, hud.insets());
}

async function loadBoard(ap) {
  // FR24 schedule board, else live ADS-B traffic around the field (never a simulated board)
  let r = null;
  try { r = await fetch(`/api/airport/${ap.iata || ap.icao}/board`).then(x => x.json()); } catch { /* board optional */ }
  if (hud.ap !== ap) return;
  if (r && !r.error && (r.arrivals?.length || r.departures?.length)) {
    const byCs = new Map();
    for (const t of ctx.live.tracks.values()) if (t.meta.cs) byCs.set(t.meta.cs, t.id);
    const row = x => ({ id: (x.callsign && byCs.get(x.callsign)) || "", time: fmtUtc(x.est || x.sched), flight: x.flight, airline: x.airline, other: x.other, otherName: x.otherName, status: x.status, color: x.color, type: x.type });
    hud.setBoard({ source: "FlightRadar24", arrivals: r.arrivals.map(row), departures: r.departures.map(row) });
  } else hud.setBoard(nearbyBoard(ap));
}

/** Schedule-less fallback board: live traffic around the airport, split into inbound / outbound. */
function nearbyBoard(ap) {
  const { layer, airports } = ctx;
  const nowS = Date.now() / 1000, arrivals = [], departures = [];
  const isAp = c => c && (c === ap.iata || c === ap.icao);
  for (const t of ctx.live.tracks.values()) {
    const e = layer.entry(t.id);
    if (!e || e.lat == null) continue;
    const d = dist(e.lat, e.lon, ap.lat, ap.lon);
    if (d > (e.gnd ? 6000 : 90000)) continue;
    const m = t.meta;
    const inbound = !e.gnd && (isAp(m.to) || (!isAp(m.from) && e.vs < -1));
    const other = inbound ? m.from : m.to;
    const oAp = other && airports.get(other);
    const row = {
      id: t.id, flight: m.cs || m.fl || m.reg || t.id.toUpperCase(), airline: AIRLINE_NAMES[m.al] || m.type || "",
      other: other || "—", otherName: oAp?.city || "", status: e.phase_ || "", type: m.type, d,
    };
    if (inbound) { row.time = fmtUtc(nowS + d / Math.max(60, e.gs)); row.color = d < 15000 ? "green" : ""; arrivals.push(row); }
    else {
      const ft = Math.max(0, Math.round(e.altFt / 100) * 100);
      row.time = e.gnd || ft < 100 ? "GND" : ft >= 18000 ? `FL${ft / 100}` : `${ft.toLocaleString()}ft`;
      departures.push(row);
    }
  }
  arrivals.sort((a, b) => a.d - b.d);
  departures.sort((a, b) => a.d - b.d);
  return { source: "Live ADS-B · nearby", arrivals, departures };
}

// ------------------------------------------------------------------ periodic HUD
function tickHud(now, fps) {
  const { layer, live, env } = ctx;
  hud.setStatus({ mode: "live", sources: live.status?.sources, connected: live.connected, count: live.count, models: layer.stats.models, fps });
  updateFeedState();
  hud.setClock(now, state.timeOffset, env);
  if (state.selected) {
    const e = layer.entry(state.selected);
    const ac = findAircraft(state.selected);
    if (!e || !ac) { if (!ac) deselect(); return; }
    let progress = null, remainKm = null;
    const to = state.card?.route?.to?.ap, from = state.card?.route?.from?.ap;
    if (ac.kind === "sim") progress = ac.info(now).progress;
    if (to) {
      remainKm = dist(e.lat, e.lon, to.lat, to.lon) / 1000;
      if (from && progress == null) {
        const total = dist(from.lat, from.lon, to.lat, to.lon) / 1000;
        progress = clamp(1 - remainKm / Math.max(1, total), 0, 1);
      }
    }
    // ETA estimate when the feed has no schedule (remaining distance at ~current speed + approach)
    const T = state.selectedDetails?.time;
    const eta = ac.kind !== "sim" && remainKm != null && !e.gnd && e.gs > 40 && !T?.estArr && !T?.eta && !T?.realArr
      ? now / 1000 + (remainKm * 1000) / (e.gs * 0.97) + 300 : null;
    let remainS = null;
    if (ac.kind === "sim") { const td = ac.tArr + (ac.arr?.tTouch ?? 0); remainS = td > now / 1000 ? td - now / 1000 : null; }
    hud.updateFlight({
      altFt: e.altFt, gs: e.gs, vs: e.vs, hdg: e.hdg, gnd: e.gnd, phase: e.phase_, progress, remainKm, remainS, eta, now,
      sq: ac.meta.sq || "", posAgeMs: ac.kind === "live" && ac.fix?.t ? now - ac.fix.t : null,
    });
    updateTrail(false);
  }
  if (hud.ap && now - lastBoard > 20000) { lastBoard = now; loadBoard(hud.ap); }
}

// ------------------------------------------------------------------ handlers
const handlers = {
  search(q) {
    const { airports, live } = ctx;
    if (!q || q.length < 2 || !airports) return [];
    const Q = q.trim().toUpperCase();
    const out = [];
    const Qr = Q.replace(/-/g, "");
    const pools = [live.tracks.values()];
    const hits = [];
    for (const pool of pools) for (const t of pool) {
      if (hits.length >= 60) break;
      const m = t.meta;
      const cs = m.cs || "", fl = m.fl || "", reg = (m.reg || "").replace(/-/g, "");
      const exact = cs === Q || fl === Q || reg === Qr;
      if (exact || cs.includes(Q) || fl.includes(Q) || (Qr.length >= 3 && reg.includes(Qr))) {
        const from = m.from || t.origin?.iata || "", to = m.to || t.dest?.iata || "";
        hits.push({
          score: exact ? 0 : cs.startsWith(Q) || fl.startsWith(Q) ? 1 : 2, kind: "flight", title: m.cs || m.fl || m.reg || t.id.toUpperCase(),
          sub: [m.type, from || to ? `${from || "?"} → ${to || "?"}` : "", m.reg].filter(Boolean).join(" · "), go: () => select(t.id, true),
        });
      }
    }
    hits.sort((a, b) => a.score - b.score);
    out.push(...hits.slice(0, 6));
    for (const ap of airports.search(q, 6)) out.push({ kind: "airport", title: `${ap.iata || ap.icao} · ${ap.name}`, sub: `${ap.icao} · ${ap.city}, ${ap.country}`, go: () => openAirport(ap) });
    return out;
  },
  goAirport(code) { openAirport(ctx.airports?.get(code)); },
  select: (id, fly) => id && select(id, fly),
  deselect,
  locate() { if (state.selected && ctx.layer.entry(state.selected)) ctx.camCtl.setMode("follow", { targetId: state.selected }); },
  closeAirport: () => hud.showAirport(null),
  escape() { ctx.clearHover?.(); if (ctx.camCtl.mode !== "free") ctx.camCtl.setMode("free"); else deselect(); },
  camera(mode) {
    const { camCtl, layoutStore, airports } = ctx;
    if (mode === "orbit") {
      const ap = state.focusAirport || hud.ap;
      if (!ap) { hud.toast("Open an airport first for the cinematic orbit", 2500, "cam"); return; }
      camCtl.setMode(camCtl.mode === "orbit" ? "free" : "orbit", { airport: ap });
      return;
    }
    if (mode === "tower") {
      let ap = state.focusAirport || hud.ap;
      const e = state.selected && ctx.layer.entry(state.selected);
      if (e) { const n = airports.nearest(e.lat, e.lon, 30000, 1); if (n?.ap?.runways.length) ap = n.ap; }
      if (!ap) { hud.toast("Zoom in to an airport (or select an aircraft near one) for tower view", 3500, "cam"); return; }
      if (camCtl.mode === "tower" && camCtl.airport === ap) { camCtl.setMode("free"); return; }
      const lay = layoutStore.get(ap.icao) || ctx.apMgr.sceneFor(ap.icao)?.layout;
      camCtl.setMode("tower", { tower: camCtl.towerFor(ap, lay), airport: ap, targetId: state.selected || null });
      return;
    }
    if (!state.selected) { hud.toast("Select an aircraft first", 2500, "cam"); return; }
    camCtl.setMode(camCtl.mode === mode ? "free" : mode, { targetId: state.selected });
  },
  toggle(key, v) {
    state[key] = v;
    if (key === "shadows") ctx.env.shadowsWanted = v;
    if (key === "nightLights") ctx.env.lightsEnabled = v;
  },
  mapStyle: s => setMapStyle(viewer, layers, s),
  timeOffset: h => { state.timeOffset = h; ctx.env.offsetHours = h; },
  nightPreset() {
    // nearest time offset at which the sun is well below the horizon at the focus point
    const fp = ctx.apMgr.focusPoint || { lat: 0, lon: 0 };
    const now = Date.now();
    let best = 0, bestE = Infinity;
    for (let step = 0; step <= 48; step++) {
      const h = (step % 2 ? 1 : -1) * Math.ceil(step / 2) * 0.5;
      const e = sunElevation(now + h * 3600e3, fp.lat, fp.lon);
      if (e < -14) return h;
      if (e < bestE) { bestE = e; best = h; }
    }
    return best;
  },
};

// ------------------------------------------------------------------ public API (add-ons)
// Stable surface for src/<feature>/boot.js add-ons. Keep backwards compatible.
const api = {
  select: (id, follow) => (id ? select(id, !!follow) : deselect()),
  deselect: () => deselect(),
  flyToAirport: code => {
    const ap = typeof code === "string" ? ctx.airports?.get(code.toUpperCase()) : code;
    if (ap) openAirport(ap);
    return !!ap;
  },
  setMode: () => { /* live-only: kept for add-on compatibility, always "live" */ },
  camera: mode => (mode === "free" ? ctx.camCtl?.setMode("free") : handlers.camera(mode)),
  toast: (msg, ms) => hud?.toast(msg, ms),
  on(ev, fn) {
    if (!bus.has(ev)) bus.set(ev, new Set());
    bus.get(ev).add(fn);
    return () => bus.get(ev)?.delete(fn);
  },
  get selected() { return state.selected; },
  get mode() { return state.mode; },
  get focusAirport() { return state.focusAirport; },
};

boot().catch(e => { console.error(e); setStartupLoading("We couldn’t start your radar. Please try again.", true); });
// __radar.Cesium: the Cesium classes debugging / automation scripts read (scripts/perf.mjs, test
// scripts), NOT the namespace itself - a value use of `Cesium` (passing it around, destructuring it,
// putting it on window) makes the bundler keep every Cesium export, +0.7 MB of JS to download and parse
// (see cesiumShake in vite.config.js). Add-ons import what they need from "cesium" directly.
const cesiumDebug = {
  Cartesian2: Cesium.Cartesian2, Cartesian3: Cesium.Cartesian3, Cartesian4: Cesium.Cartesian4, Cartographic: Cesium.Cartographic,
  Math: Cesium.Math, Matrix3: Cesium.Matrix3, Matrix4: Cesium.Matrix4, Quaternion: Cesium.Quaternion, Transforms: Cesium.Transforms,
  HeadingPitchRoll: Cesium.HeadingPitchRoll, HeadingPitchRange: Cesium.HeadingPitchRange, Ellipsoid: Cesium.Ellipsoid,
  EllipsoidalOccluder: Cesium.EllipsoidalOccluder, BoundingSphere: Cesium.BoundingSphere, Rectangle: Cesium.Rectangle,
  Intersect: Cesium.Intersect, JulianDate: Cesium.JulianDate, Simon1994PlanetaryPositions: Cesium.Simon1994PlanetaryPositions,
  SceneTransforms: Cesium.SceneTransforms, Color: Cesium.Color, NearFarScalar: Cesium.NearFarScalar, Event: Cesium.Event,
  DistanceDisplayCondition: Cesium.DistanceDisplayCondition, EasingFunction: Cesium.EasingFunction,
  ScreenSpaceEventHandler: Cesium.ScreenSpaceEventHandler, ScreenSpaceEventType: Cesium.ScreenSpaceEventType,
  Primitive: Cesium.Primitive, PrimitiveCollection: Cesium.PrimitiveCollection, GeometryInstance: Cesium.GeometryInstance,
  ColorGeometryInstanceAttribute: Cesium.ColorGeometryInstanceAttribute, RectangleGeometry: Cesium.RectangleGeometry,
  PerInstanceColorAppearance: Cesium.PerInstanceColorAppearance, MaterialAppearance: Cesium.MaterialAppearance,
  Material: Cesium.Material, ShadowMode: Cesium.ShadowMode, BlendOption: Cesium.BlendOption, Model: Cesium.Model,
  BillboardCollection: Cesium.BillboardCollection, LabelCollection: Cesium.LabelCollection, PolylineCollection: Cesium.PolylineCollection,
  LabelStyle: Cesium.LabelStyle, VerticalOrigin: Cesium.VerticalOrigin, HorizontalOrigin: Cesium.HorizontalOrigin,
  EllipsoidTerrainProvider: Cesium.EllipsoidTerrainProvider, Particle: Cesium.Particle, ContextLimits: Cesium.ContextLimits,
};
window.__radar = { state, ctx, Cesium: cesiumDebug, viewer, api };
