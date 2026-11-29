#!/usr/bin/env node
// Flight-simulation test harness (plain Node, no Cesium).
//   node scripts/test-sim.mjs            full run
//   node scripts/test-sim.mjs --quick    fewer flights, shorter time-lapse
//   node scripts/test-sim.mjs --verbose  print every issue
//
// Builds many simulated flights (EGLL on its cached OSM layout + a spread of procedural airports,
// both wind directions, arrivals from every compass sector, short/long/antimeridian routes),
// samples each through its whole life and checks continuity, runway alignment, glideslope,
// touchdown, rollout, taxi-network adherence, pushback, stand arrival, runway slot spacing,
// stand conflicts in a time-lapse of the focused-airport ops, and planning performance.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AirportDB } from "../src/data/airports.js";
import { buildLayout } from "../src/airport/layout.js";
import { SimWorld } from "../src/sim/simWorld.js";
import { PHASE, PHASE_NAMES, PERF, planArrival, sampleArr } from "../src/sim/planner.js";
import { dist, bearing, toLocal, angDiff, norm360, FT, destination } from "../src/core/geo.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = new Set(process.argv.slice(2));
const QUICK = ARGS.has("--quick"), VERBOSE = ARGS.has("--verbose");
// --only=flights,sweep,timelapse,perf  (comma list) runs a subset of the sections
const ONLY = (process.argv.find(a => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean);
const TRACE = (process.argv.find(a => a.startsWith("--trace=")) || "").slice(8); // callsign: dump its ground paths
const RUN = k => !ONLY.length || ONLY.includes(k);

// ------------------------------------------------------------------ thresholds
const TH = {
  jumpFactor: 1.5, jumpSlack: 0.3,      // position step must be <= 1.5 * v * dt + slack (m)
  accel: 4.5,                            // |dv/dt| m/s^2
  hdgRateGnd: 20, hdgRateAir: 4,         // deg/s
  pitchRate: 5, rollRate: 10,            // deg/s
  pitch: [-6, 20], roll: [-35, 35],
  toLateral: 5, toHdg: 2,                // takeoff alignment
  tdMin: 200, tdMax: 700, tdLateral: 5,  // touchdown zone (m past threshold)
  finalLateral: 30, finalHdg: 3,         // established on final (x in [-8 km, -0.3 km])
  glideErr: 35,                          // m, vs 3 deg path crossing threshold at 15 m (x in [-10 km, -0.6 km])
  rollLateral: 5,
  exitMargin: 60,                        // must leave the runway this many m before its far end
  offNet: 25,                            // m from taxi network centrelines (excl. stand areas); fillets of up to 45 m radius cut corners
  standPos: 1.0, standHdg: 3,
  slotGap: 80,                           // s between ops on one runway
  arrDurMax: 2400,                       // s for the arrival segment (entry gate -> rollout end)
  frameBudgetMs: 12,                     // max SimWorld.update() time per frame while spawning
};

// ------------------------------------------------------------------ setup
const db = new AirportDB(JSON.parse(fs.readFileSync(path.join(ROOT, "public/data/airports.json"), "utf8")));
const layouts = new Map();
for (const icao of ["EGLL", "EGWU"]) {
  const f = path.join(ROOT, "data/cache/osm", `${icao}.json`);
  if (!fs.existsSync(f)) continue;
  const ap = db.get(icao);
  const lay = buildLayout(ap, JSON.parse(fs.readFileSync(f, "utf8")));
  if (lay.usableForSim) layouts.set(icao, lay);
  console.log(`layout ${icao}: OSM stands=${lay.stands.length} nodes=${lay.graph.nodes.length} usableForSim=${lay.usableForSim}`);
}
const layoutStore = { get: icao => layouts.get(icao) || null };
const heights = { toMslFt: h => h / FT };
const A = code => { const a = db.get(code); if (!a) throw new Error(`no airport ${code}`); return a; };

// ------------------------------------------------------------------ result bookkeeping
const fails = [];
const warns = [];
const stats = new Map(); // key -> {max, label, n, sum}
function stat(key, v, label) {
  if (!Number.isFinite(v)) return;
  let s = stats.get(key);
  if (!s) stats.set(key, (s = { max: -Infinity, min: Infinity, label: "", minLabel: "", n: 0, sum: 0 }));
  if (v > s.max) { s.max = v; s.label = label; }
  if (v < s.min) { s.min = v; s.minLabel = label; }
  s.n++; s.sum += v;
}
function fail(label, msg) { fails.push(`${label}: ${msg}`); }
function warn(label, msg) { warns.push(`${label}: ${msg}`); }
const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : String(v));

// ------------------------------------------------------------------ geometry helpers
/** runway frame: x along from (lat0,lon0) toward (lat1,lon1), y to the left (m) */
function frame(lat0, lon0, lat1, lon1) {
  const [E1, N1] = toLocal(lat0, lon0, lat1, lon1);
  const L = Math.hypot(E1, N1), ux = E1 / L, uy = N1 / L;
  return {
    len: dist(lat0, lon0, lat1, lon1), hdg: bearing(lat0, lon0, lat1, lon1),
    xy(lat, lon) { const [E, N] = toLocal(lat0, lon0, lat, lon); return [E * ux + N * uy, -E * uy + N * ux]; },
  };
}

