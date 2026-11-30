// Road traffic: pooled vehicles doing a weighted random walk over the directed road graph with
// IDM car-following (queues behind leaders and at red lights), lane offsets on the correct side
// of the road for the country, turn slow-downs, U-turns at dead ends and respawn at the area edge.
// No allocations in the per-frame path. Per-edge buckets are maintained incrementally (only vehicles
// that changed edge since the last step are re-filed, then each bucket gets one insertion-sort pass,
// O(n) because it is nearly sorted already); pose() skips vehicles that have not moved.
import { segAt, signalRed } from "./graph.js";

const LANE_W = 3.4;

// ------------------------------------------------------------------ vehicle catalogue
// boxes: [cx, cy, z0, lx, ly, lz, colourSlot] (vehicle frame: x forward, y left); slot 0 body, 1 glass, 2 secondary
export const TYPES = [
  { name: "car", len: 4.5, wid: 1.8, a: 1.6, boxes: [[0, 0, 0.16, 4.5, 1.8, 0.74, 0], [-0.25, 0, 0.9, 2.3, 1.62, 0.52, 1]] },
  { name: "suv", len: 4.8, wid: 1.95, a: 1.5, boxes: [[0, 0, 0.2, 4.8, 1.95, 0.85, 0], [-0.4, 0, 1.05, 2.9, 1.8, 0.62, 1]] },
  { name: "van", len: 5.4, wid: 2.0, a: 1.2, boxes: [[-0.15, 0, 0.22, 5.1, 2.0, 2.0, 0], [2.15, 0, 0.22, 1.1, 1.96, 1.05, 0], [1.55, 0, 1.25, 0.9, 2.04, 0.62, 1]] },
  { name: "truck", len: 12, wid: 2.5, a: 0.8, maxV: 24, boxes: [[4.75, 0, 0.45, 2.4, 2.42, 2.55, 2], [-1.15, 0, 1.0, 9.3, 2.5, 2.95, 0], [5.9, 0, 1.6, 0.12, 2.2, 0.9, 1]] },
  { name: "bus", len: 12, wid: 2.55, a: 0.9, maxV: 25, boxes: [[0, 0, 0.3, 12, 2.55, 2.85, 0], [0.1, 0, 1.45, 11.5, 2.61, 1.0, 1], [0, 0, 3.15, 9, 2.1, 0.22, 2]] },
];
const T = { car: 0, suv: 1, van: 2, truck: 3, bus: 4 };
// type mix per road class [car, suv, van, truck, bus]
const MIX = {
  motorway: [0.52, 0.2, 0.11, 0.14, 0.03], trunk: [0.55, 0.2, 0.11, 0.1, 0.04],
  service: [0.38, 0.12, 0.22, 0.04, 0.24], default: [0.6, 0.2, 0.1, 0.05, 0.05],
};
const PASTEL = [
  [246, 246, 242, 14], [205, 210, 216, 12], [128, 136, 148, 9], [58, 63, 72, 9], [152, 196, 232, 6], [170, 220, 196, 5],
  [246, 196, 164, 5], [244, 226, 150, 4], [236, 150, 150, 5], [196, 176, 226, 4], [126, 170, 214, 5], [208, 88, 80, 5],
  [158, 200, 150, 3], [230, 182, 210, 3],
];
const PASTEL_SUM = PASTEL.reduce((a, c) => a + c[3], 0);
const BUS_COL = [[246, 246, 240], [92, 150, 220], [220, 74, 68], [112, 186, 150], [246, 206, 96]];
const TRUCK_COL = [[246, 246, 242], [222, 226, 230], [190, 205, 220], [240, 222, 190], [200, 226, 210]];
const CAB_COL = [[236, 236, 232], [70, 110, 180], [205, 70, 64], [60, 66, 74], [240, 200, 90]];

