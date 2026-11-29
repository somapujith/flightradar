// Per-airport operations for the simulator: wind & active runways, runway slot spacing,
// stand allocation and taxi routing (OSM taxiway graph or the procedural layout).
import { hashStr, mulberry32, angDiff, toLocal, clamp, norm360 } from "../core/geo.js";
import { buildLayout } from "../airport/layout.js";
import { GroundPath } from "./groundPath.js";
import { PHASE } from "./planner.js";

const SLOT_GAP = 85; // s between runway operations on the same runway

export class AirportOps {
  constructor(ap, layoutStore) {
    this.ap = ap;
    this.layoutStore = layoutStore;
    const rnd = mulberry32(hashStr(ap.icao));
    this.wind = { dir: Math.floor(rnd() * 36) * 10, spd: 4 + Math.floor(rnd() * 12), src: "sim" };
    this.slots = new Map();
    this.occupied = new Map(); // stand -> flight id
    this.setLayout(layoutStore?.get(ap.icao) || null);
  }

  setLayout(osmLayout) {
    const lay = osmLayout && osmLayout.usableForSim ? osmLayout : (this.synthetic ||= buildLayout(this.ap, null));
    if (lay === this.layout) return false;
    this.layout = lay;
    this.stands = lay.stands.map((s, i) => ({ ...s, i, ap: this.ap, layout: lay }));
    this.remote = [];
    this.occupied.clear();
    this.computeActive();
    return true;
  }

  setWind(dir, spd, src = "metar") {
    if (!Number.isFinite(dir)) return;
    this.wind = { dir, spd: spd || 0, src };
    this.computeActive();
  }

  computeActive() {
    const ap = this.ap;
    const rws = this.layout.synthetic ? [ap.mainRunway].filter(Boolean) : ap.runways.filter(r => r.lenM >= 1200);
    const ends = rws.flatMap(r => r.ends);
    if (!ends.length) { this.depEnds = this.arrEnds = []; return; }
    const score = e => Math.cos(angDiff(e.hdg, this.wind.dir) * Math.PI / 180) * (this.wind.spd > 3 ? 1 : 0.2) + e.rw.lenM / 6000;
    ends.sort((a, b) => score(b) - score(a));
    const best = ends[0];
    const parallel = ends.filter(e => Math.abs(angDiff(e.hdg, best.hdg)) < 12 && e.rw.lenM >= Math.min(1800, best.rw.lenM * 0.6));
    if (parallel.length >= 2) {
      // segregated: longest for departures, the other(s) for arrivals
      const byLen = [...parallel].sort((a, b) => b.rw.lenM - a.rw.lenM);
      this.depEnds = [byLen[0]];
      this.arrEnds = byLen.slice(1);
      if (parallel.length >= 4) { this.depEnds = byLen.slice(0, 2); this.arrEnds = byLen.slice(2); }
    } else this.depEnds = this.arrEnds = [best];
    this.activeLabel = [...new Set([...this.arrEnds, ...this.depEnds].map(e => e.ident))].join(" / ");
  }

  pickDep(rnd) { return this.depEnds[Math.floor(rnd() * this.depEnds.length)]; }
  pickArr(rnd) { return this.arrEnds[Math.floor(rnd() * this.arrEnds.length)]; }

  /** earliest time >= t (seconds) with SLOT_GAP spacing on that runway end */
  slot(end, t, commit = true) {
    const key = end.rw.le + end.rw.he;
    const list = this.slots.get(key) || [];
    let s = t;
    for (let guard = 0; guard < 200; guard++) {
      const clash = list.find(x => Math.abs(x - s) < SLOT_GAP);
      if (clash === undefined) break;
      s = clash + SLOT_GAP;
    }
    if (commit) {
      list.push(s);
      list.sort((a, b) => a - b);
      const cut = Date.now() / 1000 - 1800;
      while (list.length && list[0] < cut) list.shift();
      this.slots.set(key, list);
    }
    return s;
  }

  allocStand(fid, rnd) {
    const free = this.stands.filter(s => !this.occupied.has(s));
    let s;
    if (free.length) s = free[Math.floor(rnd() * free.length)];
    else s = this.remoteStand();
    this.occupied.set(s, fid);
    return s;
  }
  release(stand, fid) { if (stand && this.occupied.get(stand) === fid) this.occupied.delete(stand); }

  remoteStand() {
    // overflow parking on the procedural apron area (rows behind the main stands)
    const base = (this.synthetic ||= buildLayout(this.ap, null));
    const k = this.remote.length;
    const ref = base.stands[k % Math.max(1, base.stands.length)];
    const row = Math.floor(k / Math.max(1, base.stands.length)) + 1;
    const rw = this.ap.mainRunway;
    const off = 170 + row * 85; // rows beyond the terminal line
    const s = ref ? { ...ref, x: ref.x + rw.v[0] * off, y: ref.y + rw.v[1] * off, ref: `R${k + 1}`, ap: this.ap, layout: base, remote: true } : { x: 0, y: 0, hdg: 0, ap: this.ap, layout: base };
    if (this.layout !== base) s.access = null;
    this.remote.push(s);
    return s;
  }

