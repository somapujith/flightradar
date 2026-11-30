// Road graph + rail routes built from the /api/airport/:icao/area payload.
// All geometry is converted once to an exact local ENU frame (metres, z = ground height in that
// frame, i.e. includes earth curvature) around the airport so the per-frame work is plain 2D maths.
import * as Cesium from "cesium";

const { Cartesian3, Matrix4, Transforms } = Cesium;
const gkey = (x, y) => Math.floor(x / 10) * 1000003 + Math.floor(y / 10);
const D2R = Math.PI / 180;

export const ROAD_RANK = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, unclassified: 1, residential: 1, living_street: 0.5, service: 0.5 };
// desired speed (m/s) by class
const ROAD_SPEED = { motorway: 29, trunk: 22, primary: 15.5, secondary: 13.5, tertiary: 12, unclassified: 11, residential: 8.5, living_street: 5, service: 7.5 };
// vehicles per lane-km at peak hour
export const ROAD_DENSITY = { motorway: 15, trunk: 11, primary: 8, secondary: 6, tertiary: 4, unclassified: 1.6, residential: 0.7, living_street: 0.3, service: 0.9 };
const SKIP_SERVICE = /parking_aisle|driveway|drive-through|emergency_access|alley/;

const WGS_A = 6378137, WGS_E2 = 6.69437999014e-3;
function ecef(lat, lon, h, out) {
  const p = lat * D2R, l = lon * D2R, sp = Math.sin(p), cp = Math.cos(p);
  const N = WGS_A / Math.sqrt(1 - WGS_E2 * sp * sp);
  out[0] = (N + h) * cp * Math.cos(l); out[1] = (N + h) * cp * Math.sin(l); out[2] = (N * (1 - WGS_E2) + h) * sp;
}
export class LocalFrame {
  constructor(lat, lon) {
    this.lat = lat; this.lon = lon;
    this.origin = Cartesian3.fromDegrees(lon, lat, 0);
    this.enuToFixed = Transforms.eastNorthUpToFixedFrame(this.origin);
    this.fixedToEnu = Matrix4.inverseTransformation(this.enuToFixed, new Matrix4());
    const p = lat * D2R, l = lon * D2R;
    this.o = [0, 0, 0]; ecef(lat, lon, 0, this.o);
    this.sp = Math.sin(p); this.cp = Math.cos(p); this.sl = Math.sin(l); this.cl = Math.cos(l);
    this._c = [0, 0, 0];
  }
  /** writes exact ENU metres [x,y,z] of (lat,lon,h) into out at offset o */
  toLocal(lat, lon, h, out, o) {
    const c = this._c;
    ecef(lat, lon, h, c);
    const dx = c[0] - this.o[0], dy = c[1] - this.o[1], dz = c[2] - this.o[2];
    out[o] = -this.sl * dx + this.cl * dy;
    out[o + 1] = -this.sp * this.cl * dx - this.sp * this.sl * dy + this.cp * dz;
    out[o + 2] = this.cp * this.cl * dx + this.cp * this.sl * dy + this.sp * dz;
  }
}

const keyOf = p => `${Math.round(p[0] * 1e7)}_${Math.round(p[1] * 1e7)}`;
const asOneway = v => (v === -1 || v === "-1" ? -1 : v === true || v === 1 || v === "1" || v === "yes" || v === "true" ? 1 : 0);
const angDiff = (a, b) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };

/** polyline helpers on {pts: Float64Array(x,y,z...), cum: Float64Array, len} */
export function segAt(e, u) {
  const c = e.cum;
  let lo = 0, hi = c.length - 1;
  if (u <= 0) return 0;
  if (u >= e.len) return hi - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c[m] <= u) lo = m; else hi = m; }
  return lo;
}

/** bump allocator of Float64Array views into shared 512 KB blocks: a graph has tens of thousands of
 *  short polylines, and a separate ArrayBuffer for each (two per edge) cost more than the data */
function f64Pool(block = 65536) {
  let buf = null, off = 0;
  return n => {
    if (n > block >> 2) return new Float64Array(n);
    if (!buf || off + n > buf.length) { buf = new Float64Array(block); off = 0; }
    const a = buf.subarray(off, off + n);
    off += n;
    return a;
  };
}

