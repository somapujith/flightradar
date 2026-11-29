// Time-parameterized ground movement (pushback, taxi, lineup, runway exit, taxi-in).
import { fromLocal, clamp, norm360, angDiff } from "../core/geo.js";

const TAXI_V = 8.5, TURN_V = 3.6, PUSH_V = 1.3, ACC = 0.7;
const HDG_RATE = 8 * Math.PI / 180; // max yaw rate (rad/s) while taxiing / pushing
const LAT_ACC = 1.2;                // max lateral acceleration in turns (m/s^2)

/**
 * wps: [{x, y, rev?, dwell?, v?, phase?}] in airport-local meters. Reverse segments are flown
 * tail-first (pushback). Corners of forward segments are filleted for smooth turns.
 * `dwell` stops the aircraft at that vertex for the given seconds.
 * Each segment uses a trapezoidal speed profile (accelerate / cruise / decelerate at ACC),
 * so position, speed and heading are continuous everywhere.
 */
export class GroundPath {
  constructor(ap, wps, phaseCode, startV = 0, endV = 0) {
    this.ap = ap;
    const pts = fillet(dedupe(wps));
    const n = pts.length;
    this.n = n;
    this.x = new Float64Array(n); this.y = new Float64Array(n); this.s = new Float64Array(n);
    this.hdg = new Float64Array(n); this.v = new Float64Array(n);
    this.tIn = new Float64Array(n); this.tOut = new Float64Array(n);
    this.rev = new Uint8Array(n); this.phase = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.x[i] = pts[i].x; this.y[i] = pts[i].y; this.rev[i] = pts[i].rev ? 1 : 0;
      this.phase[i] = pts[i].phase ?? phaseCode;
      if (i) this.s[i] = this.s[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
    // segment headings (nose direction) -> vertex headings
    const segH = [];
    for (let i = 0; i < n - 1; i++) {
      let h = norm360(Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y) * 180 / Math.PI);
      if (pts[i + 1].rev) h = norm360(h + 180);
      segH.push(h);
    }
    for (let i = 0; i < n; i++) {
      const a = segH[Math.max(0, i - 1)], b = segH[Math.min(n - 2, i)];
      this.hdg[i] = n < 2 ? (pts[0]?.hdg ?? 0) : i === 0 ? b : i === n - 1 ? a : (pts[i].rev !== pts[i + 1].rev ? b : norm360(a + angDiff(a, b) / 2));
    }
    // per-segment speed caps: commanded speed, yaw-rate and lateral-acceleration limits
    const segV = new Float64Array(Math.max(0, n - 1));
    for (let i = 0; i < n - 1; i++) {
      const ds = this.s[i + 1] - this.s[i];
      let c = pts[i + 1].v ?? (pts[i + 1].rev ? PUSH_V : TAXI_V);
      const dh = Math.abs(angDiff(this.hdg[i], this.hdg[i + 1])) * Math.PI / 180;
      if (dh > 1e-4 && ds > 0) c = Math.min(c, Math.max(0.005, (ds * HDG_RATE) / dh), Math.max(0.3, Math.sqrt(LAT_ACC * ds / dh)));
      segV[i] = c;
    }
    // vertex speed caps
    const cap = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let c = Math.min(i > 0 ? segV[i - 1] : Infinity, i < n - 1 ? segV[i] : Infinity);
      if (i > 0 && i < n - 1) {
        const turn = Math.abs(angDiff(segH[i - 1], segH[i]));
        if (turn > 35) c = Math.min(c, TURN_V); else if (turn > 12) c = Math.min(c, 5.5);
        if (pts[i].rev !== pts[i + 1].rev) c = 0;
      }
      if (pts[i].dwell) c = 0;
      cap[i] = Number.isFinite(c) ? c : 0;
    }
    cap[0] = Math.min(cap[0], startV);
    cap[n - 1] = Math.min(cap[n - 1], endV);
    // forward / backward passes (accel limit)
    const v = this.v;
    v[0] = cap[0];
    for (let i = 1; i < n; i++) v[i] = Math.min(cap[i], Math.sqrt(v[i - 1] ** 2 + 2 * ACC * (this.s[i] - this.s[i - 1])));
    for (let i = n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * ACC * (this.s[i + 1] - this.s[i])));
    // trapezoidal profile per segment
    this.vp = new Float64Array(Math.max(0, n - 1));
    this.pivot = new Float64Array(Math.max(0, n - 1)); // >0: (near) zero-length segment turned on the spot, seconds
    let t = 0;
    for (let i = 0; i < n; i++) {
      this.tIn[i] = t;
      t += pts[i].dwell || 0;
      this.tOut[i] = t;
      if (i === n - 1) break;
      const ds = this.s[i + 1] - this.s[i], v0 = v[i], v1 = v[i + 1];
      let vp = Math.min(segV[i], Math.sqrt(ACC * ds + (v0 * v0 + v1 * v1) / 2));
      vp = Math.max(vp, v0, v1, 1e-4);
      this.vp[i] = vp;
      // a heading change never faster than HDG_RATE: tiny / zero-length segments become a pivot
      const tk = segTime(ds, v0, v1, vp), tmin = Math.abs(angDiff(this.hdg[i], this.hdg[i + 1])) * Math.PI / 180 / HDG_RATE;
      if (tk < tmin && ds < 1) { this.pivot[i] = tmin; t += tmin; } else t += tk;
    }
    this.dur = t;
    this.endHdg = this.hdg[n - 1];
  }

  /** tRel seconds -> fills out {lat, lon, hdg, gs, phase, rev, x, y} */
  sample(tRel, out) {
    const n = this.n;
    let x, y, h, v, ph, rv;
    // find vertex i with tIn[i] <= tRel (last such)
    let i;
    if (tRel <= 0) i = 0;
    else if (tRel >= this.tIn[n - 1]) i = n - 1;
    else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (this.tIn[m] <= tRel) lo = m; else hi = m; } i = lo; }
    if (i >= n - 1 || tRel <= this.tOut[i]) {
      // at a vertex (dwelling, start or end)
      // (dwell vertices are capped to v = 0, so v[i] is the speed while sitting here)
      x = this.x[i]; y = this.y[i]; h = this.hdg[i]; ph = this.phase[i]; rv = this.rev[Math.min(n - 1, i + 1)];
      v = this.v[i];
    } else {
      const ds = this.s[i + 1] - this.s[i];
      let d, vv;
      if (this.pivot[i] > 0) { const fp = clamp((tRel - this.tOut[i]) / this.pivot[i], 0, 1); d = ds * fp; vv = ds / this.pivot[i]; }
      else [d, vv] = segPos(tRel - this.tOut[i], ds, this.v[i], this.v[i + 1], this.vp[i]);
      const g = ds > 0 ? clamp(d / ds, 0, 1) : this.pivot[i] > 0 ? clamp((tRel - this.tOut[i]) / this.pivot[i], 0, 1) : 1;
      x = this.x[i] + (this.x[i + 1] - this.x[i]) * g;
      y = this.y[i] + (this.y[i + 1] - this.y[i]) * g;
      h = norm360(this.hdg[i] + angDiff(this.hdg[i], this.hdg[i + 1]) * g);
      v = vv;
      ph = this.phase[i + 1];
      rv = this.rev[i + 1];
    }
    const [lat, lon] = fromLocal(this.ap.lat, this.ap.lon, x, y);
    out.lat = lat; out.lon = lon; out.hdg = h; out.gs = Math.max(0, v); out.phase = ph; out.rev = rv;
    out.x = x; out.y = y;
    return out;
  }
}

