// Time-parameterized vehicle routes: cubic Bezier legs between poses (+ waits), resampled to a
// polyline with cumulative arc length so leaders and trailers move at a uniform speed along it.
// All coordinates are airport-local metres (x east, y north); headings are compass degrees.

const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const N_PER = 14;
const norm360 = a => ((a % 360) + 360) % 360;
const angDiff = (a, b) => ((b - a) % 360 + 540) % 360 - 180;

/** Aircraft-relative frame: a = metres forward of the stand point, c = metres to the right. */
export class Frame {
  constructor(x, y, hdg) { this.set(x, y, hdg); }
  set(x, y, hdg) {
    this.x = x; this.y = y; this.hdg = hdg;
    const h = hdg * D2R;
    this.fx = Math.sin(h); this.fy = Math.cos(h); this.rx = Math.cos(h); this.ry = -Math.sin(h);
    return this;
  }
  px(a, c) { return this.x + this.fx * a + this.rx * c; }
  py(a, c) { return this.y + this.fy * a + this.ry * c; }
  /** relative heading (0 = along the nose, +90 = facing right) -> compass */
  h(rel) { return norm360(this.hdg + rel); }
}

/**
 * Build a route from poses. Pose: {x, y, h, dir?(+1 fwd / -1 reverse into this pose), v?, ease?}
 * wait: {wait: seconds}. Returns a Path whose t=0 is the first pose.
 */
export class Path {
  constructor(steps, vDefault = 6) {
    const segs = [];
    let prev = null;
    for (const st of steps) {
      if (st.wait != null) { segs.push({ wait: st.wait }); continue; }
      if (prev) segs.push({ a: prev, b: st, dir: st.dir || 1, v: st.v || vDefault, ease: st.ease || 0 });
      prev = st;
    }
    this.start = steps.find(s => s.wait == null);
    // geometry
    let n = 0;
    for (const s of segs) n += s.wait != null ? 1 : N_PER + 1;
    this.px = new Float64Array(n); this.py = new Float64Array(n); this.ph = new Float64Array(n); this.ps = new Float64Array(n);
    this.sS = []; this.sL = []; this.sT0 = []; this.sT1 = []; this.sEase = []; this.sDir = []; this.sI0 = []; this.sI1 = []; this.sHold = [];
    let k = 0, sAcc = 0, tAcc = 0, lastH = this.start ? this.start.h : 0, lastX = this.start?.x || 0, lastY = this.start?.y || 0;
    for (const s of segs) {
      if (s.wait != null) {
        this.px[k] = lastX; this.py[k] = lastY; this.ph[k] = lastH; this.ps[k] = sAcc;
        this.sS.push(sAcc); this.sL.push(0); this.sT0.push(tAcc); tAcc += s.wait; this.sT1.push(tAcc);
        this.sEase.push(3); this.sDir.push(1); this.sI0.push(k); this.sI1.push(k); this.sHold.push(lastH);
        k++;
        continue;
      }
      const A = s.a, B = s.b, dir = s.dir;
      const ta = (A.h + (dir < 0 ? 180 : 0)) * D2R, tb = (B.h + (dir < 0 ? 180 : 0)) * D2R;
      const d = Math.hypot(B.x - A.x, B.y - A.y);
      const hl = d * 0.38;
      const c1x = A.x + Math.sin(ta) * hl, c1y = A.y + Math.cos(ta) * hl;
      const c2x = B.x - Math.sin(tb) * hl, c2y = B.y - Math.cos(tb) * hl;
      const i0 = k, s0 = sAcc;
      let ox = A.x, oy = A.y;
      for (let j = 0; j <= N_PER; j++) {
        const u = j / N_PER, w = 1 - u;
        const x = w * w * w * A.x + 3 * w * w * u * c1x + 3 * w * u * u * c2x + u * u * u * B.x;
        const y = w * w * w * A.y + 3 * w * w * u * c1y + 3 * w * u * u * c2y + u * u * u * B.y;
        // tangent
        const dx = 3 * w * w * (c1x - A.x) + 6 * w * u * (c2x - c1x) + 3 * u * u * (B.x - c2x);
        const dy = 3 * w * w * (c1y - A.y) + 6 * w * u * (c2y - c1y) + 3 * u * u * (B.y - c2y);
        let h = Math.hypot(dx, dy) > 1e-6 ? Math.atan2(dx, dy) * R2D : (j ? this.ph[k - 1] : A.h);
        if (dir < 0) h += 180;
        if (j) sAcc += Math.hypot(x - ox, y - oy);
        this.px[k] = x; this.py[k] = y; this.ph[k] = norm360(h); this.ps[k] = sAcc;
        ox = x; oy = y; k++;
      }
      const L = sAcc - s0;
      const ease = s.ease; // 0 in-out, 1 out (arrive at speed 0), 2 in, 3 linear
      const f = ease === 0 ? 1.5 : ease === 3 ? 1 : 2;
      const T = Math.max(1.2, (L / s.v) * f * 0.75 + 0.6);
      this.sS.push(s0); this.sL.push(L); this.sT0.push(tAcc); tAcc += T; this.sT1.push(tAcc);
      this.sEase.push(ease); this.sDir.push(dir); this.sI0.push(i0); this.sI1.push(k - 1); this.sHold.push(null);
      lastH = B.h; lastX = B.x; lastY = B.y;
    }
    this.n = k;
    this.dur = tAcc;
    this.len = sAcc;
    this.segCount = this.sS.length;
  }