  localOfEnd(end, which) {
    const [x, y] = toLocal(this.ap.lat, this.ap.lon, which === "thr" ? end.thrLat : end.startLat, which === "thr" ? end.thrLon : end.startLon);
    return { x, y };
  }

  /** Lined-up takeoff position for a runway end (lat/lon) */
  takeoffPoint(end) {
    const rw = end.rw;
    const st = this.localOfEnd(end, "start");
    const dir = end.key === "le" ? rw.u : [-rw.u[0], -rw.u[1]];
    return { x: st.x + dir[0] * 45, y: st.y + dir[1] * 45, dir };
  }

  // -------------------------------------------------------------- ground paths
  departurePath(stand, end, rnd) {
    const lay = stand.layout?.graph?.nodes?.length && stand.access != null ? stand.layout : this.layout;
    const g = lay.graph;
    const rw = end.rw;
    const to = this.takeoffPoint(end);
    const hdgRad = norm360(stand.hdg) * Math.PI / 180;
    const nose = [Math.sin(hdgRad), Math.cos(hdgRad)];
    const wps = [{ x: stand.x, y: stand.y, phase: PHASE.PUSHBACK, dwell: 4 }];
    // runway entry node: junction near the takeoff start
    const along = (n) => (n.x - to.x) * to.dir[0] + (n.y - to.y) * to.dir[1];
    const lat = (n) => Math.abs((n.x - to.x) * -to.dir[1] + (n.y - to.y) * to.dir[0]);
    let entry = g.nearest(to.x, to.y, n => n.twy && n.rwy && along(n) > -80 && along(n) < 600 && lat(n) < 60, 900);
    if (entry < 0) entry = g.nearest(to.x, to.y, n => n.twy && !n.rwy && along(n) > -150 && along(n) < 700 && lat(n) < 260, 900);
    let access = stand.access ?? g.nearest(stand.x, stand.y, n => n.twy, 500);
    const route = access >= 0 && entry >= 0 ? g.route(access, entry) : null;
    if (!route || route.length < 1) return this.fallbackDeparture(stand, end, rnd);
    const N = g.nodes;
    // pushback: reverse to the access node, then straighten along the first taxi leg
    const a = N[access];
    const next = route.length > 1 ? N[route[1]] : { x: to.x, y: to.y };
    const ex = next.x - a.x, ey = next.y - a.y, el = Math.hypot(ex, ey) || 1;
    const pushLen = Math.min(55, Math.max(30, Math.hypot(a.x - stand.x, a.y - stand.y)));
    const mid = { x: stand.x - nose[0] * Math.min(pushLen * 0.7, Math.hypot(a.x - stand.x, a.y - stand.y) * 0.8), y: stand.y - nose[1] * Math.min(pushLen * 0.7, Math.hypot(a.x - stand.x, a.y - stand.y) * 0.8) };
    wps.push({ x: mid.x, y: mid.y, rev: true, phase: PHASE.PUSHBACK });
    wps.push({ x: a.x - ex / el * 30, y: a.y - ey / el * 30, rev: true, phase: PHASE.PUSHBACK, dwell: 25 + rnd() * 30 });
    for (let i = 0; i < route.length; i++) {
      const n = N[route[i]];
      const last = i === route.length - 1;
      wps.push({ x: n.x, y: n.y, phase: last ? PHASE.HOLDING : PHASE.TAXI_OUT, dwell: last ? 12 + rnd() * 35 : 0 });
    }
    // line up
    const e = N[entry];
    const al = Math.max(along(e), 0) + 40;
    wps.push({ x: to.x + to.dir[0] * (al - 20), y: to.y + to.dir[1] * (al - 20), phase: PHASE.HOLDING, v: 4 });
    wps.push({ x: to.x + to.dir[0] * al, y: to.y + to.dir[1] * al, phase: PHASE.HOLDING, v: 3, dwell: 8 });
    const path = new GroundPath(this.ap, wps, PHASE.TAXI_OUT);
    const fin = path.sample(path.dur, {});
    path.takeoff = { lat: fin.lat, lon: fin.lon, hdg: end.hdg, alongOffset: al };
    return path;
  }

