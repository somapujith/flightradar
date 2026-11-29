// Trains on rail routes: timetable-driven (a pure function of the clock, so every viewer sees the
// same trains), multi-car consists articulated along the curved track (each car sits on two bogie
// points), acceleration/braking at termini, dwell + turnback, double-track running on the
// country's side and frequent airport people movers. Warm-lit windows and head/tail lights at night.
import { segAt } from "./graph.js";

// per kind: cruise speed (m/s), cars, car length, width, height, accel, headway (s, per direction), dwell, colours
const KIND = {
  rail: { v: 31, cars: 8, len: 23, w: 2.9, h: 3.9, a: 0.6, hw: 540, dwell: 70, body: [236, 238, 240], band: [52, 62, 78], roof: [150, 156, 166], accent: [214, 76, 70] },
  freight: { v: 19, cars: 20, len: 15, w: 2.9, h: 3.6, a: 0.25, hw: 2700, dwell: 0, body: [150, 112, 88], band: [124, 96, 78], roof: [110, 90, 76], accent: [70, 110, 160] },
  subway: { v: 21, cars: 6, len: 18.5, w: 2.8, h: 3.5, a: 0.9, hw: 330, dwell: 45, body: [206, 212, 220], band: [44, 52, 64], roof: [168, 174, 184], accent: [76, 128, 214] },
  light_rail: { v: 16, cars: 2, len: 27, w: 2.65, h: 3.4, a: 1.0, hw: 420, dwell: 40, body: [240, 240, 236], band: [46, 56, 70], roof: [180, 186, 194], accent: [96, 186, 150] },
  tram: { v: 11, cars: 3, len: 10.5, w: 2.5, h: 3.3, a: 1.0, hw: 480, dwell: 30, body: [226, 84, 76], band: [48, 56, 68], roof: [214, 214, 210], accent: [246, 210, 96] },
  monorail: { v: 13, cars: 3, len: 12.5, w: 2.9, h: 3.4, a: 1.0, hw: 150, dwell: 35, body: [242, 244, 246], band: [40, 52, 66], roof: [196, 202, 210], accent: [64, 172, 196] },
};
const GAP = 1.2;
const WARM = [255, 222, 160];

function hash(n) { n = Math.imul(n ^ (n >>> 16), 0x45d9f3b); n = Math.imul(n ^ (n >>> 16), 0x45d9f3b); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; }

/** motion profile from rest/at speed to rest/at speed over distance D */
function profile(D, vc, a, startMoving, endMoving) {
  let ta = startMoving ? 0 : vc / a, td = endMoving ? 0 : vc / a;
  let da = 0.5 * a * ta * ta, dd = 0.5 * a * td * td;
  if (da + dd > D) {
    // never reaches cruise: scale peak speed down
    const k = Math.sqrt(D / (da + dd));
    vc *= k; ta *= k; td *= k; da *= k * k; dd *= k * k;
  }
  const dc = D - da - dd, tc = dc / vc;
  return { vc, a, ta, td, da, dd, dc, tc, T: ta + tc + td, startMoving, endMoving };
}
function profPos(p, t) {
  if (t <= 0) return 0;
  if (t < p.ta) return 0.5 * p.a * t * t;
  t -= p.ta;
  if (t < p.tc) return p.da + p.vc * t;
  t -= p.tc;
  if (t < p.td) return p.da + p.dc + p.vc * t - 0.5 * p.a * t * t;
  return p.da + p.dc + p.dd;
}