/** spatial index of taxi-graph edges + runway centrelines in airport-local metres */
class NetIndex {
  constructor(lay, ap) {
    this.cell = 50; this.grid = new Map();
    const segs = [];
    const g = lay.graph;
    g.nodes.forEach((n, i) => { for (const e of n.edges) if (e.to > i) segs.push([n.x, n.y, g.nodes[e.to].x, g.nodes[e.to].y]); });
    for (const rw of ap.runways) segs.push([rw.a[0], rw.a[1], rw.b[0], rw.b[1]]);
    for (const s of segs) {
      const c = this.cell;
      const x0 = Math.floor(Math.min(s[0], s[2]) / c), x1 = Math.floor(Math.max(s[0], s[2]) / c);
      const y0 = Math.floor(Math.min(s[1], s[3]) / c), y1 = Math.floor(Math.max(s[1], s[3]) / c);
      for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) {
        // keep only cells the segment actually passes near
        const cx = (i + 0.5) * c, cy = (j + 0.5) * c;
        if (segDist(cx, cy, s) > c) continue;
        const k = `${i}:${j}`;
        if (!this.grid.has(k)) this.grid.set(k, []);
        this.grid.get(k).push(s);
      }
    }
  }
  dist(x, y) {
    const c = this.cell, ci = Math.floor(x / c), cj = Math.floor(y / c);
    let best = Infinity;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const l = this.grid.get(`${ci + i}:${cj + j}`);
      if (l) for (const s of l) best = Math.min(best, segDist(x, y, s));
    }
    return best;
  }
}
function segDist(x, y, s) {
  const dx = s[2] - s[0], dy = s[3] - s[1], L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((x - s[0]) * dx + (y - s[1]) * dy) / L2)) : 0;
  return Math.hypot(x - s[0] - dx * t, y - s[1] - dy * t);
}
const netCache = new Map();
function netFor(lay, ap) { let n = netCache.get(lay); if (!n) netCache.set(lay, (n = new NetIndex(lay, ap))); return n; }

const isGroundPhase = p => p <= PHASE.HOLDING || p >= PHASE.TAXI_IN;

// ------------------------------------------------------------------ per-flight analysis
const KEYS = ["lat", "lon", "h", "hdg", "pitch", "roll", "gs", "vs"];