function makePoly(ptsLL, frame, alloc) {
  const n = ptsLL.length;
  const pts = alloc(n * 3), cum = alloc(n);
  for (let i = 0; i < n; i++) frame.toLocal(ptsLL[i][0], ptsLL[i][1], 0, pts, i * 3);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2]);
  return { pts, cum, len: cum[n - 1] };
}
function headingAt(e, atEnd) {
  const p = e.pts, n = e.cum.length;
  // look ~12 m into the polyline for a stable tangent
  if (!atEnd) {
    let j = 1; while (j < n - 1 && e.cum[j] < 12) j++;
    return Math.atan2(p[j * 3 + 1] - p[1], p[j * 3] - p[0]);
  }
  let j = n - 2; while (j > 0 && e.len - e.cum[j] < 12) j--;
  return Math.atan2(p[(n - 1) * 3 + 1] - p[j * 3 + 1], p[(n - 1) * 3] - p[j * 3]);
}

/**
 * Re-creates junctions lost to polyline simplification: a vertex of one way lying within `tol` m
 * of another way's segment (same bridge/tunnel/layer level) is inserted into that segment, so both
 * ways share it exactly. Ways are copied before modification.
 */
function stitchWays(ways, tol) {
  if (!ways.length) return ways;
  const lat0 = ways[0].pts[0][0];
  const ky = 110540, kx = 111320 * Math.cos(lat0 * D2R), C = 25;
  const lvl = w => `${w.bridge ? 1 : 0}${w.tunnel ? 1 : 0}${w.layer || 0}`;
  const levels = ways.map(lvl);
  const grid = new Map();
  ways.forEach((w, wi) => {
    for (let i = 0; i < w.pts.length - 1; i++) {
      const a = w.pts[i], b = w.pts[i + 1];
      const x0 = Math.floor(Math.min(a[1], b[1]) * kx / C), x1 = Math.floor(Math.max(a[1], b[1]) * kx / C);
      const y0 = Math.floor(Math.min(a[0], b[0]) * ky / C), y1 = Math.floor(Math.max(a[0], b[0]) * ky / C);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) continue; // absurdly long segment: skip
      for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) {
        const k = gx * 1000003 + gy;
        let arr = grid.get(k);
        if (!arr) grid.set(k, arr = []);
        arr.push(wi, i);
      }
    }
  });
  const ins = new Map(); // wi -> [{i, t, p}]
  ways.forEach((w, wi) => {
    for (let vi = 0; vi < w.pts.length; vi++) {
      const p = w.pts[vi];
      const px = p[1] * kx, py = p[0] * ky;
      const arr = grid.get(Math.floor(px / C) * 1000003 + Math.floor(py / C));
      if (!arr) continue;
      for (let k = 0; k < arr.length; k += 2) {
        const wj = arr[k], sj = arr[k + 1];
        if (wj === wi || levels[wj] !== levels[wi]) continue;
        const o = ways[wj], a = o.pts[sj], b = o.pts[sj + 1];
        const ax = a[1] * kx, ay = a[0] * ky, bx = b[1] * kx, by = b[0] * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        if (l2 < 1) continue;
        const t = ((px - ax) * dx + (py - ay) * dy) / l2;
        if (t <= 0.001 || t >= 0.999) continue;
        const ex = ax + dx * t - px, ey = ay + dy * t - py;
        if (ex * ex + ey * ey > tol * tol) continue;
        if (keyOf(a) === keyOf(p) || keyOf(b) === keyOf(p)) continue;
        let list = ins.get(wj);
        if (!list) ins.set(wj, list = []);
        list.push({ i: sj, t, p });
      }
    }
  });
  if (!ins.size) return ways;
  const out = ways.slice();
  for (const [wj, list] of ins) {
    list.sort((a, b) => b.i - a.i || b.t - a.t); // splice from the back
    const pts = out[wj].pts.slice();
    for (const it of list) pts.splice(it.i + 1, 0, it.p);
    out[wj] = { ...out[wj], pts };
  }
  return out;
}

