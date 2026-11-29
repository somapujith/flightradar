// Per-airport operations for the simulator: wind & active runways, runway slot spacing,
// stand allocation and taxi routing (OSM taxiway graph or the procedural layout).
import { hashStr, mulberry32, angDiff, toLocal, clamp, norm360 } from "../core/geo.js";
import { buildLayout } from "../airport/layout.js";
import { GroundPath } from "./groundPath.js";
import { PHASE } from "./planner.js";

const SLOT_GAP = 85; // s between runway operations on the same runway
const R2D = 180 / Math.PI;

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
    // only stands whose access node is on the main taxi network can be routed to/from
    const comp = componentIds(lay.graph);
    const sizes = new Map();
    for (const c of comp) if (c >= 0) sizes.set(c, (sizes.get(c) || 0) + 1);
    let main = -1, best = 0;
    for (const [c, n] of sizes) if (n > best) { best = n; main = c; }
    this.mainComp = main;
    this.comp = comp;
    const all = lay.stands.map((s, i) => ({ ...s, i, ap: this.ap, layout: lay }));
    this.stands = all.filter(s => s.access == null || s.access < 0 || comp[s.access] === main);
    if (!this.stands.length) this.stands = all;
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

  /** earliest time >= t (seconds) with SLOT_GAP spacing on that runway */
  slot(end, t, commit = true) {
    const key = end.rw.le + end.rw.he;
    const list = this.slots.get(key) || [];
    let s = t;
    for (let guard = 0; guard < 400; guard++) {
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
    else s = this.remote.find(r => !this.occupied.has(r)) || this.remoteStand();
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
    const s = ref ? { ...ref, x: ref.x + rw.v[0] * off, y: ref.y + rw.v[1] * off, ref: `R${k + 1}`, ap: this.ap, layout: base, remote: true } : { x: 0, y: 0, hdg: 0, ap: this.ap, layout: base, remote: true };
    if (this.layout !== base) s.access = null;
    this.remote.push(s);
    return s;
  }

  localOfEnd(end, which) {
    const [x, y] = toLocal(this.ap.lat, this.ap.lon, which === "thr" ? end.thrLat : end.startLat, which === "thr" ? end.thrLon : end.startLon);
    return { x, y };
  }

  /** Lined-up takeoff position for a runway end (local metres) + unit direction of the takeoff */
  takeoffPoint(end) {
    const rw = end.rw;
    const st = this.localOfEnd(end, "start");
    const dir = end.key === "le" ? rw.u : [-rw.u[0], -rw.u[1]];
    return { x: st.x + dir[0] * 45, y: st.y + dir[1] * 45, dir, start: st };
  }

  // -------------------------------------------------------------- ground paths
  /** nearest point on a taxiway / taxilane edge (not runway edges) of the main network */
  nearestOnNet(lay, x, y) {
    const g = lay.graph, N = g.nodes;
    const ok = i => !this.comp || lay !== this.layout || this.comp[i] === this.mainComp;
    let best = null, bd = Infinity;
    for (let i = 0; i < N.length; i++) {
      const n = N[i];
      if (!n.twy || !ok(i)) continue;
      for (const e of n.edges) {
        if (e.to < i || e.cost > e.len * 2) continue; // each edge once; skip runway edges (cost x25)
        const m = N[e.to];
        if (!m.twy) continue;
        const dx = m.x - n.x, dy = m.y - n.y, L2 = dx * dx + dy * dy;
        const t = L2 ? clamp(((x - n.x) * dx + (y - n.y) * dy) / L2, 0, 1) : 0;
        const px = n.x + dx * t, py = n.y + dy * t, d = Math.hypot(x - px, y - py);
        if (d < bd) { bd = d; best = { u: i, v: e.to, x: px, y: py, d }; }
      }
    }
    return best;
  }

  departurePath(stand, end, rnd) {
    const lay = stand.layout?.graph?.nodes?.length && stand.access != null && stand.access >= 0 ? stand.layout : this.layout;
    const g = lay.graph, N = g.nodes;
    const rw = end.rw;
    const to = this.takeoffPoint(end);
    // runway entry node: junction near the takeoff start
    const along = (n) => (n.x - to.x) * to.dir[0] + (n.y - to.y) * to.dir[1];
    const lat = (n) => Math.abs((n.x - to.x) * -to.dir[1] + (n.y - to.y) * to.dir[0]);
    const onMain = (i) => !this.comp || lay !== this.layout || this.comp[i] === this.mainComp;
    let entry = g.nearest(to.x, to.y, (n, i) => n.twy && n.rwy && along(n) > -80 && along(n) < 600 && lat(n) < 60 && onMain(i), 900);
    if (entry < 0) entry = g.nearest(to.x, to.y, (n, i) => n.twy && !n.rwy && along(n) > -150 && along(n) < 700 && lat(n) < 260 && onMain(i), 900);
    // join the network at the nearest point on a taxi line, leaving it via whichever end is better
    const P = entry >= 0 ? this.nearestOnNet(lay, stand.x, stand.y) : null;
    let best = null;
    if (P) for (const [n1, n0] of [[P.u, P.v], [P.v, P.u]]) {
      const A = N[n1], dl = Math.hypot(A.x - P.x, A.y - P.y);
      const dir0 = dl > 0.5 ? [(A.x - P.x) / dl, (A.y - P.y) / dl] : null;
      // no U-turns en route, and arrive at the runway entry not facing against the takeoff direction
      const r = routeNoUturn(g, n1, entry, dir0, to.dir);
      if (r && (!best || r.cost + dl < best.c)) best = { c: r.cost + dl, r, n0, dir0 };
    }
    if (!best) return this.fallbackDeparture(stand, end, rnd);
    const route = best.r;
    const wps = [];
    // taxi direction at P, and room behind P (toward n0) for the tail
    let e = best.dir0;
    if (!e) { const b = route.length > 1 ? N[route[1]] : to, l = Math.hypot(b.x - P.x, b.y - P.y) || 1; e = [(b.x - P.x) / l, (b.y - P.y) / l]; }
    const hr0 = norm360(stand.hdg) / R2D, nose0 = [Math.sin(hr0), Math.cos(hr0)];
    const dpx = P.x - stand.x, dpy = P.y - stand.y, dp = Math.hypot(dpx, dpy);
    if (dp > 1 && (dpx * nose0[0] + dpy * nose0[1]) / dp > 0.35) {
      // power-out stand (faces the taxi line): taxi straight off the stand, no pushback
      wps.push({ x: stand.x, y: stand.y, phase: PHASE.TAXI_OUT, dwell: 25 + rnd() * 30 });
      const sf = Math.min(12, dp * 0.5);
      wps.push({ x: stand.x + nose0[0] * sf, y: stand.y + nose0[1] * sf, phase: PHASE.TAXI_OUT, v: 3 });
      this.lineupWps([{ x: P.x, y: P.y }, ...route.map(i => ({ x: N[i].x, y: N[i].y }))], to, rw, rnd, wps);
      return this.finishDeparture(wps, lay, false, to);
    }
    // push end E: up to 30 m behind P along the taxi line (onto the branch beyond n0 if the edge is short)
    const A0 = N[best.n0], room = Math.hypot(A0.x - P.x, A0.y - P.y);
    let E = { x: P.x - e[0] * Math.min(30, room), y: P.y - e[1] * Math.min(30, room) }, eNose = e;
    const pre = [];
    if (room < 20) {
      let bb = null, bc = 0.5;
      for (const ed of A0.edges) {
        const m = N[ed.to], dx = m.x - A0.x, dy = m.y - A0.y, l = Math.hypot(dx, dy);
        if (l < 5 || ed.cost > ed.len * 2 || ed.to === best.r[0]) continue;
        if (Math.hypot(m.x - stand.x, m.y - stand.y) < 15) continue;
        const c = -(dx * e[0] + dy * e[1]) / l;
        if (c > bc) { bc = c; bb = [dx / l, dy / l, l]; }
      }
      if (bb) {
        const back = Math.min(30 - room, bb[2] * 0.8);
        E = { x: A0.x + bb[0] * back, y: A0.y + bb[1] * back };
        eNose = [-bb[0], -bb[1]];
        pre.push({ x: A0.x, y: A0.y });
      }
    }
    const pushed = this.pushbackWps(stand, E, eNose, rnd, wps);
    // taxi to the holding point, line up
    const pts = [...pre, { x: P.x, y: P.y }, ...route.map(i => ({ x: N[i].x, y: N[i].y }))];
    this.lineupWps(pts, to, rw, rnd, wps);
    return this.finishDeparture(wps, lay, pushed, to);
  }

  finishDeparture(wps, lay, pushed, to) {
    const path = new GroundPath(this.ap, wps, PHASE.TAXI_OUT);
    path.lay = lay;
    path.pushback = pushed;
    const fin = path.sample(path.dur, {});
    path.takeoff = { lat: fin.lat, lon: fin.lon, hdg: dirHdg(to.dir), alongOffset: (fin.x - to.start.x) * to.dir[0] + (fin.y - to.start.y) * to.dir[1] };
    return path;
  }

  /**
   * Pushback from the stand: tail-first along a smooth curve onto the taxi line, ending at E with
   * the nose along e (the taxi direction). (Power-out stands are handled by departurePath.)
   */
  pushbackWps(stand, E, e, rnd, wps) {
    const hr = norm360(stand.hdg) / R2D;
    const nose = [Math.sin(hr), Math.cos(hr)];
    const dax = E.x - stand.x, day = E.y - stand.y, da = Math.hypot(dax, day);
    const engines = 25 + rnd() * 30;
    // first few metres straight back (keeps the stand heading exact), then a cubic curve whose
    // end tangent is -e (moving tail-first against the taxi direction, nose along e)
    const s0 = clamp(da * 0.15, 2, 6);
    const P0 = { x: stand.x - nose[0] * s0, y: stand.y - nose[1] * s0 };
    const D = Math.hypot(E.x - P0.x, E.y - P0.y);
    const k = clamp(D * 0.45, 3, 60);
    const P1 = { x: P0.x - nose[0] * k, y: P0.y - nose[1] * k };
    const P2 = { x: E.x + e[0] * k, y: E.y + e[1] * k };
    wps.push({ x: stand.x, y: stand.y, phase: PHASE.PUSHBACK, dwell: 4 });
    wps.push({ x: P0.x, y: P0.y, rev: true, phase: PHASE.PUSHBACK });
    const K = Math.max(6, Math.ceil(D / 8));
    for (let j = 1; j <= K; j++) {
      const t = j / K, u = 1 - t;
      const x = u * u * u * P0.x + 3 * u * u * t * P1.x + 3 * u * t * t * P2.x + t * t * t * E.x;
      const y = u * u * u * P0.y + 3 * u * u * t * P1.y + 3 * u * t * t * P2.y + t * t * t * E.y;
      wps.push({ x, y, rev: true, phase: PHASE.PUSHBACK, dwell: j === K ? engines : 0 });
    }
    return true;
  }

  /** route points -> taxi, hold short of the runway, enter, line up on the centreline */
  lineupWps(pts, to, rw, rnd, wps) {
    const along = (p) => (p.x - to.x) * to.dir[0] + (p.y - to.y) * to.dir[1];
    const lat = (p) => Math.abs((p.x - to.x) * -to.dir[1] + (p.y - to.y) * to.dir[0]);
    const holdD = rw.widthM / 2 + 55;
    // the last stretch of the route that is within holdD of the centreline is "on the runway"
    let j = pts.length;
    while (j > 0 && lat(pts[j - 1]) < holdD) j--;
    const holdDwell = 12 + rnd() * 35;
    for (let i = 0; i < j; i++) wps.push({ x: pts[i].x, y: pts[i].y, phase: PHASE.TAXI_OUT });
    if (j > 0 && j < pts.length) {
      const p = pts[j - 1], q = pts[j], lp = lat(p), lq = lat(q);
      const f = clamp((lp - holdD) / ((lp - lq) || 1), 0, 1);
      wps.push({ x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f, phase: PHASE.HOLDING, dwell: holdDwell });
    } else if (wps.length) wps[wps.length - 1].dwell = holdDwell, wps[wps.length - 1].phase = PHASE.HOLDING;
    // runway part: replace the last node with its projection on the centreline, then line up
    const last = pts[pts.length - 1];
    for (let i = j; i < pts.length - 1; i++) wps.push({ x: pts[i].x, y: pts[i].y, phase: PHASE.HOLDING, v: 5 });
    const aC = Math.max(-45, along(last));
    const C = { x: to.x + to.dir[0] * aC, y: to.y + to.dir[1] * aC };
    if (lat(last) > 12 && j < pts.length) wps.push({ x: last.x, y: last.y, phase: PHASE.HOLDING, v: 5 });
    wps.push({ x: C.x, y: C.y, phase: PHASE.HOLDING, v: 5 });
    const aL = aC + 60;
    wps.push({ x: to.x + to.dir[0] * aL, y: to.y + to.dir[1] * aL, phase: PHASE.HOLDING, v: 3.5, dwell: 6 + rnd() * 6 });
  }

  fallbackDeparture(stand, end, rnd) {
    // procedural taxi: straight to the runway start via a point abeam
    const to = this.takeoffPoint(end);
    const hdgRad = norm360(stand.hdg) / R2D;
    const nose = [Math.sin(hdgRad), Math.cos(hdgRad)];
    const side = [-to.dir[1], to.dir[0]];
    const sd = (stand.x - to.x) * side[0] + (stand.y - to.y) * side[1];
    const off = Math.sign(sd || 1) * Math.max(Math.min(Math.abs(sd), 180), end.rw.widthM / 2 + 70);
    const wps = [
      { x: stand.x, y: stand.y, phase: PHASE.PUSHBACK, dwell: 4 },
      { x: stand.x - nose[0] * 45, y: stand.y - nose[1] * 45, rev: true, phase: PHASE.PUSHBACK, dwell: 25 },
      { x: to.x - to.dir[0] * 60 + side[0] * off, y: to.y - to.dir[1] * 60 + side[1] * off, phase: PHASE.TAXI_OUT },
    ];
    this.lineupWps([{ x: to.x + side[0] * off, y: to.y + side[1] * off }, { x: to.x + to.dir[0] * 10, y: to.y + to.dir[1] * 10 }], to, end.rw, rnd, wps);
    const path = new GroundPath(this.ap, wps, PHASE.TAXI_OUT);
    path.lay = this.layout;
    path.pushback = true;
    path.fallback = true;
    const fin = path.sample(path.dur, {});
    path.takeoff = { lat: fin.lat, lon: fin.lon, hdg: dirHdg(to.dir), alongOffset: (fin.x - to.start.x) * to.dir[0] + (fin.y - to.start.y) * to.dir[1] };
    return path;
  }

  arrivalPath(rollout, end, stand, rnd) {
    const lay = this.layout;
    const g = lay.graph;
    const [rx, ry] = toLocal(this.ap.lat, this.ap.lon, rollout.lat, rollout.lon);
    const dir = end.key === "le" ? end.rw.u : [-end.rw.u[0], -end.rw.u[1]];
    const along = n => (n.x - rx) * dir[0] + (n.y - ry) * dir[1];
    const lat = n => Math.abs((n.x - rx) * -dir[1] + (n.y - ry) * dir[0]);
    // remaining runway ahead of the rollout point
    const thr = this.localOfEnd(end, "thr");
    const rwLen = rollout.rwLen ?? end.rw.lenM;
    const left = rwLen - ((rx - thr.x) * dir[0] + (ry - thr.y) * dir[1]);
    const pickExit = (minA) => {
      let exit = -1, best = Infinity;
      g.nodes.forEach((n, i) => {
        if (!n.edges.length || !n.twy || (this.comp && this.comp[i] !== this.mainComp)) return;
        const a = along(n);
        if (a < minA || a > Math.min(1800, left - 20)) return;
        const isJ = n.rwy && lat(n) < 40;
        const ok = isJ || (lat(n) < 180 && lat(n) > 15);
        if (!ok) return;
        const score = a + (isJ ? 0 : 120) + lat(n) * 0.3;
        if (score < best) { best = score; exit = i; }
      });
      return exit;
    };
    let exit = pickExit(70);
    if (exit < 0) exit = pickExit(-30);
    // stand lead-in: join point Q on the nearest taxi line, then nose-first onto the stand
    const hr = norm360(stand.hdg) / R2D;
    const nose = [Math.sin(hr), Math.cos(hr)];
    const Q = exit >= 0 ? this.nearestOnNet(lay, stand.x, stand.y) : null;
    const leadLen = Q ? clamp(Q.d * 0.6, 20, 40) : 40;
    const leadIn = { x: stand.x - nose[0] * leadLen, y: stand.y - nose[1] * leadLen };
    let best = null;
    if (Q) for (const n1 of [Q.u, Q.v]) {
      const A = g.nodes[n1];
      // final sequence after node n1: [Q,] lead-in, stand (Q dropped when the lead-in lies behind it)
      const qd = unit(Q.x - A.x, Q.y - A.y);
      const keepQ = qd && Math.hypot(Q.x - A.x, Q.y - A.y) > 3 && (leadIn.x - Q.x) * qd[0] + (leadIn.y - Q.y) * qd[1] > -0.2 * Math.hypot(leadIn.x - Q.x, leadIn.y - Q.y);
      const seq = keepQ ? [Q, leadIn, stand] : [leadIn, stand];
      const d0 = unit(seq[0].x - A.x, seq[0].y - A.y);
      // leave the runway in the landing direction; no U-turns anywhere, including onto the stand
      const r = routeNoUturn(g, exit, n1, dir, d0);
      if (!r) continue;
      let c = r.cost, px = A.x, py = A.y, pd = d0;
      for (let k = 0; k < seq.length; k++) {
        const nd = k ? unit(seq[k].x - px, seq[k].y - py) : d0;
        if (k && pd && nd) c += sharpTurnCost(pd, nd);
        c += Math.hypot(seq[k].x - px, seq[k].y - py);
        px = seq[k].x; py = seq[k].y; pd = nd || pd;
      }
      if (!best || c < best.c) best = { c, r, keepQ };
    }
    const route = best?.r;
    const wps = [{ x: rx, y: ry, phase: PHASE.LANDING, v: 13 }];
    if (route && route.length) {
      const e = g.nodes[exit];
      const a = Math.max(0, along(e));
      // decelerate on the centreline to abeam the exit, then turn off
      wps.push({ x: rx + dir[0] * a, y: ry + dir[1] * a, phase: PHASE.LANDING, v: 13 });
      route.forEach((i, k) => { if (k || lat(g.nodes[i]) > 3) wps.push({ x: g.nodes[i].x, y: g.nodes[i].y, phase: PHASE.TAXI_IN }); });
      if (best.keepQ) wps.push({ x: Q.x, y: Q.y, phase: PHASE.TAXI_IN });
    } else {
      const side = [-dir[1], dir[0]];
      const sd = Math.sign((stand.x - rx) * side[0] + (stand.y - ry) * side[1]) || 1;
      wps.push({ x: rx + dir[0] * 80, y: ry + dir[1] * 80, phase: PHASE.LANDING, v: 10 });
      wps.push({ x: rx + dir[0] * 160 + side[0] * sd * 60, y: ry + dir[1] * 160 + side[1] * sd * 60, phase: PHASE.TAXI_IN, v: 8 });
      wps.push({ x: rx + dir[0] * 220 + side[0] * sd * 190, y: ry + dir[1] * 220 + side[1] * sd * 190, phase: PHASE.TAXI_IN });
    }
    // final lead-in to the stand (nose first)
    wps.push({ x: leadIn.x, y: leadIn.y, phase: PHASE.TAXI_IN, v: 3 });
    wps.push({ x: stand.x, y: stand.y, phase: PHASE.ARRIVED, v: 1.2 });
    const path = new GroundPath(this.ap, wps, PHASE.TAXI_IN, rollout.v ?? 13, 0);
    path.lay = lay;
    return path;
  }
}