function analyse(world, f, tag) {
  const label = `${tag} ${f.meta.cs} ${f.origin.icao}->${f.dest.icao} ${f.type}(${f.category}) dep ${f.depEnd.ident} arr ${f.arrEnd.ident}`;
  f.ensureGroundIn();
  if (TRACE && f.meta.cs === TRACE) dumpFlight(f, tag);
  const oOps = world.ops.get(f.origin), dOps = world.ops.get(f.dest);
  const B = [
    ["stand>push", f.tPush], ["taxi>takeoff", f.tTakeoff], ["dep>cruise", f.tCruise],
    ["cruise>arr", f.tArr], ["arr>taxiin", f.tRoll], ["taxiin>stand", f.tParked],
  ];
  for (let i = 1; i < B.length; i++) if (!(B[i][1] >= B[i - 1][1])) fail(label, `timeline not monotonic at ${B[i][0]}`);
  if (!Number.isFinite(f.tParked)) { fail(label, "tParked not finite"); return; }

  // ---------- sample times
  const T = [];
  const push = (a, b, dt) => { for (let t = a; t < b; t += dt) T.push(t); };
  push(f.tPush - 4, f.tCruise + 10, 0.5);
  push(f.tCruise + 10, f.tArr - 10, 1);
  push(f.tArr - 10, f.tParked + 4, 0.5);
  for (const [, b] of B) push(b - 1, b + 1, 0.05);
  T.sort((a, b) => a - b);
  for (let i = T.length - 1; i > 0; i--) if (T[i] - T[i - 1] < 0.02) T.splice(i, 1);

  const depNet = netFor(f.groundOut.lay || oOps.layout, f.origin);
  const arrNet = netFor(f.groundIn.lay || dOps.layout, f.dest);
  const standOutLL = toLL(f.origin, f.standOut), standInLL = toLL(f.dest, f.standIn);
  // stand area = the stand plus its connection to the nearest taxi line (lead-in / pushback)
  const rOut = Math.max(60, depNet.dist(f.standOut.x, f.standOut.y) + 45), rIn = Math.max(60, arrNet.dist(f.standIn.x, f.standIn.y) + 45);

  let p = null, lastPh = -1, offNetMax = 0, offNetN = 0, nGround = 0, phaseBack = 0;
  const bJump = B.map(() => 0);
  let maxJumpRatio = 0, maxAcc = 0, maxHdgG = 0, maxHdgA = 0, maxPitchR = 0, maxRollR = 0, pitchMin = 99, pitchMax = -99, rollAbs = 0;
  let pushWrong = 0, pushN = 0, taxiWrong = 0, nanN = 0, jumps = 0, accN = 0, hdgN = 0, attN = 0;
  let worstJump = "", worstHdg = "", offWhere = "", noseWhere = "";
  const c = {};
  for (const t of T) {
    f.sample(t * 1000, c);
    const ph = c.phaseCode;
    if (KEYS.some(k => !Number.isFinite(c[k]))) { if (nanN++ < 3) fail(label, `NaN at t=${fmt(t - f.tPush)}s phase ${PHASE_NAMES[ph]}: ${KEYS.map(k => `${k}=${c[k]}`).join(" ")}`); continue; }
    if (ph < lastPh && !(lastPh === PHASE.DESCENT && ph === PHASE.CLIMB)) phaseBack++;
    lastPh = Math.max(lastPh, ph);
    if (c.pitch < pitchMin) pitchMin = c.pitch;
    if (c.pitch > pitchMax) pitchMax = c.pitch;
    rollAbs = Math.max(rollAbs, Math.abs(c.roll));

    // taxi-network adherence (ground phases, away from the stand areas)
    if (c.gnd && (ph === PHASE.TAXI_OUT || ph === PHASE.HOLDING || ph === PHASE.TAXI_IN || (ph === PHASE.LANDING && t >= f.tRoll))) {
      const atO = ph <= PHASE.HOLDING;
      const ap = atO ? f.origin : f.dest, st = atO ? standOutLL : standInLL;
      if (dist(c.lat, c.lon, st[0], st[1]) > (atO ? rOut : rIn)) {
        const [x, y] = toLocal(ap.lat, ap.lon, c.lat, c.lon);
        const d = (atO ? depNet : arrNet).dist(x, y);
        nGround++;
        if (d > offNetMax) offNetMax = d;
        if (d > TH.offNet) { offNetN++; if (d >= offNetMax) offWhere = `${PHASE_NAMES[ph]} t+${fmt(t - f.tPush)} local(${fmt(x, 0)},${fmt(y, 0)}) gs=${fmt(c.gs)}`; }
      }
    }

    if (p) {
      const dt = t - p.t;
      if (dt <= 0) { copy(p, c, t); continue; }
      const d = dist(p.lat, p.lon, c.lat, c.lon);
      const vmax = Math.max(p.gs, c.gs);
      const ratio = d / (vmax * dt + TH.jumpSlack);
      if (ratio > maxJumpRatio) { maxJumpRatio = ratio; worstJump = `${fmt(d, 2)}m in ${fmt(dt, 2)}s @${PHASE_NAMES[ph]} t+${fmt(t - f.tPush, 1)} v=${fmt(vmax)}`; }
      if (d > TH.jumpFactor * vmax * dt + TH.jumpSlack) { if (jumps++ < 3) fail(label, `position jump ${fmt(d, 2)} m in ${fmt(dt, 2)} s (v=${fmt(vmax)}) at ${PHASE_NAMES[p.ph]}->${PHASE_NAMES[ph]} t+${fmt(t - f.tPush)}s`); }
      const dh = Math.abs(c.h - p.h);
      if (dh > TH.jumpFactor * Math.max(Math.abs(p.vs), Math.abs(c.vs), 0.5) * dt + TH.jumpSlack) { if (jumps++ < 3) fail(label, `altitude jump ${fmt(dh, 2)} m in ${fmt(dt, 2)} s at ${PHASE_NAMES[ph]} t+${fmt(t - f.tPush)}`); }
      B.forEach(([, b], i) => { if (p.t < b && t >= b) bJump[i] = Math.max(bJump[i], d / (vmax * dt + TH.jumpSlack)); });
      if (dt >= 0.2) {
        const acc = Math.abs(c.gs - p.gs) / dt;
        maxAcc = Math.max(maxAcc, acc);
        if (acc > TH.accel && accN++ < 2) fail(label, `speed step ${fmt(p.gs)}->${fmt(c.gs)} m/s in ${fmt(dt, 2)} s at ${PHASE_NAMES[p.ph]}->${PHASE_NAMES[ph]}`);
      }
      const hr = dt >= 0.04 ? Math.abs(angDiff(p.hdg, c.hdg)) / dt : 0;
      const gnd = c.gnd && p.gnd;
      if (gnd) { if (hr > maxHdgG) { maxHdgG = hr; worstHdg = `${fmt(p.hdg)}->${fmt(c.hdg)} in ${fmt(dt, 2)}s @${PHASE_NAMES[ph]} v=${fmt(c.gs)}`; } }
      else maxHdgA = Math.max(maxHdgA, hr);
      if (hr > (gnd ? TH.hdgRateGnd : TH.hdgRateAir) && dt >= 0.04 && hdgN++ < 2) fail(label, `heading rate ${fmt(hr)} deg/s (${fmt(p.hdg)}->${fmt(c.hdg)}) at ${PHASE_NAMES[p.ph]}->${PHASE_NAMES[ph]} gs=${fmt(c.gs)} t+${fmt(t - f.tPush)}`);
      const pr = dt >= 0.04 ? Math.abs(c.pitch - p.pitch) / dt : 0, rr = dt >= 0.04 ? Math.abs(c.roll - p.roll) / dt : 0;
      maxPitchR = Math.max(maxPitchR, pr); maxRollR = Math.max(maxRollR, rr);
      if ((pr > TH.pitchRate || rr > TH.rollRate) && dt >= 0.2 && attN++ < 2) fail(label, `attitude rate pitch ${fmt(pr)} roll ${fmt(rr)} deg/s at ${PHASE_NAMES[p.ph]}->${PHASE_NAMES[ph]}`);
      // pushback tail-first, taxi nose-first
      if (d > 0.04 && c.gnd) {
        const mv = bearing(p.lat, p.lon, c.lat, c.lon);
        if (ph === PHASE.PUSHBACK) { pushN++; if (Math.abs(angDiff(mv, norm360(c.hdg + 180))) > 35) pushWrong++; }
        else if (ph === PHASE.TAXI_OUT || ph === PHASE.TAXI_IN) { const e = Math.abs(angDiff(mv, c.hdg)); if (e > 35) { taxiWrong++; noseWhere = `${fmt(e)} deg off @${PHASE_NAMES[ph]} t+${fmt(t - f.tPush)} gs=${fmt(c.gs, 2)} d=${fmt(d, 2)}`; } }
      }
    }
    p = copy(p || {}, c, t);
  }
  if (pitchMin < TH.pitch[0] || pitchMax > TH.pitch[1]) fail(label, `pitch range ${fmt(pitchMin)}..${fmt(pitchMax)}`);
  if (rollAbs > TH.roll[1]) fail(label, `roll ${fmt(rollAbs)}`);
  if (phaseBack) warn(label, `phase went backwards ${phaseBack}x`);
  if (pushN === 0 && f.groundOut.pushback !== false) fail(label, "no pushback movement");
  if (pushWrong) fail(label, `pushback not tail-first in ${pushWrong}/${pushN} samples`);
  if (taxiWrong > 2) fail(label, `taxi not nose-first in ${taxiWrong} samples (${noseWhere})`);
  if (offNetN) fail(label, `off taxi network > ${TH.offNet} m in ${offNetN}/${nGround} samples (max ${fmt(offNetMax)} m at ${offWhere})`);
  stat("jump ratio d/(v*dt) max", maxJumpRatio, `${label} ${worstJump}`);
  B.forEach(([n], i) => stat(`boundary ${n} jump ratio`, bJump[i], label));
  stat("accel max (m/s2)", maxAcc, label);
  stat("hdg rate ground max (deg/s)", maxHdgG, `${label} ${worstHdg}`);
  stat("hdg rate air max (deg/s)", maxHdgA, label);
  stat("pitch rate max (deg/s)", maxPitchR, label);
  stat("roll rate max (deg/s)", maxRollR, label);
  stat("off-network max (m)", offNetMax, label);
  stat("pitch min", pitchMin, label); stat("pitch max", pitchMax, label); stat("|roll| max", rollAbs, label);

  // ---------- takeoff
  const de = f.depEnd;
  const fr = frame(de.startLat, de.startLon, de.farLat, de.farLon);
  f.sample(f.tTakeoff * 1000 + 1, c);
  const [x0, y0] = fr.xy(c.lat, c.lon);
  const h0 = Math.abs(angDiff(c.hdg, fr.hdg));
  stat("takeoff start lateral (m)", Math.abs(y0), label);
  stat("takeoff start hdg err (deg)", h0, label);
  if (Math.abs(y0) > TH.toLateral || h0 > TH.toHdg) fail(label, `takeoff not lined up: lateral ${fmt(y0)} m hdg err ${fmt(h0)}`);
  if (x0 < 0 || x0 > fr.len * 0.25) fail(label, `takeoff start ${fmt(x0)} m along runway (len ${fmt(fr.len, 0)})`);
  let tLo = null, xLo = 0, yMaxRoll = 0;
  for (let t = f.tTakeoff; t < f.tCruise; t += 0.25) {
    f.sample(t * 1000, c);
    const [x, y] = fr.xy(c.lat, c.lon);
    if (c.h > 0.3) { tLo = t; xLo = x; break; }
    yMaxRoll = Math.max(yMaxRoll, Math.abs(y));
  }
  if (tLo == null) fail(label, "never lifted off");
  else {
    stat("liftoff along runway (frac of length)", xLo / fr.len, label);
    stat("takeoff roll lateral max (m)", yMaxRoll, label);
    if (xLo > fr.len) fail(label, `lift-off ${fmt(xLo, 0)} m beyond runway length ${fmt(fr.len, 0)}`);
    if (yMaxRoll > TH.toLateral) fail(label, `takeoff roll lateral ${fmt(yMaxRoll)} m`);
    f.sample((tLo + 60) * 1000, c);
    stat("height 60 s after liftoff (m)", c.h, label);
    if (c.h < 150) fail(label, `poor climb: ${fmt(c.h)} m 60 s after lift-off`);
  }
  let sink = 0;
  for (let t = f.tTakeoff; t < f.tCruise; t += 1) { f.sample(t * 1000, c); sink = Math.min(sink, c.vs); }
  if (sink < -0.5) fail(label, `descends during departure (vs ${fmt(sink)})`);

  // ---------- arrival
  const ae = f.arrEnd;
  const fa = frame(ae.thrLat, ae.thrLon, ae.farLat, ae.farLon);
  const width = ae.rw.widthM;
  let tTd = null, xTd = 0, yTd = 0, sinkTd = 0, glideMax = 0, finLat = 0, finHdg = 0, finN = 0, rollLat = 0, maxR = 0, track = 0;
  let prev = null;
  for (let t = f.tArr; t <= f.tRoll; t += 0.5) {
    f.sample(t * 1000, c);
    const [x, y] = fa.xy(c.lat, c.lon);
    maxR = Math.max(maxR, dist(c.lat, c.lon, f.dest.lat, f.dest.lon));
    if (prev) track += dist(prev[0], prev[1], c.lat, c.lon);
    prev = [c.lat, c.lon];
    if (tTd == null) {
      if (x > -10000 && x < -600 && Math.abs(y) < 1500 && c.phaseCode === PHASE.FINAL) glideMax = Math.max(glideMax, Math.abs(c.h - (15 + -x * Math.tan(3 * Math.PI / 180))));
      if (x > -8000 && x < -300 && Math.abs(y) < 1500) { finN++; finLat = Math.max(finLat, Math.abs(y)); finHdg = Math.max(finHdg, Math.abs(angDiff(c.hdg, fa.hdg))); }
      if (c.h <= 0.01 && t > f.tArr + 5) { tTd = t; xTd = x; yTd = y; }
      else sinkTd = c.vs;
    } else rollLat = Math.max(rollLat, Math.abs(y));
  }
  stat("arrival duration (s)", f.arr.dur, label);
  stat("arrival max radius from airport (km)", maxR / 1000, label);
  stat("arrival track / gate distance", track / Math.max(1, dist(f.arr.s[1], f.arr.s[2], f.dest.lat, f.dest.lon)), label);
  if (f.arr.dur > TH.arrDurMax) fail(label, `arrival took ${fmt(f.arr.dur, 0)} s (circling?)`);
  if (f.arr.landed === false) fail(label, "arrival integration never landed");
  if (tTd == null) fail(label, "no touchdown found");
  else {
    stat("touchdown along (m past thr)", xTd, label);
    stat("touchdown lateral (m)", Math.abs(yTd), label);
    stat("touchdown sink rate (m/s)", -sinkTd, label);
    stat("glideslope err max (m)", glideMax, label);
    stat("final lateral max (m)", finLat, label);
    stat("final hdg err max (deg)", finHdg, label);
    stat("rollout lateral max (m)", rollLat, label);
    if (xTd < TH.tdMin || xTd > TH.tdMax) fail(label, `touchdown ${fmt(xTd, 0)} m past threshold`);
    if (Math.abs(yTd) > TH.tdLateral) fail(label, `touchdown lateral ${fmt(yTd)} m`);
    if (-sinkTd > 3) fail(label, `hard landing ${fmt(-sinkTd)} m/s`);
    if (!finN) fail(label, "never established on final");
    if (finLat > TH.finalLateral || finHdg > TH.finalHdg) fail(label, `final not aligned: lateral ${fmt(finLat)} m hdg ${fmt(finHdg)}`);
    if (glideMax > TH.glideErr) fail(label, `glideslope error ${fmt(glideMax)} m`);
    if (rollLat > TH.rollLateral) fail(label, `rollout lateral ${fmt(rollLat)} m`);
  }
  // runway exit before the far end
  let xMaxOnRw = -Infinity;
  for (let t = f.tRoll - 30; t < f.tParked; t += 0.5) {
    f.sample(t * 1000, c);
    const [x, y] = fa.xy(c.lat, c.lon);
    if (Math.abs(y) < width / 2 + 5 && x > 0) xMaxOnRw = Math.max(xMaxOnRw, x);
    else if (t > f.tRoll) break;
  }
  stat("runway remaining at exit (m)", fa.len - xMaxOnRw, label);
  if (xMaxOnRw > fa.len - TH.exitMargin) fail(label, `rolled to ${fmt(xMaxOnRw, 0)} m of ${fmt(fa.len, 0)} m runway before exiting`);

  // ---------- stands
  f.sample((f.tPush - 1) * 1000, c);
  checkStand(label, "out", c, standOutLL, f.standOut);
  f.sample((f.tParked + 1) * 1000, c);
  checkStand(label, "in", c, standInLL, f.standIn);
  stat("taxi-out duration (s)", f.tTakeoff - f.tPush, label);
  stat("taxi-in duration (s)", f.tParked - f.tRoll, label);
  return label;
}
function dumpFlight(f, tag) {
  const at = process.argv.find(a => a.startsWith("--at="));
  if (at) {
    const t0 = f.tPush + +at.slice(5), o = {};
    console.log(`--- samples ${tag} ${f.meta.cs} around t+${at.slice(5)} (tCruise+${fmt(f.tCruise - f.tPush)} tArr+${fmt(f.tArr - f.tPush)} tRoll+${fmt(f.tRoll - f.tPush)})`);
    for (let t = t0 - 4; t <= t0 + 4; t += 0.5) { f.sample(t * 1000, o); console.log(`   t+${fmt(t - f.tPush, 1)} ${o.phase} h=${fmt(o.h, 2)} vs=${fmt(o.vs, 2)} gs=${fmt(o.gs, 2)} hdg=${fmt(o.hdg, 1)} pitch=${fmt(o.pitch, 2)} lat=${o.lat.toFixed(6)} lon=${o.lon.toFixed(6)}`); }
    return;
  }
  console.log(`--- trace ${tag} ${f.meta.cs} standOut ${f.standOut.ref} (${fmt(f.standOut.x)},${fmt(f.standOut.y)}) hdg ${fmt(f.standOut.hdg)} standIn ${f.standIn.ref} (${fmt(f.standIn.x)},${fmt(f.standIn.y)}) hdg ${fmt(f.standIn.hdg)}`);
  for (const [name, g] of [["out", f.groundOut], ["in", f.groundIn]]) {
    console.log(`  ${name}: n=${g.n} dur=${fmt(g.dur)}`);
    for (let i = 0; i < g.n; i++) console.log(`   ${i} x=${fmt(g.x[i])} y=${fmt(g.y[i])} s=${fmt(g.s[i])} hdg=${fmt(g.hdg[i])} v=${fmt(g.v[i], 2)} tIn=${fmt(g.tIn[i])} tOut=${fmt(g.tOut[i])} rev=${g.rev[i]} ph=${g.phase[i]}`);
  }
}
function checkStand(label, which, c, ll, stand) {
  const d = dist(c.lat, c.lon, ll[0], ll[1]), h = Math.abs(angDiff(c.hdg, stand.hdg));
  stat(`stand-${which} pos err (m)`, d, label);
  stat(`stand-${which} hdg err (deg)`, h, label);
  if (d > TH.standPos || h > TH.standHdg) fail(label, `stand ${which} ${stand.ref}: pos err ${fmt(d, 2)} m hdg err ${fmt(h)}`);
}
function copy(p, c, t) { for (const k of KEYS) p[k] = c[k]; p.t = t; p.ph = c.phaseCode; p.gnd = c.gnd; return p; }
function toLL(ap, s) { const lat = ap.lat + (s.y / 6371008.8) * 180 / Math.PI; const lon = ap.lon + (s.x / (6371008.8 * Math.cos(ap.lat * Math.PI / 180))) * 180 / Math.PI; return [lat, ((lon + 540) % 360) - 180]; }

