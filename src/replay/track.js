// One aircraft's recorded past, drawn by the aircraft layer like a live track.
//
// ReplayTrack extends LiveTrack so bank / pitch smoothing, lights, gear and flight phase are the
// live code; only state() (position + velocity at the replay clock) and the trail differ. Between
// two samples the path is a cubic Hermite curve through both fixes with their reported velocities
// (ground speed / track, vertical rate) as tangents, so position, heading and speed stay continuous
// (no teleports, no crabbing). Tangents that contradict the chord (bad fix, wind) fall back to the
// chord. Lift-off / touchdown inside a segment are placed from the airborne sample's vertical rate.
// A segment is not interpolated (the aircraft is hidden in between) when the gap is longer than the
// server's sampling allows or the implied speed is implausible (a different aircraft / bad data).
import { LiveTrack } from "../feed/liveFeed.js";
import { FT, KT, D2R, R2D, R_EARTH, clamp, normLon, norm360, lerpAngle } from "../core/geo.js";

const LINGER_MS = 25e3; // dead-reckon this long past a track's last sample
const LINGER_LIVE_MS = 60e3; // ...or this long when the aircraft was still live at the last refresh
const LINGER_BRK_MS = 8e3; // before a gap that is not interpolated
const G = 9.81;

/** decoded columns of one aircraft (see server/history.js for the wire format) */
export function decodeAircraft(a, from) {
  const n = a.t.length;
  const t = new Float64Array(n), lat = new Float64Array(n), lon = new Float64Array(n);
  const alt = new Float32Array(n), trk = new Float32Array(n), gs = new Float32Array(n), vs = new Float32Array(n), gnd = new Uint8Array(n);
  let qt = 0, qla = 0, qlo = 0, qal = 0, qtk = 0, qgs = 0, qvs = 0;
  for (let i = 0; i < n; i++) {
    qt += a.t[i]; qla += a.la[i]; qlo += a.lo[i]; qal += a.al[i]; qtk += a.tk[i]; qgs += a.gs[i]; qvs += a.vs[i];
    if (qlo > 18e6) qlo -= 36e6; else if (qlo < -18e6) qlo += 36e6;
    qtk = ((qtk % 3600) + 3600) % 3600;
    t[i] = from + qt * 100; lat[i] = qla / 1e5; lon[i] = qlo / 1e5; alt[i] = qal * 5; trk[i] = qtk / 10; gs[i] = qgs; vs[i] = qvs * 8;
    gnd[i] = a.g.charCodeAt(i) === 49 ? 1 : 0;
  }
  return { t, lat, lon, alt, trk, gs, vs, gnd, n };
}

const concat = (A, B, k) => { const o = new A.constructor(A.length + B.length - k); o.set(A); o.set(B.subarray(k), A.length); return o; };

export class ReplayTrack extends LiveTrack {
  constructor(id, heights) {
    super(id);
    this.heights = heights;
    this.n = 0;
    this.k = 0; // segment cursor: t[k] <= T < t[k + 1]
    this.live = false;
    this.gap = 120e3; this.gapPark = 420e3;
    this._fx = { lat: 0, lon: 0, altFt: 0, trk: 0, gs: 0, vs: 0, gnd: false, t: 0, roll: null, tr: 0, corr: 0, groundH: 0 };
    this.fix = null; // set to _fx while visible at the replay time (the layer skips null)
    this.clock = null;
    this._trailOn = false;
    this._run = -1;
    this._trail = null; this._trailT = -1;
  }

  // main.js sets / clears `history` on select / deselect; replay serves its own past (see trail())
  get history() { return this._trailOn ? this.trail(this.clock ? this.clock.T() : Infinity) : null; }
  set history(v) { this._trailOn = !!v; }

  /** append decoded samples (only those newer than the last one held) */
  append(d, gap, gapPark, live, windowFrom) {
    this.gap = gap; this.gapPark = gapPark; this.live = !!live;
    this.windowFrom = Math.min(this.windowFrom ?? Infinity, windowFrom ?? Infinity);
    let k = 0;
    if (this.n) while (k < d.n && d.t[k] <= this.t[this.n - 1] + 50) k++;
    if (k >= d.n) return;
    for (const key of ["t", "lat", "lon", "alt", "trk", "gs", "vs", "gnd"]) this[key] = this.n ? concat(this[key], d[key], k) : d[key].slice(k);
    this.n = this.t.length;
    this.brk = this.breaks();
    this.run = new Uint32Array(this.n); // contiguous-run index of each sample
    for (let i = 1; i < this.n; i++) this.run[i] = this.run[i - 1] + this.brk[i - 1];
    this._trailT = -1;
  }