function segTime(ds, v0, v1, vp) {
  if (ds <= 0) return 0;
  const da = Math.max(0, (vp * vp - v0 * v0) / (2 * ACC)), dd = Math.max(0, (vp * vp - v1 * v1) / (2 * ACC));
  const dc = Math.max(0, ds - da - dd);
  return (vp - v0) / ACC + (vp - v1) / ACC + dc / vp;
}

/** distance travelled and speed at time tau into a trapezoidal segment */
function segPos(tau, ds, v0, v1, vp) {
  const ta = (vp - v0) / ACC, da = (vp * vp - v0 * v0) / (2 * ACC);
  const dd = (vp * vp - v1 * v1) / (2 * ACC), td = (vp - v1) / ACC;
  const dc = Math.max(0, ds - da - dd), tc = dc / vp;
  if (tau <= 0) return [0, v0];
  if (tau < ta) return [v0 * tau + 0.5 * ACC * tau * tau, v0 + ACC * tau];
  if (tau < ta + tc) return [da + vp * (tau - ta), vp];
  const u = Math.min(td, tau - ta - tc);
  return [Math.min(ds, da + dc + vp * u - 0.5 * ACC * u * u), Math.max(v1, vp - ACC * u)];
}

function dedupe(w) {
  const out = [];
  for (const p of w) {
    const q = out[out.length - 1];
    if (q && Math.hypot(q.x - p.x, q.y - p.y) < (p.rev || q.rev ? 0.5 : 2.5)) {
      // merge: keep the earlier position, the later attributes, and the longest dwell
      const dwell = Math.max(q.dwell || 0, p.dwell || 0);
      Object.assign(q, { ...p, x: q.x, y: q.y, rev: q.rev ?? p.rev, phase: q.rev ? q.phase : p.phase ?? q.phase });
      if (dwell) q.dwell = dwell;
      continue;
    }
    out.push({ ...p });
  }
  return out;
}

/** Replace sharp forward corners with a quadratic Bezier arc. */
function fillet(w) {
  if (w.length < 3) return w;
  const out = [w[0]];
  let prev = w[0]; // last emitted point (fillets shorten the incoming leg)
  for (let i = 1; i < w.length - 1; i++) {
    const a = prev, b = w[i], c = w[i + 1];
    if (b.rev || c.rev || b.dwell) { out.push(b); prev = b; continue; }
    const l1 = Math.hypot(b.x - a.x, b.y - a.y), l2 = Math.hypot(c.x - b.x, c.y - b.y);
    const h1 = Math.atan2(b.x - a.x, b.y - a.y), h2 = Math.atan2(c.x - b.x, c.y - b.y);
    const turn = Math.abs(((h2 - h1) * 180 / Math.PI + 540) % 360 - 180);
    if (turn < 8 || l1 < 4 || l2 < 4) { out.push(b); prev = b; continue; }
    // leave half of the outgoing leg for the next corner's fillet
    const r = Math.min(45, l1 * 0.9, l2 * 0.45) * (turn > 120 ? 0.6 : 1);
    const p0 = { x: b.x - (b.x - a.x) / l1 * r, y: b.y - (b.y - a.y) / l1 * r };
    const p2 = { x: b.x + (c.x - b.x) / l2 * r, y: b.y + (c.y - b.y) / l2 * r };
    const k = Math.max(3, Math.ceil(turn / 12));
    for (let j = 0; j <= k; j++) {
      const t = j / k, u = 1 - t;
      out.push({ ...b, x: u * u * p0.x + 2 * u * t * b.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * b.y + t * t * p2.y, v: b.v });
    }
    prev = out[out.length - 1];
  }
  out.push(w[w.length - 1]);
  return out;
}