// local-time traffic profile (fraction of peak)
const TOD = [[0, 0.17], [2, 0.08], [4.5, 0.09], [6, 0.38], [7.2, 0.88], [8.2, 1], [9.5, 0.78], [12, 0.68], [15, 0.76], [17.2, 1], [18.7, 0.86], [20.5, 0.52], [22.5, 0.3], [24, 0.17]];
export function trafficProfile(h) {
  h = ((h % 24) + 24) % 24;
  for (let i = 1; i < TOD.length; i++) if (h <= TOD[i][0]) { const a = TOD[i - 1], b = TOD[i]; return a[1] + (b[1] - a[1]) * (h - a[0]) / (b[0] - a[0]); }
  return TOD[0][1];
}

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export class RoadTraffic {
  constructor(g, opts) {
    this.g = g;
    this.side = opts.leftHand ? -1 : 1;
    this.max = opts.max || 800;
    this.rand = rng(opts.seed || 1);
    this.taxiCol = opts.taxi || null;
    const nDe = g.nDe;
    this.buckets = new Array(nDe);
    this.bucketN = new Int32Array(nDe);
    this.touched = new Int32Array(this.max + 8); // directed edges with a non-empty bucket
    this.nTouched = 0;
    this.bucketPos = new Int32Array(nDe).fill(-1); // de -> index in touched
    this.dirtyQ = [];                              // vehicles whose edge / on-state changed
    this.v = [];
    for (let i = 0; i < this.max; i++) {
      this.v.push({ idx: i, on: false, t: 0, len: 4.5, wid: 1.8, c0: [0, 0, 0], c1: [0, 0, 0], c2: [0, 0, 0], v0f: 1, v: 0, a: 1.5, maxV: 40,
        de: 0, s: 0, lane: 0, nde: -1, nTurn: 0, stuck: 0, x: 0, y: 0, z: 0, fx: 1, fy: 0, hidden: false, braking: 0,
        bde: -1, dq: false, pde: -1, ps: NaN, plane: -1 });
    }
    this.active = 0;
    this.target = 0;
    // spawn weights (lane-km * density * centrality)
    const w = new Float64Array(nDe);
    let sum = 0, lanesKm = 0;
    for (let de = 0; de < nDe; de++) {
      if (!g.deOk[de]) continue;
      const e = g.edges[de >> 1];
      const lanes = e.lanes[de & 1];
      const mx = (e.pts[0] + e.pts[e.pts.length - 3]) / 2, my = (e.pts[1] + e.pts[e.pts.length - 2]) / 2;
      const central = Math.min(1, Math.max(0.3, 1.25 - Math.hypot(mx, my) / 8000));
      const x = (e.len / 1000) * lanes * e.density * central;
      sum += x; lanesKm += x;
      w[de] = sum;
    }
    this.cw = w; this.cwSum = sum;
    this.peakDemand = lanesKm; // vehicles at peak hour before cap
  }

  setTargetFraction(f) { this.target = Math.min(this.max, Math.round(this.peakDemand * f)); }

  pickDe() {
    const r = this.rand() * this.cwSum, w = this.cw;
    let lo = 0, hi = w.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (w[m] < r) lo = m + 1; else hi = m; }
    return lo;
  }

  /** index into the graph's flat successor arrays (see buildRoads), -1 when de has no successor */
  chooseNext(de) {
    const g = this.g, a = g.nextStart[de], b = g.nextStart[de + 1];
    if (a === b) return -1;
    const cw = g.nextCw, r = this.rand();
    for (let i = a; i < b; i++) if (r <= cw[i]) return i;
    return b - 1;
  }

  setNext(o) {
    const i = this.chooseNext(o.de);
    if (i < 0) { o.nde = -1; o.nTurn = 0; return; }
    o.nde = this.g.nextDe[i]; o.nTurn = this.g.nextTurn[i];
  }

  paint(o, cls) {
    const r = this.rand;
    const mix = MIX[cls] || MIX.default;
    let x = r(), t = 0;
    while (t < mix.length - 1 && x > mix[t]) { x -= mix[t]; t++; }
    const ty = TYPES[t];
    o.t = t; o.len = ty.len; o.wid = ty.wid; o.a = ty.a; o.maxV = ty.maxV || 40;
    o.v0f = 0.86 + r() * 0.24;
    const set = (dst, c) => { dst[0] = c[0]; dst[1] = c[1]; dst[2] = c[2]; };
    if (t === T.bus) { set(o.c0, BUS_COL[(r() * BUS_COL.length) | 0]); set(o.c2, [235, 235, 232]); }
    else if (t === T.truck) { set(o.c0, TRUCK_COL[(r() * TRUCK_COL.length) | 0]); set(o.c2, CAB_COL[(r() * CAB_COL.length) | 0]); }
    else {
      if (this.taxiCol && t === T.car && r() < 0.07) set(o.c0, this.taxiCol);
      else {
        let y = r() * PASTEL_SUM, k = 0;
        while (k < PASTEL.length - 1 && y > PASTEL[k][3]) { y -= PASTEL[k][3]; k++; }
        set(o.c0, PASTEL[k]);
      }
      set(o.c2, o.c0);
    }
    // tinted glass, a hint of the body colour
    o.c1[0] = 34 + o.c0[0] * 0.12; o.c1[1] = 44 + o.c0[1] * 0.12; o.c1[2] = 58 + o.c0[2] * 0.12;
  }

  /** place vehicle o on directed edge de at distance s */
  place(o, de, s, v) {
    const e = this.g.edges[de >> 1];
    o.de = de; o.s = s; o.v = v; o.stuck = 0;
    const lanes = e.lanes[de & 1];
    o.lane = lanes > 1 ? (this.rand() * lanes) | 0 : 0;
    this.setNext(o);
    this.mark(o);
  }

  spawn(initial) {
    let o = null;
    for (const c of this.v) if (!c.on) { o = c; break; }
    if (!o) return false;
    const g = this.g;
    let de = -1, s = 0;
    for (let tries = 0; tries < 6; tries++) {
      if (!initial && tries < 2 && g.entries.length && this.rand() < 0.5) {
        de = g.entries[(this.rand() * g.entries.length) | 0]; s = 0;
      } else {
        de = this.pickDe();
        s = this.rand() * g.edges[de >> 1].len;
      }
      if (this.clearAt(de, s, 14)) break;
      de = -1;
    }
    if (de < 0) return false;
    const e = g.edges[de >> 1];
    this.paint(o, e.cls);
    o.on = true;
    this.active++;
    this.place(o, de, s, e.speed * o.v0f * (initial ? 0.8 : 0.6));
    return true;
  }

  clearAt(de, s, gap) {
    const b = this.buckets[de], n = this.bucketN[de];
    if (!b) return true;
    for (let i = 0; i < n; i++) if (Math.abs(b[i].s - s) < gap) return false;
    return true;
  }

  despawn(o) { o.on = false; this.active--; this.mark(o); }

  fill() { for (let i = 0; i < this.target * 2 && this.active < this.target; i++) this.spawn(true); this.rebuildBuckets(); }

  // ---------------------------------------------------------------- per-frame
  /** queue a vehicle whose directed edge or on-state changed for re-filing at the next rebuild */
  mark(o) { if (!o.dq) { o.dq = true; this.dirtyQ.push(o); } }

  bucketAdd(de, o) {
    let b = this.buckets[de];
    if (!b) b = this.buckets[de] = [];
    const n = this.bucketN[de];
    if (n === b.length) b.push(o); else b[n] = o;
    this.bucketN[de] = n + 1;
    if (n === 0) { this.bucketPos[de] = this.nTouched; this.touched[this.nTouched++] = de; }
  }

  bucketRemove(de, o) {
    const b = this.buckets[de], n = this.bucketN[de];
    let i = 0;
    while (i < n && b[i] !== o) i++;
    if (i === n) return;
    for (; i < n - 1; i++) b[i] = b[i + 1];
    b[n - 1] = null;
    this.bucketN[de] = n - 1;
    if (n === 1) {
      const p = this.bucketPos[de], last = this.touched[--this.nTouched];
      this.touched[p] = last; this.bucketPos[last] = p; this.bucketPos[de] = -1;
    }
  }

  /** incremental: re-file changed vehicles, then one insertion-sort pass per bucket (s descending, front first) */
  rebuildBuckets() {
    const q = this.dirtyQ;
    for (let i = 0; i < q.length; i++) {
      const o = q[i];
      o.dq = false;
      const want = o.on ? o.de : -1;
      if (want === o.bde) continue;
      if (o.bde >= 0) this.bucketRemove(o.bde, o);
      if (want >= 0) this.bucketAdd(want, o);
      o.bde = want;
    }
    q.length = 0;
    for (let bi = 0; bi < this.nTouched; bi++) {
      const de = this.touched[bi], b = this.buckets[de], n = this.bucketN[de];
      for (let i = 1; i < n; i++) {
        const o = b[i];
        if (b[i - 1].s >= o.s) continue;
        let j = i;
        while (j > 0 && b[j - 1].s < o.s) { b[j] = b[j - 1]; j--; }
        b[j] = o;
      }
    }
  }

  step(dt, t) {
    if (dt <= 0) return;
    const g = this.g;
    // spawn / thin out toward the target
    this.rebuildBuckets();
    const deficit = this.target - this.active;
    if (deficit > 0) for (let k = 0, n = Math.max(3, Math.ceil(deficit / 15)); k < n && this.active < this.target; k++) this.spawn(false);
    const sub = dt > 0.25 ? Math.min(4, Math.ceil(dt / 0.25)) : 1;
    const h = dt / sub;
    for (let it = 0; it < sub; it++) {
      if (it > 0) this.rebuildBuckets();
      for (let bi = 0; bi < this.nTouched; bi++) {
        const de = this.touched[bi];
        const b = this.buckets[de], n = this.bucketN[de];
        const e = g.edges[de >> 1], L = e.len;
        const red = g.deTo(de).signal ? signalRed(g, de, t) : false;
        for (let k = 0; k < n; k++) {
          const o = b[k];
          if (!o.on || o.de !== de) continue; // moved / despawned earlier this step
          // leader in the same lane on this edge
          let gap = 1e9, vl = 0;
          for (let j = k - 1; j >= 0; j--) {
            const l = b[j];
            if (l.on && l.de === de && l.lane === o.lane) { gap = l.s - l.len - o.s; vl = l.v; break; }
          }
          if (gap > 1e8 && o.nde >= 0) {
            const nb = this.buckets[o.nde], nn = this.bucketN[o.nde];
            if (nb && nn) {
              const ne = g.edges[o.nde >> 1];
              const lane = Math.min(o.lane, ne.lanes[o.nde & 1] - 1);
              for (let j = nn - 1; j >= 0; j--) {
                const l = nb[j];
                if (l.on && l.de === o.nde && (l.lane === lane || nn === 1)) { gap = L - o.s + l.s - l.len; vl = l.v; break; }
              }
            }
          }
          // red light: stop line ~3 m before the junction (unless already committed)
          if (red) {
            const dStop = L - o.s - 3;
            if (dStop > -0.5 && dStop < gap && dStop > (o.v * o.v) / 14 - 1) { gap = dStop; vl = 0; }
          }
          // desired speed incl. slowing for turns
          let v0 = Math.min(e.speed * o.v0f, o.maxV);
          if (o.nTurn > 0.5) {
            const vt = o.nTurn > 1.2 ? 5 : 8.5;
            const vMax = Math.sqrt(vt * vt + 4 * Math.max(0, L - o.s));
            if (vMax < v0) v0 = vMax;
          } else if (o.nde < 0) {
            const vMax = Math.sqrt(9 + 4 * Math.max(0, L - o.s));
            if (vMax < v0) v0 = vMax;
          }
          // IDM
          const v = o.v, a = o.a;
          const sStar = 2.2 + Math.max(0, v * 1.3 + (v * (v - vl)) / (2 * Math.sqrt(a * 2.6)));
          const gg = gap < 0.1 ? 0.1 : gap;
          const r = v / v0;
          let acc = a * (1 - r * r * r * r - (sStar / gg) * (sStar / gg));
          if (acc < -9) acc = -9;
          o.braking = acc < -0.6 || (v < 0.5 && gap < 12) ? 1 : 0;
          let nv = v + acc * h;
          if (nv < 0) nv = 0;
          let ds = nv * h;
          if (gap < 1e8 && ds > gap - 0.3) ds = Math.max(0, gap - 0.3), nv = Math.min(nv, vl);
          o.v = nv;
          o.s += ds;
          o.stuck = nv < 0.2 && !red ? o.stuck + h : 0;
          if (o.stuck > 75) { this.respawn(o); continue; }
          while (o.on && o.s >= g.edges[o.de >> 1].len) this.advance(o);
        }
      }
    }
  }

  advance(o) {
    const g = this.g, L = g.edges[o.de >> 1].len;
    if (o.nde < 0) {
      const kind = g.exitKind[o.de];
      if (kind === 2 && this.active <= this.target) {
        // U-turn at a dead end
        o.de ^= 1; o.s = Math.min(o.s - L, 1); o.v *= 0.3; o.lane = 0;
        this.setNext(o);
        this.mark(o);
        return;
      }
      this.respawn(o);
      return;
    }
    const ne = g.edges[o.nde >> 1];
    const lanes = ne.lanes[o.nde & 1];
    const oldLanes = g.edges[o.de >> 1].lanes[o.de & 1];
    o.s -= L; o.de = o.nde;
    this.mark(o);
    if (lanes !== oldLanes) o.lane = lanes > 1 ? (this.rand() * lanes) | 0 : 0;
    if (o.lane >= lanes) o.lane = lanes - 1;
    // merging: if another vehicle already occupies our entry spot, take a free lane or tuck in behind
    const b = this.buckets[o.de], n = this.bucketN[o.de];
    if (b && n) {
      let tail = null;
      for (let j = n - 1; j >= 0; j--) { const l = b[j]; if (l !== o && l.de === o.de && l.lane === o.lane) { tail = l; break; } }
      if (tail && tail.s - tail.len < o.s + 0.5) {
        let moved = false;
        for (let k = 0; k < lanes && !moved; k++) {
          if (k === o.lane) continue;
          let free = true;
          for (let j = 0; j < n; j++) { const l = b[j]; if (l.de === o.de && l.lane === k && Math.abs(l.s - o.s) < l.len + o.len) { free = false; break; } }
          if (free) { o.lane = k; moved = true; }
        }
        if (!moved) { o.s = Math.max(0, Math.min(o.s, tail.s - tail.len - 0.5)); o.v = Math.min(o.v, tail.v); }
      }
    }
    this.setNext(o);
  }

  respawn(o) {
    this.despawn(o);
    if (this.active < this.target) this.spawn(false);
  }

  // ---------------------------------------------------------------- pose + draw
  /** computes world pose (ENU) for every active vehicle; returns nothing */
  pose() {
    const g = this.g, side = this.side;
    for (const o of this.v) {
      if (!o.on) continue;
      // stationary (queued / at a red light): pose unchanged since last frame
      if (o.s === o.ps && o.de === o.pde && o.lane === o.plane) continue;
      o.ps = o.s; o.pde = o.de; o.plane = o.lane;
      const e = g.edges[o.de >> 1], fwd = (o.de & 1) === 0;
      const u = fwd ? o.s : e.len - o.s;
      const p = e.pts;
      const i = segAt(e, u);
      const c0 = e.cum[i], sl = e.cum[i + 1] - c0 || 1, f = Math.min(1, Math.max(0, (u - c0) / sl));
      const x = p[i * 3] + (p[i * 3 + 3] - p[i * 3]) * f, y = p[i * 3 + 1] + (p[i * 3 + 4] - p[i * 3 + 1]) * f;
      const zg = p[i * 3 + 2] + (p[i * 3 + 5] - p[i * 3 + 2]) * f;
      // smoothed tangent from +-3 m
      const ua = Math.max(0, u - 3), ub = Math.min(e.len, u + 3);
      const ia = segAt(e, ua), ib = segAt(e, ub);
      const fa = Math.min(1, Math.max(0, (ua - e.cum[ia]) / (e.cum[ia + 1] - e.cum[ia] || 1)));
      const fb = Math.min(1, Math.max(0, (ub - e.cum[ib]) / (e.cum[ib + 1] - e.cum[ib] || 1)));
      let tx = (p[ib * 3] + (p[ib * 3 + 3] - p[ib * 3]) * fb) - (p[ia * 3] + (p[ia * 3 + 3] - p[ia * 3]) * fa);
      let ty = (p[ib * 3 + 1] + (p[ib * 3 + 4] - p[ib * 3 + 1]) * fb) - (p[ia * 3 + 1] + (p[ia * 3 + 4] - p[ia * 3 + 1]) * fa);
      const tl = Math.hypot(tx, ty) || 1;
      tx /= tl; ty /= tl;
      if (!fwd) { tx = -tx; ty = -ty; }
      const lanes = e.lanes[o.de & 1];
      const off = side * (e.twoWay ? (o.lane + 0.5) * LANE_W : (o.lane - (lanes - 1) / 2) * LANE_W);
      // right of travel direction = (ty, -tx)
      o.x = x + ty * off; o.y = y - tx * off;
      let hh;
      if (e.bridgeH) hh = e.bridgeH;
      else if (e.h0 || e.h1) hh = Math.max(e.h0 * Math.max(0, 1 - u / e.ramp), e.h1 * Math.max(0, 1 - (e.len - u) / e.ramp));
      else hh = 0;
      o.z = zg + hh + 0.06;
      o.fx = tx; o.fy = ty;
      o.hidden = e.tunnel;
    }
  }

  draw(mesh, camX, camY, maxD) {
    const md2 = maxD * maxD;
    for (const o of this.v) {
      if (!o.on || o.hidden) continue;
      const dx = o.x - camX, dy = o.y - camY;
      if (dx * dx + dy * dy > md2) continue;
      const ty = TYPES[o.t], fx = o.fx, fy = o.fy;
      for (const bx of ty.boxes) {
        const c = bx[6] === 0 ? o.c0 : bx[6] === 1 ? o.c1 : o.c2;
        const cx = bx[0], cy = bx[1];
        mesh.box(o.x + fx * cx - fy * cy, o.y + fy * cx + fx * cy, o.z + bx[2], fx, fy, bx[3], bx[4], bx[5], c[0], c[1], c[2], 0);
      }
    }
  }
}