  /** per segment i -> i+1: 1 = not interpolated (gap too long or an implausible jump) */
  breaks() {
    const n = this.n, b = new Uint8Array(Math.max(1, n));
    for (let i = 0; i < n - 1; i++) {
      const dt = (this.t[i + 1] - this.t[i]) / 1000;
      const parked = this.gnd[i] && this.gnd[i + 1] && this.gs[i] < 3 && this.gs[i + 1] < 3;
      if (dt * 1000 > (parked ? this.gapPark : this.gap) || dt <= 0) { b[i] = 1; continue; }
      const cos = Math.cos(this.lat[i] * D2R);
      const dx = normLon(this.lon[i + 1] - this.lon[i]) * D2R * R_EARTH * cos, dy = (this.lat[i + 1] - this.lat[i]) * D2R * R_EARTH;
      const d = Math.hypot(dx, dy), vmax = Math.max(this.gs[i], this.gs[i + 1]) * KT * 1.5 + 30;
      if (d > 1500 && d / dt > vmax) { b[i] = 1; continue; }
      const dAlt = Math.abs(this.alt[i + 1] - this.alt[i]);
      if (!this.gnd[i] && !this.gnd[i + 1] && dAlt > 2000 && dAlt / (dt / 60) > Math.max(Math.abs(this.vs[i]), Math.abs(this.vs[i + 1])) * 1.5 + 3000) b[i] = 1;
    }
    return b;
  }

  get firstT() { return this.n ? this.t[0] : Infinity; }
  get lastT() { return this.n ? this.t[this.n - 1] : -Infinity; }