export class Trains {
  constructor(rg, opts) {
    this.rg = rg;
    this.leftRail = !!opts.leftRail;
    this.services = [];
    this.lights = []; // filled per frame: [x,y,z,kind(0 head,1 tail,2 window)]
    for (const r of rg.routes) {
      let kindKey = r.freight ? "freight" : r.kind;
      const K = KIND[kindKey] || KIND.rail;
      // airport people movers: short consists
      const cars = r.kind === "monorail" || (r.kind === "light_rail" && r.len < 4000) ? Math.min(K.cars, r.len < 1500 ? 2 : 3) : K.cars;
      const trainLen = cars * K.len + (cars - 1) * GAP;
      if (r.len < trainLen * 1.6 && !r.loop) continue;
      const seed = (r.id + 1) * 7919 + Math.round(r.len);
      if (r.loop) {
        const n = Math.max(1, Math.min(6, Math.round(r.len / (K.v * K.hw * 0.6))));
        this.services.push({ r, K, cars, trainLen, loop: true, n, phase: hash(seed) * r.len });
        continue;
      }
      let dirs;
      if (r.twinSide === 0) dirs = [1, -1];
      else {
        const rightRunning = !this.leftRail;
        // neighbour track on our left => we are the right-hand track when travelling forward
        dirs = [(r.twinSide > 0) === rightRunning ? 1 : -1];
      }
      const hw = K.hw * (0.85 + 0.3 * hash(seed + 3));
      const phase = hash(seed + 11) * hw;
      for (const dir of dirs) {
        // start/end behaviour in travel direction
        const sb = dir > 0 ? r.startBoundary : r.endBoundary;
        const eb = dir > 0 ? r.endBoundary : r.startBoundary;
        const x0 = sb ? 0 : trainLen + 8;
        const x1 = eb ? r.len + trainLen + 5 : r.len - 8;
        if (x1 - x0 < 50) continue;
        const p = profile(x1 - x0, K.v, K.a, sb, eb);
        const dwell = eb ? 0 : K.dwell;
        this.services.push({ r, K, cars, trainLen, loop: false, dir, x0, x1, p, dur: p.T + dwell, hw, phase, dwell });
      }
      // single track shuttles: the return trip leaves as the inbound one arrives
      const sv = this.services;
      if (dirs.length === 2 && sv.length >= 2 && sv[sv.length - 1].r === r && sv[sv.length - 2].r === r) {
        const f = sv[sv.length - 2], b = sv[sv.length - 1];
        b.phase = f.phase + f.p.T + f.dwell * 0.5;
      }
    }
    this.count = 0;
  }

  /** local service level (headway multiplier, or 0 = no service) */
  static level(kind, hour) {
    const night = hour >= 1 && hour < 5;
    if (kind === "monorail") return night ? 2 : 1;
    if (night) return 0;
    const peak = (hour >= 7 && hour < 9.5) || (hour >= 16.5 && hour < 19);
    const late = hour >= 22 || hour < 6;
    return peak ? 0.8 : late ? 1.6 : 1;
  }

  // position on route at distance s (clamped) -> writes into out[0..2], returns tunnel flag
  routePoint(r, s, out) {
    const i = segAt(r, s), p = r.pts;
    const c0 = r.cum[i], sl = r.cum[i + 1] - c0 || 1, f = Math.min(1, Math.max(0, (s - c0) / sl));
    out[0] = p[i * 3] + (p[i * 3 + 3] - p[i * 3]) * f;
    out[1] = p[i * 3 + 1] + (p[i * 3 + 4] - p[i * 3 + 1]) * f;
    out[2] = p[i * 3 + 2] + (p[i * 3 + 5] - p[i * 3 + 2]) * f + r.hgt[i] + (r.hgt[i + 1] - r.hgt[i]) * f;
    return r.tun[i] && r.tun[i + 1];
  }

  /** draws every train at clock time t (seconds), local hour, night 0..1 */
  draw(mesh, t, hour, night, lightsOut) {
    this.count = 0;
    this.nSeen = 0;
    let nl = 0;
    const A = this._a || (this._a = [0, 0, 0]), B = this._b || (this._b = [0, 0, 0]);
    for (const sv of this.services) {
      const lvl = Trains.level(sv.r.kind, hour);
      if (!lvl) continue;
      if (sv.loop) {
        const L = sv.r.len;
        for (let i = 0; i < sv.n; i++) {
          const head = ((t * sv.K.v * 0.8 + sv.phase + (i * L) / sv.n) % L + L) % L;
          nl = this.drawTrain(mesh, sv, head, 1, true, night, lightsOut, nl, A, B);
        }
        continue;
      }
      const hw = sv.hw * lvl;
      // trips that departed within the last `dur` seconds
      const kLast = Math.floor((t - sv.phase) / hw), kFirst = Math.floor((t - sv.phase - sv.dur) / hw) + 1;
      for (let k = Math.max(kFirst, kLast - 12); k <= kLast; k++) {
        const tau = t - (sv.phase + k * hw);
        if (tau < 0 || tau > sv.dur) continue;
        const x = sv.x0 + profPos(sv.p, tau);
        nl = this.drawTrain(mesh, sv, x, sv.dir, false, night, lightsOut, nl, A, B);
      }
    }
    this.nLights = nl;
  }