  fallbackDeparture(stand, end, rnd) {
    // procedural taxi: straight to the runway start via a point abeam
    const to = this.takeoffPoint(end);
    const hdgRad = norm360(stand.hdg) * Math.PI / 180;
    const nose = [Math.sin(hdgRad), Math.cos(hdgRad)];
    const side = [-to.dir[1], to.dir[0]];
    const sd = (stand.x - to.x) * side[0] + (stand.y - to.y) * side[1];
    const off = Math.sign(sd || 1) * Math.min(Math.abs(sd), 180);
    const wps = [
      { x: stand.x, y: stand.y, phase: PHASE.PUSHBACK, dwell: 4 },
      { x: stand.x - nose[0] * 45, y: stand.y - nose[1] * 45, rev: true, phase: PHASE.PUSHBACK, dwell: 25 },
      { x: to.x - to.dir[0] * 60 + side[0] * off, y: to.y - to.dir[1] * 60 + side[1] * off, phase: PHASE.TAXI_OUT },
      { x: to.x + side[0] * off * 0.4, y: to.y + side[1] * off * 0.4, phase: PHASE.HOLDING, dwell: 20 + rnd() * 20 },
      { x: to.x + to.dir[0] * 40, y: to.y + to.dir[1] * 40, phase: PHASE.HOLDING, v: 3, dwell: 6 },
    ];
    const path = new GroundPath(this.ap, wps, PHASE.TAXI_OUT);
    const end2 = path.sample(path.dur, {});
    path.takeoff = { lat: end2.lat, lon: end2.lon, hdg: end.hdg, alongOffset: 40 };
    return path;
  }

  arrivalPath(rollout, end, stand, rnd) {
    const lay = this.layout;
    const g = lay.graph;
    const [rx, ry] = toLocal(this.ap.lat, this.ap.lon, rollout.lat, rollout.lon);
    const dir = end.key === "le" ? end.rw.u : [-end.rw.u[0], -end.rw.u[1]];
    const along = n => (n.x - rx) * dir[0] + (n.y - ry) * dir[1];
    const lat = n => Math.abs((n.x - rx) * -dir[1] + (n.y - ry) * dir[0]);
    let exit = -1, best = Infinity;
    g.nodes.forEach((n, i) => {
      if (!n.edges.length || !n.twy) return;
      const a = along(n);
      if (a < -30 || a > 1600) return;
      const isJ = n.rwy && lat(n) < 40;
      const ok = isJ || (lat(n) < 180 && lat(n) > 15);
      if (!ok) return;
      const score = a + (isJ ? 0 : 120) + lat(n) * 0.3;
      if (score < best) { best = score; exit = i; }
    });
    const access = stand.access ?? g.nearest(stand.x, stand.y, n => n.twy, 500);
    const route = exit >= 0 && access >= 0 ? g.route(exit, access) : null;
    const wps = [{ x: rx, y: ry, phase: PHASE.LANDING, v: 13 }];
    if (route && route.length) {
      const e = g.nodes[exit];
      const a = Math.max(0, along(e));
      wps.push({ x: rx + dir[0] * Math.max(0, a - 25), y: ry + dir[1] * Math.max(0, a - 25), phase: PHASE.LANDING, v: 11 });
      for (const i of route) wps.push({ x: g.nodes[i].x, y: g.nodes[i].y, phase: PHASE.TAXI_IN });
    } else {
      const side = [-dir[1], dir[0]];
      const sd = Math.sign((stand.x - rx) * side[0] + (stand.y - ry) * side[1]) || 1;
      wps.push({ x: rx + dir[0] * 80 + side[0] * sd * 60, y: ry + dir[1] * 80 + side[1] * sd * 60, phase: PHASE.TAXI_IN, v: 8 });
      wps.push({ x: rx + dir[0] * 120 + side[0] * sd * 190, y: ry + dir[1] * 120 + side[1] * sd * 190, phase: PHASE.TAXI_IN });
    }
    // final lead-in to the stand (nose first)
    const hdgRad = norm360(stand.hdg) * Math.PI / 180;
    const nose = [Math.sin(hdgRad), Math.cos(hdgRad)];
    wps.push({ x: stand.x - nose[0] * 40, y: stand.y - nose[1] * 40, phase: PHASE.TAXI_IN, v: 3 });
    wps.push({ x: stand.x, y: stand.y, phase: PHASE.ARRIVED, v: 1.2 });
    return new GroundPath(this.ap, wps, PHASE.TAXI_IN, 13, 0);
  }
}

export class OpsRegistry {
  constructor(layoutStore) { this.layoutStore = layoutStore; this.map = new Map(); }
  get(ap) {
    let o = this.map.get(ap.icao);
    if (!o) { o = new AirportOps(ap, this.layoutStore); this.map.set(ap.icao, o); }
    return o;
  }
  peek(icao) { return this.map.get(icao); }
}

export const clampDwell = v => clamp(v, 0, 600);