  /** move the cursor to the segment holding T; returns 0 hidden, 1 interpolate, 2 extrapolate,
   *  3 hold at the first sample (a parked aircraft whose previous keep-alive record is older than
   *  the history window: it was standing there, don't let it pop in up to 5 min late) */
  locate(T) {
    const t = this.t, n = this.n;
    if (!n) return 0;
    if (T < t[0]) {
      if (this.gnd[0] && this.gs[0] < 3 && t[0] - T <= this.gapPark && T >= this.windowFrom) { this.k = 0; return 3; }
      return 0;
    }
    let k = Math.min(this.k, n - 1);
    if (t[k] > T || (k + 1 < n && t[k + 1] <= T)) {
      if (k + 1 < n && t[k + 1] <= T && (k + 2 >= n || t[k + 2] > T)) k++;
      else { let lo = 0, hi = n - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (t[m] <= T) lo = m; else hi = m - 1; } k = lo; }
    }
    this.k = k;
    if (k === n - 1) return T - t[k] <= (this.live ? LINGER_LIVE_MS : LINGER_MS) ? 2 : 0;
    if (this.brk[k]) return T - t[k] <= LINGER_BRK_MS ? 2 : 0;
    return 1;
  }

  /** visibility at replay time T (called once per frame by the controller). Crossing into another
   *  contiguous run (after a gap / jump) hides the aircraft for one frame, so the layer drops its
   *  entry and starts a new one instead of sliding it across (at 16x a gap can be shorter than a frame). */
  update(T) {
    const v = this.n ? this.locate(T) : 0;
    const run = v ? this.run[this.k] : -1;
    if (v && this.fix && run !== this._run) { this._run = run; this.fix = null; return 0; }
    this._run = run;
    this.fix = v ? this._fx : null;
    return v;
  }

  // ------------------------------------------------------------------ position at the replay clock
  state(now, out) {
    const T = this.clock.T(now);
    let v = this.locate(T) || 2; // hidden: hold the nearest sample (the layer drops it next frame)
    let k = this.k;
    // played into another run since the last visibility update: keep coasting on the old run for
    // this frame (update() drops the entry next), never slide across the gap
    if (this._run >= 0 && this.run[k] > this._run) {
      let j = k;
      while (j > 0 && this.run[j] > this._run) j--;
      if (this.run[j] === this._run) { k = j; v = 2; }
    }
    const f = this._fx, H = this.heights, hc = this._hc;
    if (v >= 2 || k + 1 >= this.n) this.coast(k, T, out);
    else this.hermite(k, T, out);
    // heights at the drawn position
    const corr = H.correctionCached(out.lat, out.lon, hc), groundH = H.groundAt(out.lat, out.lon, hc);
    const altFt = out.altFt;
    let h;
    if (out.gndNow) h = groundH;
    else if (out.aglFt != null) h = groundH + Math.max(0, out.aglFt) * FT;
    else h = Math.max(groundH, altFt * FT + corr);
    out.h = h;
    out.groundH = groundH;
    // fix seen by LiveTrack.sample(): the replayed state, "fresh" in wall time (never stale)
    f.lat = out.lat; f.lon = out.lon; f.trk = out.track; f.gs = out.speed; f.vs = out.vz;
    f.gnd = out.gndNow; f.altFt = out.gndNow ? Math.round((groundH - corr) / FT) : (h - corr) / FT;
    f.corr = corr; f.groundH = groundH; f.t = now; f.tr = 0;
    f.roll = out.gndNow ? 0 : clamp(Math.atan((out.speed * out.turn) / G) * R2D, -30, 30);
    return out;
  }

  /** straight-line dead reckoning from sample k (past the last sample / before a gap) */
  coast(k, T, out) {
    const dt = clamp((T - this.t[k]) / 1000, 0, 60);
    const gnd = !!this.gnd[k], gsMs = this.gs[k] * KT, th = this.trk[k] * D2R;
    const vE = (gnd && gsMs < 1.5 ? 0 : gsMs) * Math.sin(th), vN = (gnd && gsMs < 1.5 ? 0 : gsMs) * Math.cos(th);
    const cos = Math.max(0.01, Math.cos(this.lat[k] * D2R));
    out.lat = clamp(this.lat[k] + ((vN * dt) / R_EARTH) * R2D, -89.9, 89.9);
    out.lon = normLon(this.lon[k] + ((vE * dt) / (R_EARTH * cos)) * R2D);
    out.speed = Math.hypot(vE, vN);
    out.track = out.hdg = this.trk[k];
    out.turn = 0;
    out.gndNow = gnd;
    out.aglFt = null;
    const vsFt = gnd ? 0 : this.vs[k] / 60;
    out.altFt = this.alt[k] + vsFt * Math.min(dt, 15);
    out.vz = gnd ? 0 : (dt < 15 ? vsFt * FT : 0);
  }

  /** cubic Hermite between samples k and k+1 */
  hermite(k, T, out) {
    const t0 = this.t[k], t1 = this.t[k + 1], tau = (t1 - t0) / 1000;
    const s = clamp((T - t0) / (t1 - t0), 0, 1);
    const la0 = this.lat[k], lo0 = this.lon[k];
    const cos = Math.max(0.01, Math.cos(((la0 + this.lat[k + 1]) / 2) * D2R));
    const px = normLon(this.lon[k + 1] - lo0) * D2R * R_EARTH * cos, py = (this.lat[k + 1] - la0) * D2R * R_EARTH;
    const g0 = !!this.gnd[k], g1 = !!this.gnd[k + 1];
    let [v0x, v0y] = this.vel(k), [v1x, v1y] = this.vel(k + 1);
    // tangents must agree with the chord: otherwise use the chord (no loops / backwards wiggles)
    const cx = px / tau, cy = py / tau, cl = Math.hypot(cx, cy);
    const fixT = (vx, vy) => {
      const l = Math.hypot(vx, vy);
      if (cl < 0.5) return l < 1.5 ? [0, 0] : [vx * 0.3, vy * 0.3];
      if ((vx * cx + vy * cy) < 0.5 * l * cl || l > 2.5 * cl + 15 || l < 0.4 * cl - 5) return [cx, cy];
      return [vx, vy];
    };
    [v0x, v0y] = fixT(v0x, v0y); [v1x, v1y] = fixT(v1x, v1y);
    const s2 = s * s, s3 = s2 * s;
    const h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    const d10 = 3 * s2 - 4 * s + 1, d01 = -6 * s2 + 6 * s, d11 = 3 * s2 - 2 * s;
    const a10 = 6 * s - 4, a01 = -12 * s + 6, a11 = 6 * s - 2;
    const x = h10 * tau * v0x + h01 * px + h11 * tau * v1x, y = h10 * tau * v0y + h01 * py + h11 * tau * v1y;
    const vx = (d10 * tau * v0x + d01 * px + d11 * tau * v1x) / tau, vy = (d10 * tau * v0y + d01 * py + d11 * tau * v1y) / tau;
    const ax = (a10 * tau * v0x + a01 * px + a11 * tau * v1x) / (tau * tau), ay = (a10 * tau * v0y + a01 * py + a11 * tau * v1y) / (tau * tau);
    out.lat = clamp(la0 + (y / R_EARTH) * R2D, -89.9, 89.9);
    out.lon = normLon(lo0 + (x / (R_EARTH * cos)) * R2D);
    const sp = Math.hypot(vx, vy);
    out.speed = sp;
    out.track = sp > 1.5 ? norm360(Math.atan2(vx, vy) * R2D) : lerpAngle(this.trk[k], this.trk[k + 1], s);
    out.hdg = out.track;
    // heading rate (rad/s, clockwise +) from the curve: drives the bank angle
    out.turn = sp > 20 ? clamp(-(vx * ay - vy * ax) / (sp * sp), -0.1, 0.1) : 0;
    // ---- vertical
    out.aglFt = null;
    if (g0 && g1) { out.gndNow = true; out.altFt = 0; out.vz = 0; return; }
    if (!g0 && !g1) {
      const a0 = this.alt[k], a1 = this.alt[k + 1], dA = a1 - a0, lim = Math.max(3 * Math.abs(dA), 300);
      const m0 = clamp((this.vs[k] / 60) * tau, -lim, lim), m1 = clamp((this.vs[k + 1] / 60) * tau, -lim, lim);
      out.altFt = (2 * s3 - 3 * s2 + 1) * a0 + h10 * m0 + h01 * a1 + h11 * m1;
      out.vz = (((6 * s2 - 6 * s) * a0 + d10 * m0 + d01 * a1 + d11 * m1) / tau) * FT;
      out.gndNow = false;
      return;
    }
    // lift-off / touchdown inside the segment: on the ground until (after) the estimated moment,
    // then a Hermite climb (descent) in height above ground. Heights come from the drawn position.
    const H = this.heights, hc = this._hc;
    const corr = H.correctionCached(out.lat, out.lon, hc), groundFt = (H.groundAt(out.lat, out.lon, hc) - corr) / FT;
    const takeoff = g0 && !g1;
    const ia = takeoff ? k + 1 : k, agl = Math.max(0, this.alt[ia] - groundFt), vsA = this.vs[ia];
    let tx; // fraction of the segment at which the wheels leave / touch the ground
    if (takeoff) tx = vsA > 200 ? 1 - clamp(agl / vsA * 60 / tau, 0, 0.9) : 0.5;
    else tx = vsA < -200 ? clamp(agl / -vsA * 60 / tau, 0.1, 1) : 0.5;
    const onGround = takeoff ? s <= tx : s >= tx;
    out.gndNow = onGround;
    if (onGround) { out.altFt = groundFt; out.aglFt = 0; out.vz = 0; return; }
    const span = (takeoff ? 1 - tx : tx) * tau;
    const u = clamp(takeoff ? (s - tx) / (1 - tx) : s / tx, 0, 1), u2 = u * u, u3 = u2 * u;
    // takeoff: 0 -> agl (rate 0.6 vs -> vs); landing: agl -> 0 (rate vs -> 0.3 vs, flare)
    const A0 = takeoff ? 0 : agl, A1 = takeoff ? agl : 0;
    const M0 = (takeoff ? 0.6 * vsA : vsA) / 60 * span, M1 = (takeoff ? vsA : 0.3 * vsA) / 60 * span;
    const aglFt = (2 * u3 - 3 * u2 + 1) * A0 + (u3 - 2 * u2 + u) * M0 + (-2 * u3 + 3 * u2) * A1 + (u3 - u2) * M1;
    out.aglFt = Math.max(0, aglFt);
    out.altFt = groundFt + out.aglFt;
    out.vz = span > 0 ? ((((6 * u2 - 6 * u) * A0 + (3 * u2 - 4 * u + 1) * M0 + (-6 * u2 + 6 * u) * A1 + (3 * u2 - 2 * u) * M1) / span) * FT) : 0;
    if (out.aglFt < 1.5) out.gndNow = true;
  }

  /** reported velocity of sample i in local east / north (m/s) */
  vel(i) {
    const v = this.gnd[i] && this.gs[i] < 3 ? 0 : this.gs[i] * KT, th = this.trk[i] * D2R;
    return [v * Math.sin(th), v * Math.cos(th)];
  }

  /** flown path up to replay time T (current contiguous run), as main.js's trail points {t, lat, lon, h} */
  trail(T) {
    if (!this.n) return [];
    if (this._trail && Math.abs(T - this._trailT) < 1000) return this._trail;
    const H = this.heights, pts = [];
    let i = Math.min(this.k, this.n - 1);
    while (i > 0 && this.t[i] > T) i--;
    let j = i;
    while (j > 0 && !this.brk[j - 1] && i - j < 1500) j--;
    for (let q = j; q <= i; q++) {
      const lat = this.lat[q], lon = this.lon[q];
      const h = this.gnd[q] ? H.groundAt(lat, lon) : this.alt[q] * FT + H.correctionAt(lat, lon);
      pts.push({ t: this.t[q], lat, lon, h, altFt: this.gnd[q] ? 0 : this.alt[q] });
    }
    this._trail = pts; this._trailT = T;
    return pts;
  }
}