  drawTrain(mesh, sv, headX, dir, loop, night, L, nl, A, B) {
    const r = sv.r, K = sv.K, len = r.len;
    this.count++;
    const bandE = night > 0.25 ? 200 : 0;
    const band = bandE ? WARM : K.band;
    let firstVisible = true;
    for (let c = 0; c < sv.cars; c++) {
      let xf = headX - c * (K.len + GAP), xr = xf - K.len;
      if (loop) { xf = ((xf % len) + len) % len; xr = ((xr % len) + len) % len; }
      else if (xr < 0 || xf > len) continue;
      const sf = dir > 0 ? xf : len - xf, sr = dir > 0 ? xr : len - xr;
      const tf = this.routePoint(r, sf, A), tr = this.routePoint(r, sr, B);
      if (tf || tr) continue;
      let fx = A[0] - B[0], fy = A[1] - B[1];
      const fl = Math.hypot(fx, fy);
      if (fl < K.len * 0.5) continue; // wrapped loop seam
      fx /= fl; fy /= fl;
      const cx = (A[0] + B[0]) / 2, cy = (A[1] + B[1]) / 2, cz = (A[2] + B[2]) / 2 + 0.35;
      const hb = K.h * 0.5, hw = K.h * 0.28, hr = K.h * 0.22 - 0.35;
      if (c === 0 && this.nSeen < 32) {
        // remember visible lead cars (debug camera / add-on API), no allocation after warm-up
        const q = this.seen || (this.seen = []);
        const h = q[this.nSeen] || (q[this.nSeen] = { x: 0, y: 0, z: 0, fx: 1, fy: 0, kind: "" });
        h.x = cx; h.y = cy; h.z = cz; h.fx = fx; h.fy = fy; h.kind = r.kind;
        this.nSeen++;
      }
      mesh.box(cx, cy, cz, fx, fy, K.len, K.w, hb, K.body[0], K.body[1], K.body[2], 0);
      mesh.box(cx, cy, cz + hb, fx, fy, K.len - 0.2, K.w, hw, band[0], band[1], band[2], bandE);
      mesh.box(cx, cy, cz + hb + hw, fx, fy, K.len - 0.4, K.w * 0.92, hr, K.roof[0], K.roof[1], K.roof[2], 0);
      // accent stripe low on the body
      mesh.box(cx, cy, cz + hb * 0.55, fx, fy, K.len + 0.02, K.w + 0.04, hb * 0.18, K.accent[0], K.accent[1], K.accent[2], 0);
      if (L && night > 0.05 && nl + 3 <= L.length / 4) {
        if (firstVisible && c === 0) { L[nl * 4] = A[0]; L[nl * 4 + 1] = A[1]; L[nl * 4 + 2] = A[2] + 1.4; L[nl * 4 + 3] = 0; nl++; }
        if (c === sv.cars - 1) { L[nl * 4] = B[0]; L[nl * 4 + 1] = B[1]; L[nl * 4 + 2] = B[2] + 1.4; L[nl * 4 + 3] = 1; nl++; }
        L[nl * 4] = cx; L[nl * 4 + 1] = cy; L[nl * 4 + 2] = cz + hb + hw * 0.5; L[nl * 4 + 3] = 2; nl++;
      }
      firstVisible = false;
    }
    return nl;
  }

  /** static elevated guideway boxes for people movers (drawn every frame from a cached list) */
  guideway() {
    const out = [];
    for (const r of this.rg.routes) {
      if (r.kind !== "monorail") continue;
      let lastCol = -1e9;
      for (let i = 0; i < r.cum.length - 1; i++) {
        const p = r.pts, h0 = r.hgt[i], h1 = r.hgt[i + 1];
        if (h0 < 2 && h1 < 2) continue;
        if (r.tun[i]) continue;
        const ax = p[i * 3], ay = p[i * 3 + 1], bx = p[i * 3 + 3], by = p[i * 3 + 4];
        const l = Math.hypot(bx - ax, by - ay);
        if (l < 0.3) continue;
        const fx = (bx - ax) / l, fy = (by - ay) / l;
        const zg = (p[i * 3 + 2] + p[i * 3 + 5]) / 2, h = (h0 + h1) / 2;
        out.push([(ax + bx) / 2, (ay + by) / 2, zg + h - 1.0, fx, fy, l + 0.6, 3.4, 1.35, 200, 204, 208, 0]);
        for (let s = Math.max(r.cum[i], lastCol + 32); s < r.cum[i + 1]; s += 32) {
          const f = (s - r.cum[i]) / l;
          out.push([ax + (bx - ax) * f, ay + (by - ay) * f, zg, fx, fy, 1.3, 1.3, h - 1.0, 186, 190, 196, 0]);
          lastCol = s;
        }
      }
    }
    return out;
  }
}
