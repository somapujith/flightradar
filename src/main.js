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
  mode: localStorage.getItem("mode") || "live",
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
    onStatus: msg => hud.toast(msg),
  });
  Object.assign(ctx, { airports, fleet, heights, env, layoutStore, sim, live, layer, camCtl, apMgr });

  camCtl.on(mode => hud.setCameraMode(mode));
  hud.setControls(state);
  live.on(ev => { if (ev.type === "connection" && !ev.ok && state.mode === "live") hud.toast("Live feed disconnected — reconnecting…", 2500); });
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
    else if (id?.type === "airport") { const ap = airports.get(id.icao); if (ap) { showAirport(ap); camCtl.flyToAirport(ap); } }
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  handler.setInputAction(move => {
    const picked = scene.pick(move.endPosition);
    scene.canvas.style.cursor = picked?.id?.type ? "pointer" : "";
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

  // main loop
  let lastHud = 0, frames = 0, fpsT = performance.now(), fps = 0;
  scene.preUpdate.addEventListener(() => {
    const now = Date.now();
    const fp = apMgr.focusPoint || { lat: 0, lon: 0, camH: 1e7 };
    const camH = scene.camera.positionCartographic.height;
    env.update(now, fp.lat, fp.lon, camH);
    layer.night = env.night;
    layer.showLabels = state.labels;
    sim.update(now);
    layer.update(now, sources());
    apMgr.update(now, env.night);
    camCtl.update(now);
    live.setView(fp.lat, fp.lon, clamp(camH * 1.4 / 1000, 40, 1200));
    frames++;
    const pn = performance.now();
    if (pn - fpsT > 1000) { fps = Math.round(frames * 1000 / (pn - fpsT)); frames = 0; fpsT = pn; }
    if (now - lastHud > 250) {
      lastHud = now;
      tickHud(now, fps);
    }
  });
  hud.setLoading("Connecting to live traffic…");
  setTimeout(() => hud.setLoading(null), 1200);
  setTimeout(checkLiveHealth, 15000);
}

const ctx = {};
const sources = () => {
  const { live, sim } = ctx;
  if (state.mode === "sim") return [sim];
  return state.airportSim ? [live, sim] : [live];
};
const findAircraft = id => ctx.live.get(id) || ctx.sim.get(id);

function setMode(mode, initial) {
  const { sim } = ctx;
  state.mode = mode;
  localStorage.setItem("mode", mode);
  hud.setMode(mode);
  deselect();
  if (mode === "sim") {
    sim.setGlobal(true, 1300);
    sim.setFocusEnabled(true);
  } else {
    sim.setGlobal(false);
    sim.setFocusEnabled(state.airportSim);
  }
  if (!initial) hud.toast(mode === "sim" ? "Simulation: worldwide simulated traffic with full ground operations" : "Live: real-time traffic from FlightRadar24 + adsb.lol");
  if (state.focusAirport) loadBoard(state.focusAirport);
}

function checkLiveHealth() {
  if (state.mode !== "live") return;
  if (ctx.live.count === 0) {
    hud.toast("No live data received — switching to simulation. (Is the server running? npm run dev)", 7000);
    setMode("sim");
  }
}

// ------------------------------------------------------------------ selection
async function select(id, fly) {
  const { layer, live, sim, camCtl, airports } = ctx;
  const ac = findAircraft(id);
  if (!ac) return;
  state.selected = id;
  state.selectedDetails = null;
  layer.selectedId = id;
  if (ac.kind === "live") { ac.history = ac.history || []; }
  hud.showFlight(flightCard(ac));
  if (fly) {
    const e = layer.entry(id);
    if (e) camCtl.setMode("follow", { targetId: id });
  }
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
  state.selected = null;
  layer.selectedId = null;
  layer.setTrail(null);
  layer.setRoute(null);
  hud.hideFlight();
  if (["follow", "chase", "cockpit"].includes(camCtl.mode)) camCtl.setMode("free");
}

function flightCard(ac) {
  const { airports, sim } = ctx;
  const m = ac.meta, d = state.selectedDetails;
  const apInfo = (code, det, ts) => {
    const ap = airports.get(det?.icao) || airports.get(code) || airports.get(det?.iata);
    return { code: det?.iata || code || ap?.iata || "", city: det?.city || ap?.city || "", ap, time: ts ? fmtUtc(ts) : "" };
  };
  const card = { id: ac.id, kind: ac.kind, meta: m, category: ac.category, details: d, route: {} };
  if (ac.kind === "sim") {
    const info = ac.info(Date.now());
    card.route.from = { code: ac.origin.iata || ac.origin.icao, city: ac.origin.city, ap: ac.origin, time: `Dep ${fmtUtc(info.std)} · RWY ${info.depRwy}` };
    card.route.to = { code: ac.dest.iata || ac.dest.icao, city: ac.dest.city, ap: ac.dest, time: `Arr ${fmtUtc(info.sta)} · RWY ${info.arrRwy}` };
    card.details = { airline: AIRLINE_NAMES[m.al] || "" };
    card.extra = [["Stand", info.standOut ? `${ac.origin.iata || ac.origin.icao} ${info.standOut}` : "—"], ["Cruise", `FL${Math.round(info.cruiseFt / 100)}`]];
  } else {
    card.route.from = apInfo(m.from, d?.origin, d?.time?.realDep || d?.time?.schedDep);
    card.route.to = apInfo(m.to, d?.destination, d?.time?.estArr || d?.time?.schedArr);
    if (card.route.from.time) card.route.from.time = `Dep ${card.route.from.time}`;
    if (card.route.to.time) card.route.to.time = `ETA ${card.route.to.time}`;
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
let metarFor = null;
function onFocusAirport(ap) {
  state.focusAirport = ap;
  ctx.sim.setFocusAirport(ap);
  if (ap) showAirport(ap);
}

function showAirport(ap) {
  if (hud.ap === ap) return;
  hud.showAirport(ap);
  const ops = ctx.sim.ops.get(ap);
  hud.setActive(ops.activeLabel || "");
  loadBoard(ap);
  if (metarFor !== ap.icao) {
    metarFor = ap.icao;
    fetch(`/api/metar/${ap.icao}`).then(r => r.json()).then(m => {
      if (hud.ap !== ap) return;
      hud.setMetar(m && !m.error ? m : null);
      if (m && Number.isFinite(m.wdir)) { ops.setWind(m.wdir, m.wspd); hud.setActive(ops.activeLabel); }
    }).catch(() => hud.setMetar(null));
  }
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
  try {
    const r = await fetch(`/api/airport/${ap.iata || ap.icao}/board`).then(r => r.json());
    if (hud.ap !== ap || r.error) return;
    const live = [...ctx.live.tracks.values()];
    const idFor = cs => (cs ? live.find(t => t.meta.cs === cs)?.id || "" : "");
    const row = x => ({ id: idFor(x.callsign), time: fmtUtc(x.est || x.sched), flight: x.flight, airline: x.airline, other: x.other, otherName: x.otherName, status: x.status, color: x.color, type: x.type });
    hud.setBoard({ source: "FlightRadar24", arrivals: r.arrivals.map(row), departures: r.departures.map(row) });
  } catch { /* board optional */ }
}

// ------------------------------------------------------------------ periodic HUD
let lastBoard = 0;
function tickHud(now, fps) {
  const { layer, live, sim, env } = ctx;
  const count = state.mode === "sim" ? sim.count : live.count + (state.airportSim ? sim.count : 0);
  hud.setStatus({ mode: state.mode, sources: live.status?.sources, connected: live.connected, count, models: layer.stats.models, fps });
  const d = new Date(now);
  hud.setClock(`${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")} UTC`, state.timeOffset);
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
    hud.updateFlight({ altFt: e.altFt, gs: e.gs, vs: e.vs, hdg: e.hdg, gnd: e.gnd, phase: e.phase_, progress, remainKm });
    updateTrail(false);
  }
  if (state.focusAirport && now - lastBoard > 20000) { lastBoard = now; loadBoard(state.focusAirport); }
}

// ------------------------------------------------------------------ handlers
const handlers = {
  setMode: m => { if (m !== state.mode) setMode(m); },
  search(q) {
    const { airports, live, sim } = ctx;
    if (!q || q.length < 2 || !airports) return [];
    const Q = q.trim().toUpperCase();
    const out = [];
    const pool = state.mode === "sim" ? sim.flights.values() : live.tracks.values();
    for (const t of pool) {
      const m = t.meta;
      if ((m.cs && m.cs.includes(Q)) || (m.fl && m.fl.includes(Q)) || (m.reg && m.reg.replace("-", "").includes(Q.replace("-", "")))) {
        out.push({ kind: "flight", title: m.cs || m.fl || m.reg, sub: `${m.type || ""} ${m.from || "?"} → ${m.to || "?"} · ${m.reg || ""}`, go: () => select(t.id, true) });
        if (out.length >= 6) break;
      }
    }
    for (const ap of airports.search(q, 6)) out.push({ kind: "airport", title: `${ap.iata || ap.icao} · ${ap.name}`, sub: `${ap.icao} · ${ap.city}, ${ap.country}`, go: () => { showAirport(ap); ctx.camCtl.flyToAirport(ap); } });
    return out;
  },
  goAirport(code) { const ap = ctx.airports?.get(code); if (ap) { showAirport(ap); ctx.camCtl.flyToAirport(ap); } },
  select: (id, fly) => id && select(id, fly),
  deselect,
  closeAirport: () => hud.showAirport(null),
  escape() { if (ctx.camCtl.mode !== "free") ctx.camCtl.setMode("free"); else deselect(); },
  camera(mode) {
    const { camCtl, layoutStore, airports } = ctx;
    if (mode === "orbit") {
      const ap = state.focusAirport || hud.ap;
      if (ap) camCtl.setMode("orbit", { airport: ap });
      return;
    }
    if (mode === "tower") {
      let ap = state.focusAirport || hud.ap;
      const e = state.selected && ctx.layer.entry(state.selected);
      if (e) { const n = airports.nearest(e.lat, e.lon, 30000, 1); if (n) ap = n.ap; }
      if (!ap) { hud.toast("Zoom in to an airport (or select an aircraft near one) for tower view"); return; }
      const lay = layoutStore.get(ap.icao) || ctx.apMgr.sceneFor(ap.icao)?.layout;
      camCtl.setMode("tower", { tower: camCtl.towerFor(ap, lay), targetId: state.selected });
      return;
    }
    if (!state.selected) { hud.toast("Select an aircraft first"); return; }
    camCtl.setMode(camCtl.mode === mode ? "free" : mode, { targetId: state.selected });
  },
  toggle(key, v) {
    state[key] = v;
    if (key === "airportSim" && state.mode === "live") { ctx.sim.setFocusEnabled(v); hud.toast(v ? "Simulated departures & arrivals added at the airport you are viewing" : "Airport simulation off"); }
    if (key === "shadows") ctx.env.shadowsWanted = v;
    if (key === "nightLights") layers.nightLights.show = v;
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

boot().catch(e => { console.error(e); hud?.setLoading(`Failed to start: ${e.message}`); });
window.__radar = { state, ctx, Cesium, viewer };