// ------------------------------------------------------------------ slot spacing
function checkSlots(world, flights, tag) {
  const ev = new Map();
  const addEv = (ap, end, t, what, f) => { const k = `${ap.icao} ${end.rw.le}/${end.rw.he}`; if (!ev.has(k)) ev.set(k, []); ev.get(k).push({ t, what, f }); };
  for (const f of flights) {
    addEv(f.origin, f.depEnd, f.tTakeoff, "dep", f);
    addEv(f.dest, f.arrEnd, f.tArr + (f.arr.tTouch ?? f.arr.dur), "arr", f);
  }
  let minGap = Infinity, bad = 0, n = 0;
  for (const [k, l] of ev) {
    l.sort((a, b) => a.t - b.t);
    for (let i = 1; i < l.length; i++) {
      const g = l[i].t - l[i - 1].t; n++;
      if (g < minGap) minGap = g;
      if (g < TH.slotGap) { bad++; if (bad <= 5) fail(`${tag} slots ${k}`, `${l[i - 1].what} ${l[i - 1].f.meta.cs} and ${l[i].what} ${l[i].f.meta.cs} only ${fmt(g)} s apart`); }
    }
  }
  stat(`slot min gap (s)`, minGap, tag);
  console.log(`  [${tag}] runway ops: ${n + ev.size} on ${ev.size} runways, min gap ${fmt(minGap)} s, violations ${bad}`);
}

