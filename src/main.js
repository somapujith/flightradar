import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import "./style.css";
import { createViewer, setMapStyle } from "./core/viewer.js";
import { Environment } from "./core/env.js";
import { HeightModel } from "./core/heights.js";
import { CameraController } from "./core/camera.js";
import { D2R, FT, clamp, dist, gcPoint, sunElevation } from "./core/geo.js";
import { AirportDB } from "./data/airports.js";
import { AIRLINE_NAMES } from "./data/aircraftTypes.js";
import { LiveFeed } from "./feed/liveFeed.js";
import { SimWorld } from "./sim/simWorld.js";
import { PHASE_NAMES } from "./sim/planner.js";
import { AircraftLayer } from "./render/aircraftLayer.js";
import { AirportManager, LayoutStore } from "./airport/airportManager.js";
import { HUD, fmtUtc } from "./ui/hud.js";

const state = {
  mode: (() => { try { return localStorage.getItem("mode") === "sim" ? "sim" : "live"; } catch { return "live"; } })(),
  labels: true, airportSim: false, shadows: true, nightLights: true,
  selected: null, selectedDetails: null, focusAirport: null, timeOffset: 0,
};

const { viewer, layers } = createViewer("cesium");
const scene = viewer.scene;
let hud;

async function boot() {
  hud = new HUD(handlers);
  hud.setLoading("Loading airports & runways…");
  const [airports, fleet] = await Promise.all([AirportDB.load(), fetch("/models/fleet.json").then(r => r.json())]);
  const heights = new HeightModel(airports);
  const env = new Environment(viewer, layers);
  const layoutStore = new LayoutStore();
  const sim = new SimWorld(airports, heights, layoutStore);
  const live = new LiveFeed(heights);
  const layer = new AircraftLayer(viewer, fleet);
  const camCtl = new CameraController(viewer, layer, fleet);
  const apMgr = new AirportManager(viewer, airports, layoutStore, {
    onFocus: ap => onFocusAirport(ap),
    onLayout: (ap, lay, osm) => { if (osm) sim.onLayout(ap.icao, lay); },
    onStatus: msg => hud.toast(msg, 3500, "osm"), // one updating toast, not one per airport
  });
  Object.assign(ctx, { airports, fleet, heights, env, layoutStore, sim, live, layer, camCtl, apMgr });
  SRC.sim.push(sim); SRC.live.push(live); SRC.both.push(live, sim);

  camCtl.on(mode => { hud.setCameraMode(mode); emit("camera", mode); });
  hud.setControls(state);
  live.on(onLiveEvent);
  live.connect();
  setMode(state.mode, true);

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
  handler.setInputAction(move => {
    const picked = scene.pick(move.endPosition);
    scene.canvas.style.cursor = picked?.id?.type ? "pointer" : "";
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
    sim.update(now);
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
    if (loading && ((scene.globe.tilesLoaded && pn - bootT > 600) || pn - bootT > 12000)) { loading = false; hud.setLoading(null); }
  });
  hud.setLoading(state.mode === "sim" ? "Starting simulation…" : "Connecting to live traffic…");
  scheduleHealth(state.mode === "live" ? 15000 : 0);
}

const NO_FOCUS = { lat: 0, lon: 0, camH: 1e7 };

const ctx = {};
let lastBoard = 0;
const SRC = { sim: [], live: [], both: [] };
const sources = () => (state.mode === "sim" ? SRC.sim : state.airportSim ? SRC.both : SRC.live);

// tiny event bus for add-ons (window.__radar.api.on)
const bus = new Map();
function emit(ev, arg) {
  const set = bus.get(ev);
  if (set) for (const fn of set) { try { fn(arg); } catch (e) { console.error(`[radar] ${ev} listener`, e); } }
}
const findAircraft = id => ctx.live.get(id) || ctx.sim.get(id);

function setMode(mode, initial, auto) {
  const { sim } = ctx;
  state.mode = mode;
  state.autoSim = !!auto;
  // an automatic fallback is not a user preference: next visit tries LIVE again
  if (!auto) { try { localStorage.setItem("mode", mode); } catch { /* storage unavailable */ } }
  hud.setMode(mode);
  deselect();
  if (mode === "sim") {
    sim.setGlobal(true, 1300);
    sim.setFocusEnabled(true);
  } else {
    sim.setGlobal(false);
    sim.setFocusEnabled(state.airportSim);
  }
  if (!initial && !auto) hud.toast(mode === "sim" ? "Simulation: worldwide simulated traffic with full ground operations" : "Live: real-time traffic from FlightRadar24 + adsb.lol", 3500, "mode");
  if (mode === "live" && !initial) scheduleHealth(ctx.live.connected ? 15000 : 8000);
  const ap = hud.ap;
  if (ap) { lastBoard = Date.now(); loadBoard(ap); }
  emit("mode", mode);
}