  /** time of the start of segment i (seconds from path start) */
  segStart(i) { return this.sT0[i]; }

  /** arc length along the path at tRel */
  sAt(tRel) {
    const n = this.segCount;
    if (!n) return 0;
    if (tRel <= 0) return 0;
    for (let i = 0; i < n; i++) {
      if (tRel <= this.sT1[i]) {
        const T = this.sT1[i] - this.sT0[i];
        const u = T > 0 ? (tRel - this.sT0[i]) / T : 1;
        const e = this.sEase[i];
        const g = e === 0 ? u * u * (3 - 2 * u) : e === 1 ? 1 - (1 - u) * (1 - u) : e === 2 ? u * u : u;
        return this.sS[i] + this.sL[i] * g;
      }
    }
    return this.len;
  }

  /** segment index at tRel (-1 before, segCount after) */
  segAt(tRel) {
    if (tRel < 0) return -1;
    for (let i = 0; i < this.segCount; i++) if (tRel <= this.sT1[i]) return i;
    return this.segCount;
  }

  /** pose at arc length s -> out {x, y, h} (heading of the vehicle, honouring reverse legs) */
  atS(s, out) {
    const ps = this.ps, n = this.n;
    if (n === 0) { out.x = 0; out.y = 0; out.h = 0; return out; }
    if (s <= 0) { out.x = this.px[0]; out.y = this.py[0]; out.h = this.ph[0]; return out; }
    if (s >= ps[n - 1]) { out.x = this.px[n - 1]; out.y = this.py[n - 1]; out.h = this.ph[n - 1]; return out; }
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ps[m] <= s) lo = m; else hi = m; }
    const ds = ps[hi] - ps[lo];
    const f = ds > 1e-6 ? (s - ps[lo]) / ds : 0;
    out.x = this.px[lo] + (this.px[hi] - this.px[lo]) * f;
    out.y = this.py[lo] + (this.py[hi] - this.py[lo]) * f;
    out.h = norm360(this.ph[lo] + angDiff(this.ph[lo], this.ph[hi]) * f);
    return out;
  }

  /** pose at time tRel; out.moving = speed > 0 */
  at(tRel, out) {
    const s = this.sAt(tRel);
    this.atS(s, out);
    // during a wait keep the heading the vehicle arrived with (avoids a snap at zero-length legs)
    const i = this.segAt(tRel);
    if (i >= 0 && i < this.segCount && this.sHold[i] != null) out.h = this.ph[this.sI0[i]];
    out.moving = i >= 0 && i < this.segCount && this.sL[i] > 0;
    out.s = s;
    return out;
  }
}

/** Convenience: pose in an aircraft frame. */
export const P = (F, a, c, rel, extra) => ({ x: F.px(a, c), y: F.py(a, c), h: F.h(rel), ...extra });