// ------------------------------------------------------------------ scenarios
function sectorAirports(dest, n = 8, minD = 380e3, maxD = 3000e3) {
  const out = [];
  for (let k = 0; k < n; k++) {
    const want = (k * 360) / n;
    let best = null, bs = Infinity;
    for (const ap of [...db.large, ...db.medium]) {
      if (ap === dest || !ap.mainRunway || ap.mainRunway.lenM < 1800) continue;
      const d = dist(dest.lat, dest.lon, ap.lat, ap.lon);
      if (d < minD || d > maxD) continue;
      const da = Math.abs(angDiff(bearing(dest.lat, dest.lon, ap.lat, ap.lon), want));
      if (da > 360 / n / 2) continue;
      const s = da * 20000 + d * 0.02 + (ap.size === 3 ? 0 : 2e5);
      if (s < bs) { bs = s; best = ap; }
    }
    if (best && !out.includes(best)) out.push(best);
  }
  return out;
}

const TYPES = ["A320", "B738", "A21N", "B77W", "A388", "B789", "E75L", "AT76", "CRJ9", "A359", "B744", "DH8D", "E195", "B38M"];
function buildScenario(world, tag, windFlip) {
  const T0 = Date.now() / 1000 + 4 * 3600;
  const plans = []; // [origin, dest, mode, t]
  const egll = A("EGLL");
  const egllDeps = ["KJFK", "EGPH", "LFPG", "OMDB", "VHHH", "KLAX", "EIDW", "EKCH", "LEMD", "BIKF", "LIRF", "EHAM", "LOWW", "EGCC", "WSSS", "FAOR"];
  egllDeps.slice(0, QUICK ? 6 : 99).forEach((d, i) => plans.push([egll, A(d), "takeoffAt", T0 + i * 30]));
  const egllArr = ["LFPG", "EIDW", "EKCH", "BIKF", "LEMD", "EGPH", "KJFK", "OMDB", "LOWW", "EHAM", "LSZH", "EGCC"];
  egllArr.slice(0, QUICK ? 6 : 99).forEach((o, i) => plans.push([A(o), egll, "landAt", T0 + 1800 + i * 40]));
  const pairs = [
    ["KJFK", "KLAX"], ["KDEN", "KORD"], ["RJTT", "YSSY"], ["YSSY", "NZAA"], ["VHHH", "WSSS"], ["OMDB", "FAOR"],
    ["EDDF", "LEMD"], ["SBGR", "FAOR"], ["EHAM", "LSZH"], ["KSFO", "PHNL"], ["NFFN", "PHNL"], ["UHMA", "PANC"],
    ["NZAA", "KLAX"], ["RJAA", "PANC"], ["PMDY", "PHNL"], ["EGWU", "EGPH"], ["EGPH", "EGWU"], ["CYYZ", "KORD"],
    ["LIRF", "LOWW"], ["EHAM", "EGLL"], ["NZCH", "NZAA"], ["PANC", "RJAA"],
  ];
  pairs.slice(0, QUICK ? 8 : 99).forEach(([o, d], i) => plans.push([A(o), A(d), "takeoffAt", T0 + 300 + i * 17]));
  const dests = QUICK ? ["KDEN", "YSSY"] : ["KDEN", "YSSY", "LOWW", "NZCH", "BIKF", "EGLL", "PHNL", "FAOR"];
  for (const dc of dests) {
    const d = A(dc);
    sectorAirports(d).forEach((o, i) => plans.push([o, d, "landAt", T0 + 5400 + i * 95]));
  }
  if (windFlip) {
    const aps = new Set(plans.flatMap(p => [p[0], p[1]]));
    for (const ap of aps) { const o = world.ops.get(ap); o.setWind(norm360(o.wind.dir + 180), Math.max(8, o.wind.spd), "test"); }
  }
  const flights = [];
  let ti = 0;
  for (const [o, d, mode, t] of plans) {
    const spec = world.makeSpec(o, d, { [mode]: t });
    spec.type = TYPES[ti++ % TYPES.length];
    const t0 = performance.now();
    const f = world.add(spec);
    stat("plan time per flight (ms)", performance.now() - t0, `${tag} ${o.icao}->${d.icao}`);
    if (!f) { fail(`${tag} ${o.icao}->${d.icao}`, "flight failed to plan"); continue; }
    flights.push(f);
  }
  return flights;
}