/**
 * Shortest taxi route that avoids U-turns: Dijkstra over (node, previous node) states with a
 * penalty for sharp turns. inDir: direction of travel when entering `from`; outDir: direction
 * the aircraft continues in after `to` (both optional unit vectors).
 */
export function routeNoUturn(g, from, to, inDir, outDir) {
  if (from < 0 || to < 0) return null;
  if (from === to) return Object.assign([from], { cost: 0 });
  const D = directedEdges(g);
  const N = g.nodes, E = D.n;
  // turn penalty between incoming (dx0,dy0) and outgoing (dx1,dy1) directions
  const turnCost = (dx0, dy0, dx1, dy1) => {
    const l0 = Math.hypot(dx0, dy0), l1 = Math.hypot(dx1, dy1);
    if (l0 < 1e-6 || l1 < 1e-6) return 0;
    const c = (dx0 * dx1 + dy0 * dy1) / (l0 * l1);
    return c < -0.5 ? 50000 : c < 0.17 ? 40 * (0.17 - c) : 0; // >120 deg: (almost) forbidden; >80 deg: small cost
  };
  // states: directed edge id k (standing at D.to[k], arrived from D.from[k]); E = virtual start
  const dist = D.dist, prev = D.prev;
  dist.fill(Infinity); prev.fill(-1);
  const hd = [], hk = [];
  const push = (d, k) => {
    hd.push(d); hk.push(k);
    let i = hd.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hd[p] <= hd[i]) break;
      [hd[p], hd[i]] = [hd[i], hd[p]]; [hk[p], hk[i]] = [hk[i], hk[p]]; i = p;
    }
  };
  const pop = () => {
    const d = hd[0], k = hk[0];
    const ld = hd.pop(), lk = hk.pop();
    if (hd.length) {
      hd[0] = ld; hk[0] = lk;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < hd.length && hd[l] < hd[m]) m = l;
        if (r < hd.length && hd[r] < hd[m]) m = r;
        if (m === i) break;
        [hd[m], hd[i]] = [hd[i], hd[m]]; [hk[m], hk[i]] = [hk[i], hk[m]]; i = m;
      }
    }
    popD = d;
    return k;
  };
  let popD = 0;
  dist[E] = 0;
  push(0, E);
  let best = Infinity, bestK = -1;
  while (hd.length) {
    const k = pop(), d = popD;
    if (d >= best) break;
    if (d > dist[k]) continue;
    const u = k === E ? from : D.to[k], p = k === E ? -1 : D.from[k];
    const a = N[u];
    const ix = p >= 0 ? a.x - N[p].x : inDir ? inDir[0] : 0, iy = p >= 0 ? a.y - N[p].y : inDir ? inDir[1] : 0;
    if (u === to) {
      const tot = d + (outDir ? turnCost(ix, iy, outDir[0], outDir[1]) : 0);
      if (tot < best) { best = tot; bestK = k; }
      continue;
    }
    for (let j = D.off[u], j1 = D.off[u + 1]; j < j1; j++) {
      const v = D.to[j];
      if (v === p) continue;
      const b = N[v];
      const nd = d + D.cost[j] + turnCost(ix, iy, b.x - a.x, b.y - a.y);
      if (nd < dist[j]) { dist[j] = nd; prev[j] = k; push(nd, j); }
    }
  }
  if (bestK < 0) return null;
  const path = [to];
  for (let k = bestK; k !== E && k >= 0; k = prev[k]) path.push(D.from[k]);
  path.reverse();
  path.cost = best;
  return path;
}