/** splits ways at shared points (and snaps dangling endpoints onto nearby nodes) */
function splitWays(ways, frame, snapM = 3) {
  ways = stitchWays(ways, snapM * 0.4);
  const count = new Map(), ends = new Set();
  for (const w of ways) {
    const seen = new Set();
    w.pts.forEach((p, i) => {
      const k = keyOf(p);
      if (i === 0 || i === w.pts.length - 1) ends.add(k);
      if (seen.has(k)) return; seen.add(k);
      count.set(k, (count.get(k) || 0) + 1);
    });
  }
  // nodes
  const nodes = [], nodeOf = new Map(), grid = new Map();
  const tmp = new Float64Array(3);
  const addNode = (k, p) => {
    frame.toLocal(p[0], p[1], 0, tmp, 0);
    const n = { id: nodes.length, lat: p[0], lon: p[1], x: tmp[0], y: tmp[1], outs: [], ins: [], edges: [], h: 0, boundary: false, signal: null };
    nodes.push(n); nodeOf.set(k, n);
    const gk = gkey(n.x, n.y);
    if (!grid.has(gk)) grid.set(gk, []);
    grid.get(gk).push(n);
    return n;
  };
  for (const w of ways) for (let i = 0; i < w.pts.length; i++) {
    const k = keyOf(w.pts[i]);
    if (!nodeOf.has(k) && (count.get(k) > 1 || ends.has(k))) addNode(k, w.pts[i]);
  }
  // snap dangling endpoints (used by a single way only) onto a nearby node
  for (const k of ends) {
    if (count.get(k) !== 1) continue;
    const n = nodeOf.get(k);
    if (!n) continue;
    let best = null, bd = snapM;
    const gx = Math.floor(n.x / 10), gy = Math.floor(n.y / 10);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const m of grid.get((gx + dx) * 1000003 + gy + dy) || []) {
        if (m === n || m.alias) continue;
        const d = Math.hypot(m.x - n.x, m.y - n.y);
        if (d < bd) { bd = d; best = m; }
      }
    }
    if (best) { n.alias = best; nodeOf.set(k, best); }
  }
  const segs = [];
  for (const w of ways) {
    let start = 0;
    for (let i = 1; i < w.pts.length; i++) {
      const k = keyOf(w.pts[i]);
      if (i === w.pts.length - 1 || nodeOf.has(k)) {
        if (i > start) segs.push({ way: w, a: nodeOf.get(keyOf(w.pts[start])), b: nodeOf.get(k), ll: w.pts.slice(start, i + 1) });
        start = i;
      }
    }
  }
  return { nodes: nodes.filter(n => !n.alias), segs };
}

/** clip polylines ([[lat,lon]...]) to bbox [s,w,n,e]; returns the inside runs as new ways */
export function clipWays(list, bbox) {
  if (!bbox) return list.filter(w => w?.pts?.length >= 2);
  const [S, W, N, E] = bbox;
  const inside = p => p[0] >= S && p[0] <= N && p[1] >= W && p[1] <= E;
  const out = [];
  for (const w of list) {
    if (!w?.pts || w.pts.length < 2) continue;
    if (w.pts.every(inside)) { out.push(w); continue; }
    let run = null;
    for (let i = 0; i < w.pts.length - 1; i++) {
      const a = w.pts[i], b = w.pts[i + 1];
      // Liang-Barsky in (lat, lon)
      let t0 = 0, t1 = 1;
      const d0 = b[0] - a[0], d1 = b[1] - a[1];
      const clip = (p, q) => { if (p === 0) return q >= 0; const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } return true; };
      if (!(clip(-d0, a[0] - S) && clip(d0, N - a[0]) && clip(-d1, a[1] - W) && clip(d1, E - a[1]))) { if (run) { out.push({ ...w, pts: run }); run = null; } continue; }
      const pa = t0 > 0 ? [a[0] + d0 * t0, a[1] + d1 * t0] : a, pb = t1 < 1 ? [a[0] + d0 * t1, a[1] + d1 * t1] : b;
      if (!run) run = [pa];
      run.push(pb);
      if (t1 < 1) { if (run.length >= 2) out.push({ ...w, pts: run }); run = null; }
    }
    if (run && run.length >= 2) out.push({ ...w, pts: run });
  }
  return out;
}
function markBoundary(nodes, bbox, margin) {
  let S, W, N, E;
  if (bbox) [S, W, N, E] = bbox;
  else { S = W = Infinity; N = E = -Infinity; for (const n of nodes) { S = Math.min(S, n.lat); N = Math.max(N, n.lat); W = Math.min(W, n.lon); E = Math.max(E, n.lon); } }
  const dLat = margin / 111320, dLon = margin / (111320 * Math.cos(((S + N) / 2) * D2R));
  for (const n of nodes) n.boundary = n.lat < S + dLat || n.lat > N - dLat || n.lon < W + dLon || n.lon > E - dLon;
}