// ------------------------------------------------------------------ arrival pattern sweep (planner level)
/** arrivals from every bearing / distance / entry heading into several runway ends */
function patternSweep() {
  const ends = [["KDEN", 0], ["EGLL", 1], ["YSSY", 0], ["NZCH", 1], ["LOWW", 0], ["BIKF", 1]].map(([c, k]) => { const ap = A(c); return { ap, end: ap.mainRunway.ends[k] }; });
  const cats = QUICK ? ["narrow", "heavy"] : ["narrow", "heavy", "turboprop", "regional"];
  let n = 0, bad = 0;
  const o = {};
  for (const { ap, end } of ends) for (const cat of cats) for (let brg = 0; brg < 360; brg += QUICK ? 30 : 10) for (const D of [45000, 62000, 80000]) for (const dh of [0, -40, 40]) {
    const [lat, lon] = destination(ap.lat, ap.lon, brg, D);
    const e = { lat, lon, h: Math.min(PERF[cat].hCruise, 3600), v: Math.min(PERF[cat].vCruise, 135), vs: -6, pitch: -0.5 };
    e.hdg = norm360(bearing(lat, lon, ap.lat, ap.lon) + dh);
    const arr = planArrival(e, end, PERF[cat], 0);
    n++;
    const label = `sweep ${ap.icao} ${end.ident} ${cat} from ${brg}deg ${D / 1000}km hdg${dh >= 0 ? "+" : ""}${dh}`;
    const fa = frame(end.thrLat, end.thrLon, end.farLat, end.farLon);
    let tTd = null, xTd = 0, yTd = 0, maxR = 0, finLat = 0, finHdg = 0, glide = 0, rollMax = 0, xEnd = 0, hdgRate = 0, prevH = null;
    for (let t = 0; t <= arr.dur; t += 0.5) {
      sampleArr(arr.s, t, o);
      const [x, y] = fa.xy(o.lat, o.lon);
      maxR = Math.max(maxR, dist(o.lat, o.lon, ap.lat, ap.lon));
      rollMax = Math.max(rollMax, Math.abs(o.roll));
      if (prevH != null) hdgRate = Math.max(hdgRate, Math.abs(angDiff(prevH, o.hdg)) / 0.5);
      prevH = o.hdg;
      if (tTd == null) {
        if (x > -8000 && x < -300 && Math.abs(y) < 1500) { finLat = Math.max(finLat, Math.abs(y)); finHdg = Math.max(finHdg, Math.abs(angDiff(o.hdg, fa.hdg))); }
        if (x > -10000 && x < -600 && Math.abs(y) < 1500 && o.phase === PHASE.FINAL) glide = Math.max(glide, Math.abs(o.h - (15 - x * Math.tan(3 * Math.PI / 180))));
        if (o.h <= 0.01 && t > 5) { tTd = t; xTd = x; yTd = y; }
      }
      xEnd = x;
    }
    const errs = [];
    if (!arr.landed) errs.push("never landed");
    if (arr.dur > TH.arrDurMax) errs.push(`duration ${fmt(arr.dur, 0)} s`);
    if (tTd == null) errs.push("no touchdown");
    else {
      if (xTd < TH.tdMin || xTd > TH.tdMax) errs.push(`touchdown ${fmt(xTd, 0)} m`);
      if (Math.abs(yTd) > TH.tdLateral) errs.push(`td lateral ${fmt(yTd)} m`);
    }
    if (finLat > TH.finalLateral || finHdg > TH.finalHdg) errs.push(`final lateral ${fmt(finLat)} m hdg ${fmt(finHdg)}`);
    if (glide > TH.glideErr) errs.push(`glide err ${fmt(glide)} m`);
    if (xEnd > fa.len - TH.exitMargin) errs.push(`rollout to ${fmt(xEnd, 0)}/${fmt(fa.len, 0)} m`);
    if (rollMax > TH.roll[1]) errs.push(`bank ${fmt(rollMax)}`);
    if (hdgRate > TH.hdgRateAir) errs.push(`hdg rate ${fmt(hdgRate)}`);
    stat("sweep arrival duration (s)", arr.dur, label);
    stat("sweep arrival max radius (km)", maxR / 1000, label);
    stat("sweep touchdown along (m)", tTd == null ? NaN : xTd, label);
    stat("sweep touchdown lateral (m)", Math.abs(yTd), label);
    stat("sweep final lateral (m)", finLat, label);
    stat("sweep glide err (m)", glide, label);
    if (errs.length) { bad++; if (bad <= 25) fail(label, errs.join(", ")); }
  }
  console.log(`  [pattern sweep] ${n} arrivals, ${bad} with problems`);
}