// ------------------------------------------------------------------ live health / auto fallback
let healthTimer = 0;
function scheduleHealth(ms) {
  clearTimeout(healthTimer);
  if (ms > 0) healthTimer = setTimeout(checkLiveHealth, ms);
}
function checkLiveHealth() {
  if (state.mode !== "live") return;
  const { live } = ctx;
  if (live.count > 0) return;
  if (!live.connected || performance.now() > 25000) {
    hud.toast(live.connected ? "No live traffic received — showing simulated traffic meanwhile" : "Live server unreachable — showing simulated traffic. Press LIVE once it is back.", 6000, "fallback");
    setMode("sim", false, true);
  } else scheduleHealth(8000); // connected, first sweep still on its way
}
let wasConnected = false, dropToastShown = false;
function onLiveEvent(ev) {
  if (ev.type === "connection") {
    if (ev.ok) {
      if (dropToastShown && state.mode === "live") hud.toast("Live feed reconnected", 2500, "conn");
      wasConnected = true; dropToastShown = false;
    } else if (wasConnected && !dropToastShown && state.mode === "live") {
      dropToastShown = true;
      hud.toast("Live feed disconnected — reconnecting…", 3000, "conn");
    } else if (!wasConnected && state.mode === "live" && ctx.live.retry >= 2) {
      checkLiveHealth(); // server never answered (3 attempts, ~4 s): fall back right away
    }
  } else if (ev.type === "data" && state.autoSim && state.mode === "sim" && ctx.live.count > 50 && !state.liveOffer) {
    state.liveOffer = true;
    hud.toast("Live traffic is available again — press LIVE to switch back", 6000, "conn");
  }
}

// ------------------------------------------------------------------ selection
async function select(id, fly) {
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
  const { sim } = ctx;
  if (state.mode === "sim" || state.airportSim) {
    const b = sim.board(ap, Date.now());
    const row = (f, dir) => {
      const t = dir === "arr" ? f.tRoll : f.tTakeoff;
      const ph = f.phaseAt(Date.now() / 1000);
      const other = dir === "arr" ? f.origin : f.dest;
      return { id: f.id, time: fmtUtc(t), flight: f.meta.fl, airline: AIRLINE_NAMES[f.meta.al] || f.meta.al, other: other.iata || other.icao, otherName: other.city, status: PHASE_NAMES[ph], type: f.type };
    };
    hud.setBoard({ source: "simulated", arrivals: b.arr.map(f => row(f, "arr")), departures: b.dep.map(f => row(f, "dep")) });
    if (state.mode === "sim") return;
  }
  let r = null;
  try { r = await fetch(`/api/airport/${ap.iata || ap.icao}/board`).then(x => x.json()); } catch { /* board optional */ }
  if (hud.ap !== ap || state.mode !== "live" || state.airportSim) return;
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
  const { layer, live, sim, env } = ctx;
  const count = state.mode === "sim" ? sim.count : live.count + (state.airportSim ? sim.count : 0);
  hud.setStatus({ mode: state.mode, auto: state.autoSim, sources: live.status?.sources, connected: live.connected, count, models: layer.stats.models, fps });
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
  setMode: m => { if (m !== state.mode) setMode(m); },
  search(q) {
    const { airports, live, sim } = ctx;
    if (!q || q.length < 2 || !airports) return [];
    const Q = q.trim().toUpperCase();
    const out = [];
    const Qr = Q.replace(/-/g, "");
    const pools = state.mode === "sim" ? [sim.flights.values()] : state.airportSim ? [live.tracks.values(), sim.flights.values()] : [live.tracks.values()];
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
  escape() { if (ctx.camCtl.mode !== "free") ctx.camCtl.setMode("free"); else deselect(); },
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
    if (key === "airportSim" && state.mode === "live") {
      ctx.sim.setFocusEnabled(v);
      hud.toast(v ? "Simulated departures & arrivals added at the airport you are viewing" : "Airport simulation off", 3000, "airsim");
      if (hud.ap) { lastBoard = Date.now(); loadBoard(hud.ap); }
    }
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
  setMode: m => { if ((m === "live" || m === "sim") && m !== state.mode) setMode(m); },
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

boot().catch(e => { console.error(e); hud?.setLoading(`Failed to start: ${e.message}`, true); });
window.__radar = { state, ctx, Cesium, viewer, api };