function extentOf(nodes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) { if (n.x < x0) x0 = n.x; if (n.x > x1) x1 = n.x; if (n.y < y0) y0 = n.y; if (n.y > y1) y1 = n.y; }
  return { x0, y0, x1, y1 };
}

function clsBase(cls) { return (cls || "").replace(/_link$/, ""); }

// ------------------------------------------------------------------ roads
export function buildRoads(roads, frame, bbox) {
  const ways = [];
  for (const r of clipWays(roads || [], bbox)) {
    if (!r?.pts || r.pts.length < 2) continue;
    const base = clsBase(r.cls);
    if (!(base in ROAD_RANK)) continue;
    if (base === "service" && r.service && SKIP_SERVICE.test(r.service)) continue;
    ways.push({ ...r, base, link: /_link$/.test(r.cls || ""), ow: asOneway(r.oneway) || (r.junction === "roundabout" ? 1 : 0) });
  }
  const { nodes, segs } = splitWays(ways, frame);
  const alloc = f64Pool();
  const ext = extentOf(nodes);
  const edges = [];
  for (const s of segs) {
    if (!s.a || !s.b || s.ll.length < 2) continue;
    const w = s.way;
    const poly = makePoly(s.ll, frame, alloc);
    if (poly.len < 0.5) continue;
    const base = w.base;
    let lanesTot = Number.isFinite(+w.lanes) && +w.lanes > 0 ? Math.min(8, +w.lanes) : 0;
    let lf, lb;
    if (w.ow) {
      const def = w.link ? 1 : base === "motorway" ? 3 : base === "trunk" || base === "primary" ? 2 : 1;
      lf = lanesTot || def; lb = 0;
    } else {
      const def = base === "motorway" || base === "trunk" ? 2 : 1;
      lf = lb = lanesTot ? Math.max(1, Math.floor(lanesTot / 2)) : def;
    }
    if (w.ow < 0) { lb = lf; lf = 0; }
    const e = {
      id: edges.length, a: s.a, b: s.b, ...poly, cls: base, link: w.link, rank: ROAD_RANK[base] - (w.link ? 0.5 : 0),
      lanes: [lf, lb], twoWay: lf > 0 && lb > 0, speed: ROAD_SPEED[base] * (w.link ? (base === "motorway" ? 0.68 : 0.8) : 1),
      bridgeH: w.bridge ? Math.min(18, 6 * Math.max(1, +w.layer || +w.bridge || 1)) : 0, tunnel: !!w.tunnel, density: ROAD_DENSITY[base],
      h0: 0, h1: 0, ramp: 0,
    };
    edges.push(e);
    s.a.edges.push(e); s.b.edges.push(e);
  }
  // node heights (bridge ramps)
  for (const n of nodes) for (const e of n.edges) if (e.bridgeH > n.h) n.h = e.bridgeH;
  for (const e of edges) { e.h0 = e.a.h; e.h1 = e.b.h; e.ramp = Math.min(180, e.len * 0.95); }
  // directed edges: de = e*2 (a->b) / e*2+1 (b->a)
  const nDe = edges.length * 2;
  const deOk = new Uint8Array(nDe);
  for (const e of edges) {
    if (e.lanes[0] > 0) { deOk[e.id * 2] = 1; e.a.outs.push(e.id * 2); e.b.ins.push(e.id * 2); }
    if (e.lanes[1] > 0) { deOk[e.id * 2 + 1] = 1; e.b.outs.push(e.id * 2 + 1); e.a.ins.push(e.id * 2 + 1); }
  }
  const deFrom = de => (de & 1 ? edges[de >> 1].b : edges[de >> 1].a);
  const deTo = de => (de & 1 ? edges[de >> 1].a : edges[de >> 1].b);
  const hOut = new Float32Array(nDe), hIn = new Float32Array(nDe);
  for (const e of edges) {
    const h0 = headingAt(e, false), h1 = headingAt(e, true);
    hOut[e.id * 2] = h0; hIn[e.id * 2] = h1;
    hOut[e.id * 2 + 1] = h1 + Math.PI; hIn[e.id * 2 + 1] = h0 + Math.PI;
  }
  markBoundary(nodes, bbox, 120);
  // successors with turn weights, CSR: successors of de are nextDe[nextStart[de] .. nextStart[de+1])
  // with cumulative weights nextCw[] and turn angles nextTurn[] (flat arrays: no per-edge objects)
  const nextStart = new Int32Array(nDe + 1);
  const outDe = [], outCw = [], outTurn = [];
  const exitKind = new Uint8Array(nDe); // 0 normal, 1 exit (respawn), 2 u-turn
  for (let de = 0; de < nDe; de++) {
    nextStart[de] = outDe.length;
    if (!deOk[de]) continue;
    const e = edges[de >> 1], to = deTo(de);
    const cand = [], w = [], turns = [];
    for (const o of to.outs) {
      if ((o >> 1) === (de >> 1)) continue; // no u-turn onto the same edge
      const oe = edges[o >> 1];
      const turn = Math.abs(angDiff(hIn[de], hOut[o]));
      if (turn > 2.6) continue;
      let wt = Math.exp(-turn / 0.7) + 0.04;
      // traffic stays on roads of similar importance; motorways rarely spill into service roads
      const dr = oe.rank - e.rank;
      wt *= dr >= 0 ? 1 + 0.25 * Math.min(dr, 2) : Math.exp(dr * (e.rank >= 5 ? 0.9 : 0.45));
      if (oe.link && !e.link && e.rank >= 5) wt *= 0.35; // most motorway traffic stays on the motorway
      cand.push(o); w.push(wt); turns.push(turn);
    }
    if (!cand.length) {
      exitKind[de] = to.boundary || !deOk[de ^ 1] ? 1 : 2;
      continue;
    }
    let sum = 0;
    const cw = new Float32Array(cand.length);
    for (let i = 0; i < cand.length; i++) { sum += w[i]; cw[i] = sum; }
    for (let i = 0; i < cand.length; i++) cw[i] /= sum;
    for (let i = 0; i < cand.length; i++) { outDe.push(cand[i]); outCw.push(cw[i]); outTurn.push(turns[i]); }
  }
  nextStart[nDe] = outDe.length;
  const nextDe = Int32Array.from(outDe), nextCw = Float32Array.from(outCw), nextTurn = Float32Array.from(outTurn);
  // entries: directed edges leaving the area boundary inward (start node is a dead end at the edge)
  const entries = [];
  for (let de = 0; de < nDe; de++) {
    if (!deOk[de]) continue;
    const from = deFrom(de);
    if (from.boundary && from.ins.every(i => (i >> 1) === (de >> 1))) entries.push(de);
  }
  // traffic signals at junctions of ordinary roads
  for (const n of nodes) {
    if (n.edges.length < 3) continue;
    let ranked = 0, minor = 0, maxRank = 0, axisE = null;
    for (const e of n.edges) {
      if (e.rank >= 3 && !e.link) ranked++;
      else if (e.rank >= 2 && !e.link) minor++;
      if (e.rank > maxRank) { maxRank = e.rank; axisE = e; }
    }
    // signalised: two major approaches crossing something (not a plain bend of one road)
    if (maxRank >= 5 || ranked < 2 || ranked + minor < 3) continue;
    const axis = headingAt(axisE, axisE.b === n);
    const cell = Math.floor(n.x / 80) * 7919 + Math.floor(n.y / 80) * 104729;
    n.signal = { axis, offset: ((cell % 997) + 997) % 997 / 997 * 64, cycle: 64 };
  }
  return { kind: "roads", nodes, edges, nDe, deOk, deFrom, deTo, nextStart, nextDe, nextCw, nextTurn, exitKind, entries, ext, hIn, hOut };
}