// ------------------------------------------------------------------ time-lapse of focused ops
function timeLapse(icao, hours) {
  const realNow = Date.now;
  let fake = FIXED_NOW;
  Date.now = () => fake;
  try {
    const world = new SimWorld(db, heights, layoutStore);
    const ap = A(icao);
    world.setFocusAirport(ap);
    world.setFocusEnabled(true);
    const prev = new Map(), seen = new Set();
    let jumps = 0, standConf = 0, midSpawn = 0, spawned = 0, maxN = 0, samples = 0, stuck = 0;
    const o = {};
    const end = fake + hours * 3600e3;
    const conf = new Set();
    for (; fake < end; fake += 1000) {
      world.update(fake);
      const parked = [];
      for (const f of world.flights.values()) {
        f.sample(fake, o); samples++;
        if (!seen.has(f.id)) {
          seen.add(f.id); spawned++;
          // a new flight should appear parked (or far away in the air), not mid-taxi at the focus airport
          const atStand = (f.standOut && dist(o.lat, o.lon, ...toLL(f.origin, f.standOut)) < 1) || (f.standIn && dist(o.lat, o.lon, ...toLL(f.dest, f.standIn)) < 1);
          if (!atStand && (o.phaseCode >= PHASE.PUSHBACK && o.phaseCode <= PHASE.TAKEOFF) || (o.phaseCode >= PHASE.LANDING && o.phaseCode <= PHASE.TAXI_IN)) { midSpawn++; if (midSpawn <= 3) warn(`timelapse ${icao}`, `${f.meta.cs} spawned mid-${PHASE_NAMES[o.phaseCode]}`); }
        }
        const p = prev.get(f.id);
        if (p) {
          const d = dist(p.lat, p.lon, o.lat, o.lon);
          if (d > TH.jumpFactor * Math.max(p.gs, o.gs) + TH.jumpSlack + 0.5) { jumps++; if (jumps <= 3) fail(`timelapse ${icao}`, `${f.meta.cs} jumped ${fmt(d)} m at ${PHASE_NAMES[p.ph]}->${PHASE_NAMES[o.phaseCode]}`); }
        }
        prev.set(f.id, { lat: o.lat, lon: o.lon, gs: o.gs, ph: o.phaseCode });
        if ((o.phaseCode === PHASE.PARKED || o.phaseCode === PHASE.ARRIVED) && (f.origin === ap || f.dest === ap)) parked.push([o.lat, o.lon, f]);
      }
      for (let i = 0; i < parked.length; i++) for (let j = i + 1; j < parked.length; j++) {
        if (dist(parked[i][0], parked[i][1], parked[j][0], parked[j][1]) < 20) {
          const k = `${parked[i][2].id}|${parked[j][2].id}`;
          if (!conf.has(k)) { conf.add(k); standConf++; if (standConf <= 3) fail(`timelapse ${icao}`, `stand conflict ${parked[i][2].meta.cs} & ${parked[j][2].meta.cs}`); }
        }
      }
      for (const id of prev.keys()) if (!world.flights.has(id)) prev.delete(id);
      maxN = Math.max(maxN, world.flights.size);
    }
    for (const f of world.flights.values()) if (f.tRoll < fake / 1000 - 3600 && f.tParked === Infinity) stuck++;
    console.log(`  [timelapse ${icao} ${hours} h] flights spawned ${spawned}, max concurrent ${maxN}, samples ${samples}, jumps ${jumps}, stand conflicts ${standConf}, spawned mid-ground-movement ${midSpawn}, stuck ${stuck}`);
    stat(`timelapse ${icao} stand conflicts`, standConf, "");
    stat(`timelapse ${icao} mid-movement spawns`, midSpawn, "");
  } finally { Date.now = realNow; }
}

