// Time-parameterized ground movement (pushback, taxi, lineup, runway exit, taxi-in).
import { fromLocal, clamp, norm360, angDiff } from "../core/geo.js";

const TAXI_V = 8.5, TURN_V = 3.6, PUSH_V = 1.3, ACC = 0.7;

/**
 * wps: [{x, y, rev?, dwell?, v?}] in airport-local meters. Reverse segments are flown
 * tail-first (pushback). Corners of forward segments are filleted for smooth turns.
 */
export class GroundPath {
  constructor(ap, wps, phaseCode, startV = 0, endV = 0) {
    this.ap = ap;
    const pts = fillet(dedupe(wps));
    const n = pts.length;
    this.x = new Float64Array(n); this.y = new Float64Array(n); this.s = new Float64Array(n);
    this.t = new Float64Array(n); this.hdg = new Float64Array(n); this.v = new Float64Array(n);
    this.rev = new Uint8Array(n); this.phase = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.x[i] = pts[i].x; this.y[i] = pts[i].y; this.rev[i] = pts[i].rev ? 1 : 0;
      this.phase[i] = pts[i].phase ?? phaseCode;
      if (i) this.s[i] = this.s[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
    // segment headings -> vertex headings (nose direction)
    const segH = [];
    for (let i = 0; i < n - 1; i++) {
      let h = norm360(Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y) * 180 / Math.PI);
      if (pts[i + 1].rev) h = norm360(h + 180);
      segH.push(h);
    }
    for (let i = 0; i < n; i++) {
      const a = segH[Math.max(0, i - 1)], b = segH[Math.min(n - 2, i)];
      this.hdg[i] = n < 2 ? 0 : i === 0 ? b : i === n - 1 ? a : (pts[i].rev !== pts[i + 1]?.rev ? b : norm360(a + angDiff(a, b) / 2));
    }
    // speed caps per vertex
    const cap = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const vmax = pts[i].v ?? (pts[i].rev ? PUSH_V : TAXI_V);
      let c = vmax;
      if (i > 0 && i < n - 1) {
        const turn = Math.abs(angDiff(segH[i - 1], segH[i]));
        if (turn > 35) c = Math.min(c, TURN_V); else if (turn > 12) c = Math.min(c, 5.5);
        if (pts[i].rev !== pts[i + 1].rev) c = 0;
      }
      if (pts[i].dwell) c = 0;
      cap[i] = c;
    }
    cap[0] = Math.min(cap[0], startV);
    cap[n - 1] = Math.min(cap[n - 1], endV);
    // forward / backward passes (accel limit)
    const v = this.v;
    v[0] = cap[0];
    for (let i = 1; i < n; i++) v[i] = Math.min(cap[i], Math.sqrt(v[i - 1] ** 2 + 2 * ACC * (this.s[i] - this.s[i - 1])));
    for (let i = n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * ACC * (this.s[i + 1] - this.s[i])));
    for (let i = 1; i < n; i++) {
      const ds = this.s[i] - this.s[i - 1];
      const vm = Math.max(0.35, (v[i] + v[i - 1]) / 2);
      this.t[i] = this.t[i - 1] + ds / vm + (pts[i - 1].dwell || 0);
    }
    this.dur = this.t[n - 1] + (pts[n - 1].dwell || 0);
    this.n = n;
    this.endHdg = this.hdg[n - 1];
  }

  /** tRel seconds -> fills out {lat, lon, hdg, gs, phase, rev} */
  sample(tRel, out) {
    const n = this.n, t = this.t;
    let i;
    if (tRel <= 0) i = 0;
    else if (tRel >= t[n - 1]) i = n - 1;
    else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= tRel) lo = m; else hi = m; } i = lo; }
    let x, y, h, v, ph;
    if (i >= n - 1 || tRel <= t[i]) { x = this.x[i]; y = this.y[i]; h = this.hdg[i]; v = tRel <= t[i] && i === 0 ? 0 : this.v[i]; ph = this.phase[i]; if (tRel >= t[n - 1]) v = 0; }
    else {
      const f = clamp((tRel - t[i]) / (t[i + 1] - t[i]), 0, 1);
      // distance-based interpolation honouring linear speed change
      const v0 = this.v[i], v1 = this.v[i + 1];
      const tt = t[i + 1] - t[i];
      const ds = this.s[i + 1] - this.s[i];
      const a = tt > 0 ? (v1 - v0) / tt : 0;
      const dt = f * tt;
      let g = ds > 0 ? (v0 * dt + 0.5 * a * dt * dt) / ds : f;
      if (!Number.isFinite(g) || v0 + v1 < 0.05) g = f;
      g = clamp(g, 0, 1);
      x = this.x[i] + (this.x[i + 1] - this.x[i]) * g;
      y = this.y[i] + (this.y[i + 1] - this.y[i]) * g;
      h = norm360(this.hdg[i] + angDiff(this.hdg[i], this.hdg[i + 1]) * g);
      v = v0 + a * dt;
      ph = this.phase[i + 1];
    }
    const [lat, lon] = fromLocal(this.ap.lat, this.ap.lon, x, y);
    out.lat = lat; out.lon = lon; out.hdg = h; out.gs = Math.max(0, v); out.phase = ph; out.rev = this.rev[Math.min(n - 1, i + 1)];
    out.x = x; out.y = y;
    return out;
  }
}

function dedupe(w) {
  const out = [];
  for (const p of w) {
    const q = out[out.length - 1];
    if (q && Math.hypot(q.x - p.x, q.y - p.y) < 0.5) { Object.assign(q, { ...p, x: q.x, y: q.y }); continue; }
    out.push({ ...p });
  }
  return out;
}

/** Replace sharp forward corners with a quadratic Bezier arc. */
function fillet(w) {
  if (w.length < 3) return w;
  const out = [w[0]];
  for (let i = 1; i < w.length - 1; i++) {
    const a = w[i - 1], b = w[i], c = w[i + 1];
    if (b.rev || c.rev || b.dwell) { out.push(b); continue; }
    const l1 = Math.hypot(b.x - a.x, b.y - a.y), l2 = Math.hypot(c.x - b.x, c.y - b.y);
    const h1 = Math.atan2(b.x - a.x, b.y - a.y), h2 = Math.atan2(c.x - b.x, c.y - b.y);
    let turn = Math.abs(((h2 - h1) * 180 / Math.PI + 540) % 360 - 180);
    if (turn < 8 || l1 < 4 || l2 < 4) { out.push(b); continue; }
    const r = Math.min(45, l1 * 0.45, l2 * 0.45) * (turn > 120 ? 0.6 : 1);
    const p0 = { x: b.x - (b.x - a.x) / l1 * r, y: b.y - (b.y - a.y) / l1 * r };
    const p2 = { x: b.x + (c.x - b.x) / l2 * r, y: b.y + (c.y - b.y) / l2 * r };
    const k = Math.max(3, Math.ceil(turn / 15));
    for (let j = 0; j <= k; j++) {
      const t = j / k, u = 1 - t;
      out.push({ ...b, x: u * u * p0.x + 2 * u * t * b.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * b.y + t * t * p2.y, v: b.v });
    }
  }
  out.push(w[w.length - 1]);
  return out;
}