/** true while approach de must hold at its end node at time t (s) */
export function signalRed(g, de, t) {
  const n = g.deTo(de);
  const sg = n.signal;
  if (!sg) return false;
  const ph = ((t + sg.offset) % sg.cycle) / sg.cycle; // 0..1
  const along = Math.abs(Math.cos(g.hIn[de] - sg.axis)) > 0.7071;
  // phase A (main axis) green 0..0.44, all-red, phase B green 0.5..0.94, all-red
  if (along) return !(ph < 0.44);
  return !(ph >= 0.5 && ph < 0.94);
}

// ------------------------------------------------------------------ rails
const RAIL_MIN_LEN = { rail: 700, subway: 500, light_rail: 300, tram: 300, monorail: 120 };

export function buildRails(rails, frame, bbox) {
  const ways = [];
  for (const r of clipWays(rails || [], bbox)) {
    if (!r?.pts || r.pts.length < 2) continue;
    const kind = r.kind in RAIL_MIN_LEN ? r.kind : null;
    if (!kind) continue;
    if (r.service && /yard|siding|spur/.test(r.service)) continue;
    ways.push(r);
  }
  const { nodes, segs } = splitWays(ways, frame, 2);
  const alloc = f64Pool();
  const ext = extentOf(nodes);
  const edges = [];
  for (const s of segs) {
    if (!s.a || !s.b || s.a === s.b && s.ll.length < 3) continue;
    const poly = makePoly(s.ll, frame, alloc);
    if (poly.len < 0.5) continue;
    const w = s.way;
    const elevated = w.bridge ? Math.min(18, 6 * Math.max(1, +w.layer || +w.bridge || 1)) : w.kind === "monorail" ? 7 : 0;
    const e = { id: edges.length, a: s.a, b: s.b, ...poly, kind: w.kind, name: w.name || "", tunnel: !!w.tunnel, bridgeH: elevated, h0: 0, h1: 0 };
    edges.push(e);
    s.a.edges.push(e); s.b.edges.push(e);
  }
  for (const n of nodes) for (const e of n.edges) if (e.bridgeH > n.h) n.h = e.bridgeH;
  markBoundary(nodes, bbox, 120);
  for (const e of edges) { e.hA = headingAt(e, false); e.hB = headingAt(e, true); }

  // greedy partition of the track graph into long, smooth routes
  const used = new Uint8Array(edges.length);
  const outHeading = (e, fromNode) => (fromNode === e.a ? e.hA : e.hB + Math.PI);
  const inHeading = (e, toNode) => (toNode === e.b ? e.hB : e.hA + Math.PI);
  const stamp = new Uint32Array(edges.length);
  let walkId = 0;
  const walk = (e, from, list, shareUsed) => {
    // follow from edge e (entered at node `from`) along the straightest continuation until a dead
    // end / sharp turn / revisit. Routes from different termini may share trunk track.
    let cur = e, node = from;
    walkId++;
    for (let guard = 0; guard < 5000; guard++) {
      const to = node === cur.a ? cur.b : cur.a;
      list.push({ e: cur, fwd: node === cur.a });
      used[cur.id] = 1;
      stamp[cur.id] = walkId;
      const hin = inHeading(cur, to);
      let best = null, bt = 0.5;
      for (const o of to.edges) {
        if (o === cur || stamp[o.id] === walkId || (!shareUsed && used[o.id])) continue;
        const t = Math.abs(angDiff(hin, outHeading(o, to)));
        let score = t;
        if (o.kind !== cur.kind) score += 0.15;
        if (o.name && o.name !== cur.name) score += 0.05;
        if (score < bt) { bt = score; best = o; }
      }
      if (!best) return to;
      cur = best; node = to;
    }
    return node;
  };
  const routes = [];
  const makeRoute = (list, startNode, endNode) => {
    // concatenate into one polyline
    let total = 0;
    for (const s of list) total += s.e.cum.length - 1;
    const pts = new Float64Array((total + 1) * 3), cum = new Float64Array(total + 1), hgt = new Float32Array(total + 1), tun = new Uint8Array(total + 1);
    let k = 0;
    const kinds = {};
    for (const s of list) {
      const e = s.e, n = e.cum.length;
      kinds[e.kind] = (kinds[e.kind] || 0) + e.len;
      const ha = s.fwd ? e.a.h : e.b.h, hb = s.fwd ? e.b.h : e.a.h;
      const R = Math.min(200, e.len * 0.95);
      for (let j = k === 0 ? 0 : 1; j < n; j++) {
        const i = s.fwd ? j : n - 1 - j;
        pts[k * 3] = e.pts[i * 3]; pts[k * 3 + 1] = e.pts[i * 3 + 1]; pts[k * 3 + 2] = e.pts[i * 3 + 2];
        if (k > 0) cum[k] = cum[k - 1] + Math.hypot(pts[k * 3] - pts[k * 3 - 3], pts[k * 3 + 1] - pts[k * 3 - 2]);
        const u = s.fwd ? e.cum[i] : e.len - e.cum[i];
        hgt[k] = e.bridgeH ? e.bridgeH : Math.max(ha * Math.max(0, 1 - u / R), hb * Math.max(0, 1 - (e.len - u) / R));
        tun[k] = e.tunnel ? 1 : 0;
        k++;
      }
    }
    const len = cum[k - 1];
    let kind = "rail", best = -1;
    for (const kk in kinds) if (kinds[kk] > best) { best = kinds[kk]; kind = kk; }
    const name = list.find(s => s.e.name)?.e.name || "";
    if (len < RAIL_MIN_LEN[kind]) return;
    const loop = startNode === endNode && len > 200;
    routes.push({ id: routes.length, pts: pts.subarray(0, k * 3), cum: cum.subarray(0, k), hgt: hgt.subarray(0, k), tun: tun.subarray(0, k), len, kind, name, loop,
      startBoundary: !loop && startNode.boundary && startNode.edges.length === 1, endBoundary: !loop && endNode.boundary && endNode.edges.length === 1,
      freight: /freight|goods/i.test(name) });
  };
  // 1) terminus/edge-to-terminus/edge services from every dead end (sharing trunk track)
  const pairs = new Set(), cands = [];
  for (const n of nodes) {
    if (n.edges.length !== 1) continue;
    const list = [];
    const end = walk(n.edges[0], n, list, true);
    if (pairs.has(`${end.id}>${n.id}`)) continue; // same line walked from the other end
    pairs.add(`${n.id}>${end.id}`);
    cands.push({ list, n, end, len: list.reduce((a, s) => a + s.e.len, 0) });
  }
  // longest first; a route must bring a fair share of track not served yet (drops duplicates)
  cands.sort((a, b) => b.len - a.len);
  const covered = new Uint8Array(edges.length);
  for (const c of cands) {
    let fresh = 0;
    for (const s of c.list) if (!covered[s.e.id]) fresh += s.e.len;
    if (fresh < 0.35 * c.len) continue;
    for (const s of c.list) covered[s.e.id] = 1;
    makeRoute(c.list, c.n, c.end);
  }
  // 2) closed loops (airport people movers, tram loops) not reachable from a dead end
  for (const e of edges) {
    if (used[e.id]) continue;
    const list = [];
    const end = walk(e, e.a, list, false);
    if (end === e.a) makeRoute(list, e.a, end);
  }
  // paired (double) track detection: a parallel route 2.5..9 m to one side
  const grid = new Map();
  for (const r of routes) {
    for (let i = 0; i < r.cum.length; i++) {
      const gk = `${Math.floor(r.pts[i * 3] / 20)}_${Math.floor(r.pts[i * 3 + 1] / 20)}`;
      if (!grid.has(gk)) grid.set(gk, []);
      grid.get(gk).push(r.id, i);
    }
  }
  for (const r of routes) {
    // sample a few points; vote for the side of the closest parallel neighbour
    let left = 0, right = 0;
    for (let q = 1; q <= 5; q++) {
      const u = (r.len * q) / 6;
      const i = segAt(r, u);
      const x = r.pts[i * 3], y = r.pts[i * 3 + 1];
      const hx = r.pts[i * 3 + 3] - x, hy = r.pts[i * 3 + 4] - y, hl = Math.hypot(hx, hy) || 1;
      const gx = Math.floor(x / 20), gy = Math.floor(y / 20);
      let bd = 9, side = 0;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const arr = grid.get(`${gx + dx}_${gy + dy}`);
        if (!arr) continue;
        for (let k = 0; k < arr.length; k += 2) {
          if (arr[k] === r.id) continue;
          const o = routes[arr[k]], j = arr[k + 1];
          const ox = o.pts[j * 3] - x, oy = o.pts[j * 3 + 1] - y;
          const along = (ox * hx + oy * hy) / hl;
          const cross = (hx * oy - hy * ox) / hl; // >0 => neighbour on the left
          const d = Math.abs(cross);
          if (Math.abs(along) < 30 && d > 2.5 && d < bd) { bd = d; side = cross > 0 ? 1 : -1; }
        }
      }
      if (side > 0) left++; else if (side < 0) right++;
    }
    r.twinSide = left >= 3 ? 1 : right >= 3 ? -1 : 0;
  }
  return { kind: "rails", nodes, edges, routes, ext };
}