// ------------------------------------------------------------------ performance
function perf() {
  const world = new SimWorld(db, heights, layoutStore);
  world.setGlobal(true, QUICK ? 400 : 1300);
  let now = Date.now(), frames = 0;
  const ms = [], plan = [];
  // time individual plans too (SimFlight construction = full planning of one flight)
  const add0 = world.add.bind(world);
  world.add = spec => { const a = performance.now(); const r = add0(spec); plan.push(performance.now() - a); return r; };
  const t0 = performance.now();
  while (world.countGlobal() < world.target && frames < 5000) {
    const a = performance.now();
    world.update(now);
    ms.push(performance.now() - a); frames++;
    now += 16;
  }
  const fill = performance.now() - t0;
  const o = {};
  let s0 = performance.now();
  for (const f of world.flights.values()) f.sample(now, o); // first pass may plan lazy taxi-ins
  const sample1 = performance.now() - s0;
  s0 = performance.now();
  for (const f of world.flights.values()) f.sample(now + 16, o);
  const sample2 = performance.now() - s0;
  // focus boost cost at EGLL (OSM layout)
  world.setFocusAirport(A("EGLL"));
  world.setFocusEnabled(true);
  const boost = [];
  for (let i = 0; i < 8; i++) { now += 2600; const a = performance.now(); world.update(now); boost.push(performance.now() - a); }
  const q = (arr, p) => { const v = [...arr].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.floor(p * v.length))] ?? NaN; };
  console.log(`  [perf] ${world.countGlobal()} global flights in ${frames} frames (${fmt(fill, 0)} ms, ${fmt(world.countGlobal() * 1000 / fill, 0)} flights/s); update() per frame p50 ${fmt(q(ms, 0.5), 2)} / p95 ${fmt(q(ms, 0.95), 2)} / max ${fmt(q(ms, 1), 2)} ms (spawn budget ${world.spawnBudgetMs} ms)`);
  console.log(`  [perf] plan one flight: p50 ${fmt(q(plan, 0.5), 2)} / p95 ${fmt(q(plan, 0.95), 2)} / max ${fmt(q(plan, 1), 2)} ms; sample() all ${world.flights.size}: ${fmt(sample1, 2)} ms (first, lazy taxi-ins) / ${fmt(sample2, 2)} ms; EGLL focus-boost update p50 ${fmt(q(boost, 0.5), 2)} / max ${fmt(q(boost, 1), 2)} ms`);
  stat("perf update p95 (ms)", q(ms, 0.95), "global spawn");
  stat("perf update max (ms)", q(ms, 1), "global spawn");
  stat("perf plan p50 (ms)", q(plan, 0.5), "");
  stat("perf plan p95 (ms)", q(plan, 0.95), "");
  stat("perf sample all (ms)", sample2, "");
  // the budget is checked before each spawn, so one frame can overrun by one flight's planning time
  if (q(ms, 0.95) > TH.frameBudgetMs) fail("perf", `SimWorld.update p95 ${fmt(q(ms, 0.95), 1)} ms per frame (> ${TH.frameBudgetMs})`);
}

// ------------------------------------------------------------------ run
// deterministic: fixed wall clock for everything that seeds from Date.now()
const REAL_NOW = Date.now;
const FIXED_NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
Date.now = () => FIXED_NOW;
const tStart = performance.now();
let nFlights = 0;
for (const [tag, flip] of RUN("flights") ? [["wind-A", false], ["wind-B", true]] : []) {
  const world = new SimWorld(db, heights, layoutStore);
  const flights = buildScenario(world, tag, flip);
  const tA = performance.now();
  for (const f of flights) {
    const t1 = performance.now();
    analyse(world, f, tag); nFlights++;
    const ms = performance.now() - t1;
    if (ms > 3000) console.error(`  slow analysis ${fmt(ms, 0)} ms: ${f.origin.icao}->${f.dest.icao}`);
  }
  console.error(`  [${tag}] analysed ${flights.length} flights in ${fmt((performance.now() - tA) / 1000, 1)} s`);
  checkSlots(world, flights, tag);
  const used = new Set(flights.flatMap(f => [`${f.origin.icao}:${f.depEnd.ident}`, `${f.dest.icao}:${f.arrEnd.ident}`]));
  console.log(`  [${tag}] ${flights.length} flights, ${used.size} airport/runway-end combinations`);
}
const tick0 = performance.now();
if (RUN("sweep")) patternSweep();
console.error(`  [pattern sweep] ${fmt((performance.now() - tick0) / 1000, 1)} s`);
const tick = (n, fn) => { const t = performance.now(); fn(); console.error(`  [${n}] ${fmt((performance.now() - t) / 1000, 1)} s`); };
if (RUN("timelapse")) tick("timelapse EGLL", () => timeLapse("EGLL", QUICK ? 2 : 6));
if (RUN("timelapse")) tick("timelapse KDEN", () => timeLapse("KDEN", QUICK ? 1 : 3));
if (RUN("perf")) tick("perf", perf);

console.log(`\n=== metrics (${nFlights} flights) ===`);
for (const [k, s] of stats) {
  const mean = s.sum / s.n;
  console.log(`${k.padEnd(42)} max ${fmt(s.max, 2).padStart(9)}  min ${fmt(s.min, 2).padStart(9)}  mean ${fmt(mean, 2).padStart(9)}${VERBOSE || /jump|err|lateral|off-net|hdg rate/.test(k) ? `   worst: ${s.label}` : ""}`);
}
if (warns.length) {
  console.log(`\n=== ${warns.length} warnings ===`);
  for (const w of warns.slice(0, VERBOSE ? 1e9 : 15)) console.log("  " + w);
}
console.log(`\n=== ${fails.length} failures ===`);
for (const f of fails.slice(0, VERBOSE ? 1e9 : 60)) console.log("  " + f);
if (!VERBOSE && fails.length > 60) console.log(`  ... ${fails.length - 60} more (--verbose)`);
console.log(`\n${fails.length ? "FAIL" : "PASS"} — ${nFlights} flights analysed in ${fmt((performance.now() - tStart) / 1000, 1)} s`);
process.exit(fails.length ? 1 : 0);