/** CSR directed-edge arrays for a taxi graph (cached; graphs are static once built) */
const DE = new WeakMap();
function directedEdges(g) {
  let D = DE.get(g);
  if (D && D.nodes === g.nodes.length) return D;
  const N = g.nodes, off = new Int32Array(N.length + 1);
  for (let i = 0; i < N.length; i++) off[i + 1] = off[i] + N[i].edges.length;
  const n = off[N.length], from = new Int32Array(n), to = new Int32Array(n), cost = new Float64Array(n);
  for (let i = 0; i < N.length; i++) N[i].edges.forEach((e, k) => { from[off[i] + k] = i; to[off[i] + k] = e.to; cost[off[i] + k] = e.cost; });
  D = { nodes: N.length, n, off, from, to, cost, dist: new Float64Array(n + 1), prev: new Int32Array(n + 1) };
  DE.set(g, D);
  return D;
}

const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-6 ? [x / l, y / l] : null; };
/** cost of a turn between two unit directions: U-turns (>120 deg) almost forbidden */
const sharpTurnCost = (a, b) => { const c = a[0] * b[0] + a[1] * b[1]; return c < -0.5 ? 5000 : c < 0.17 ? 40 * (0.17 - c) : 0; };
const dirHdg = d => norm360(Math.atan2(d[0], d[1]) * R2D);

/** connected-component id per graph node (-1 for isolated nodes) */
function componentIds(g) {
  const N = g.nodes.length, comp = new Int32Array(N).fill(-1);
  let c = 0;
  for (let i = 0; i < N; i++) {
    if (comp[i] >= 0 || !g.nodes[i].edges.length) continue;
    const stack = [i];
    comp[i] = c;
    while (stack.length) for (const e of g.nodes[stack.pop()].edges) if (comp[e.to] < 0) { comp[e.to] = c; stack.push(e.to); }
    c++;
  }
  return comp;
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
