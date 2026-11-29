// Flight-path planning: kinematic integration of takeoff/climb-out and of the
// arrival (pattern, intercept, 3° glideslope, flare, rollout); analytic great-circle cruise.
import { D2R, R2D, R_EARTH, clamp, angDiff, norm360, normLon, dist, bearing, gcPoint, toLocal, fromLocal, step } from "../core/geo.js";

export const PHASE = {
  PARKED: 0, PUSHBACK: 1, TAXI_OUT: 2, HOLDING: 3, TAKEOFF: 4, INITIAL_CLIMB: 5, CLIMB: 6, CRUISE: 7,
  DESCENT: 8, APPROACH: 9, FINAL: 10, LANDING: 11, TAXI_IN: 12, ARRIVED: 13,
};
export const PHASE_NAMES = ["Parked at stand", "Pushback", "Taxiing to runway", "Holding short / line-up", "Takeoff roll", "Initial climb", "Climbing", "Cruise", "Descending", "Approach", "Final approach", "Landing rollout", "Taxiing to stand", "Arrived"];

export const PERF = {
  heavy: { acc: 1.55, vr: 82, v2: 88, climbVs: 9.5, vClimb: 160, vCruise: 255, hCruise: 11200, vApp: 95, vref: 79, decel: 2.0 },
  wide: { acc: 1.75, vr: 79, v2: 85, climbVs: 11, vClimb: 160, vCruise: 250, hCruise: 11900, vApp: 92, vref: 75, decel: 2.1 },
  narrow: { acc: 2.0, vr: 74, v2: 79, climbVs: 12.5, vClimb: 150, vCruise: 232, hCruise: 11000, vApp: 85, vref: 70, decel: 2.3 },
  regional: { acc: 2.1, vr: 70, v2: 75, climbVs: 13, vClimb: 140, vCruise: 220, hCruise: 10400, vApp: 80, vref: 66, decel: 2.3 },
  turboprop: { acc: 2.2, vr: 56, v2: 60, climbVs: 8, vClimb: 95, vCruise: 140, hCruise: 7300, vApp: 68, vref: 56, decel: 2.4 },
  bizjet: { acc: 2.6, vr: 62, v2: 67, climbVs: 18, vClimb: 150, vCruise: 235, hCruise: 12500, vApp: 72, vref: 60, decel: 2.5 },
  light: { acc: 2.0, vr: 28, v2: 33, climbVs: 3.5, vClimb: 45, vCruise: 60, hCruise: 2400, vApp: 36, vref: 32, decel: 2.0 },
  heli: { acc: 1.5, vr: 15, v2: 20, climbVs: 5, vClimb: 50, vCruise: 65, hCruise: 900, vApp: 35, vref: 25, decel: 1.5 },
};

export const STRIDE = 10; // t, lat, lon, h, hdg, pitch, roll, v, vs, phase

class Recorder {
  constructor() { this.a = []; this.lastT = -1e9; }
  rec(t, lat, lon, h, hdg, pitch, roll, v, vs, ph, every, force) {
    if (!force && t - this.lastT < every) return;
    this.a.push(t, lat, lon, h, hdg, pitch, roll, v, vs, ph);
    this.lastT = t;
  }
  done() { return new Float64Array(this.a); }
}

/** Departure: start lined up on the runway; ends once established on course above 3000 m AGL. */
export function planDeparture(start, perf, target, groundH) {
  const R = new Recorder();
  let { lat, lon } = start;
  let hdg = start.hdg, v = 0, h = groundH, vs = 0, pitch = 0, roll = 0, t = 0;
  let airborne = false, rotating = false;
  const dt = 0.5;
  // short runway: accelerate harder so lift-off happens within ~85% of the runway ahead
  const avail = start.avail ?? 3000;
  const acc = clamp(perf.vr * perf.vr / (2 * Math.max(300, 0.85 * avail - 3.5 * perf.vr)), perf.acc, 3.5);
  R.rec(0, lat, lon, h, hdg, 0, 0, 0, 0, PHASE.TAKEOFF, 0, true);
  for (let k = 0; k < 2400; k++) {
    const agl = h - groundH;
    let ph = PHASE.TAKEOFF;
    if (!airborne) {
      v += (rotating ? acc * 0.7 : acc) * dt;
      if (v >= perf.vr) rotating = true;
      if (rotating) pitch = Math.min(15, pitch + 2.8 * dt);
      if (rotating && pitch >= 7.5) airborne = true;
    } else {
      ph = agl < 900 ? PHASE.INITIAL_CLIMB : PHASE.CLIMB;
      const vT = agl < 450 ? perf.v2 + 8 : agl < 3000 ? Math.min(128, perf.vClimb) : perf.vClimb;
      v += clamp(vT - v, -0.8 * dt, 1.1 * dt);
      // above ~2500 m blend into the cruise-climb gradient so the hand-over to planCruise is seamless
      const vsT = agl < 2500 ? perf.climbVs : Math.min(perf.climbVs, CLIMB_GRAD * v);
      vs += clamp(vsT - vs, -1.5 * dt, 2.2 * dt);
      h += vs * dt;
      const pT = clamp(Math.atan2(vs, v) * R2D + (agl < 2500 ? 4 : 2.2), 0, 18);
      pitch += clamp(pT - pitch, -2 * dt, 2 * dt);
      let rollT = 0;
      if (agl > 220) {
        const want = bearing(lat, lon, target.lat, target.lon);
        const diff = angDiff(hdg, want);
        const rate = clamp(diff * 0.4, -2.6, 2.6);
        hdg = norm360(hdg + rate * dt);
        rollT = Math.atan(v * rate * D2R / 9.81) * R2D;
        if (agl >= 3000 && Math.abs(diff) < 1.5 && Math.abs(roll) < 1 && Math.abs(vs - vsT) < 0.3) { t += dt; [lat, lon] = step(lat, lon, hdg, v * dt); break; }
      }
      roll += clamp(rollT - roll, -6 * dt, 6 * dt);
    }
    [lat, lon] = step(lat, lon, hdg, v * Math.cos(pitch * D2R * 0.3) * dt);
    t += dt;
    R.rec(t, lat, lon, h, hdg, pitch, roll, v, vs, ph, t < 90 ? 1 : 3);
  }
  R.rec(t, lat, lon, h, hdg, pitch, roll, v, vs, PHASE.CLIMB, 0, true);
  return { s: R.done(), dur: t, end: { lat, lon, h, hdg, v, vs, pitch } };
}

const CLIMB_GRAD = 0.045, DESC_GRAD = Math.tan(2.8 * D2R), ROUND_K = 300;
/** smooth minimum (quadratic blend over k metres) */
const smin = (a, b, k) => { const d = k - Math.abs(a - b); return Math.min(a, b) - (d > 0 ? d * d / (4 * k) : 0); };
/** cruise height profile: climb gradient, level at hTop, 2.8° descent, with rounded corners */
function cruiseH(c, x) {
  const hc = c.a.h + x * CLIMB_GRAD, hd = c.b.h + (c.D - x) * DESC_GRAD;
  let h = smin(smin(hc, c.hTop, ROUND_K), hd, ROUND_K);
  // keep the end points exact
  const w0 = clamp(x / 4000, 0, 1), w1 = clamp((c.D - x) / 4000, 0, 1);
  h = hc + (h - hc) * w0;
  return hd + (h - hd) * w1;
}

/** Cruise along the great circle from c0 to e with climb, cruise and 2.8° descent profile. */
export function planCruise(c0, e, perf) {
  const D = dist(c0.lat, c0.lon, e.lat, e.lon);
  const g1 = CLIMB_GRAD, g2 = DESC_GRAD;
  const hTop = Math.max(Math.min(c0.h, e.h), Math.min(perf.hCruise, (D + c0.h / g1 + e.h / g2) / (1 / g1 + 1 / g2)));
  const d1 = Math.max(0, (hTop - c0.h) / g1), d2 = Math.max(0, (hTop - e.h) / g2);
  // distance grid: dense through the climb and descent (speed changes), coarse in level cruise
  const xs = [];
  const add = (a, b, n) => { for (let i = 0; i < n; i++) xs.push(a + ((b - a) * i) / n); };
  if (d1 + d2 >= D * 0.98) add(0, D, 120);
  else { add(0, d1, 50); add(d1, D - d2, Math.max(6, Math.ceil((D - d1 - d2) / 150000))); add(D - d2, D, 50); }
  xs.push(D);
  const N = xs.length - 1;
  const s = new Float64Array(N + 1), v = new Float64Array(N + 1), t = new Float64Array(N + 1);
  for (let i = 0; i <= N; i++) {
    const x = xs[i];
    s[i] = x;
    const fc = clamp(x / Math.max(1, d1), 0, 1), fd = clamp((D - x) / Math.max(1, d2 * 0.8), 0, 1);
    v[i] = Math.max(40, Math.min(c0.v + (perf.vCruise - c0.v) * fc, e.v + (perf.vCruise - e.v) * fd));
    if (i) t[i] = t[i - 1] + (s[i] - s[i - 1]) / ((v[i] + v[i - 1]) / 2);
  }
  return { D, s, v, t, dur: t[N], a: c0, b: e, hTop, d1, d2 };
}

export function sampleCruise(c, tRel, out) {
  const { t, s, v } = c, N = t.length - 1;
  let lo = 0, hi = N;
  if (tRel >= t[N]) lo = N - 1;
  else while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= tRel) lo = m; else hi = m; }
  // constant acceleration within a grid cell (consistent with the trapezoidal cell times)
  const dtc = t[lo + 1] - t[lo];
  const tau = clamp(tRel - t[lo], 0, dtc);
  const acc = dtc > 0 ? (v[lo + 1] - v[lo]) / dtc : 0;
  const x = Math.min(s[lo + 1], s[lo] + v[lo] * tau + 0.5 * acc * tau * tau);
  const fr = c.D > 0 ? clamp(x / c.D, 0, 1) : 0;
  const [lat, lon] = gcPoint(c.a.lat, c.a.lon, c.b.lat, c.b.lon, fr);
  out.lat = lat; out.lon = lon;
  out.gs = v[lo] + acc * tau;
  out.h = cruiseH(c, x);
  out.vs = ((cruiseH(c, Math.min(c.D, x + 20)) - cruiseH(c, Math.max(0, x - 20))) / (Math.min(c.D, x + 20) - Math.max(0, x - 20) || 1)) * out.gs;
  const ahead = c.D > 0 ? 300 / c.D : 1;
  if (fr + ahead >= 1) out.hdg = c.b.hdg;
  else {
    const [lat2, lon2] = gcPoint(c.a.lat, c.a.lon, c.b.lat, c.b.lon, fr + ahead);
    out.hdg = bearing(lat, lon, lat2, lon2);
  }
  out.pitch = clamp(Math.atan2(out.vs, out.gs) * R2D + 2.2, -4, 10);
  out.roll = 0;
  out.phase = x < c.d1 * 0.98 ? PHASE.CLIMB : x > c.D - c.d2 * 0.98 ? PHASE.DESCENT : PHASE.CRUISE;
  return out;
}

/**
 * Arrival from entry state e (on course to the airport) to rollout end on runway `end`.
 * Works in the runway frame: x along the landing direction (0 = threshold), y to the left.
 */
export function planArrival(e, end, perf, groundH) {
  // landing direction from the runway geometry (threshold -> far end) in the threshold's local frame
  const [fe, fn] = toLocal(end.thrLat, end.thrLon, end.farLat, end.farLon);
  const rwLen = Math.hypot(fe, fn) || 1;
  const ux = fe / rwLen, uy = fn / rwLen; // east, north components of landing direction
  const rwHdg = norm360(Math.atan2(ux, uy) * R2D);
  const toRw = (lat, lon) => {
    const [E, N] = toLocal(end.thrLat, end.thrLon, lat, lon);
    return [E * ux + N * uy, -E * uy + N * ux];
  };
  const fromRw = (x, y) => fromLocal(end.thrLat, end.thrLon, x * ux - y * uy, x * uy + y * ux);

  let [x, y] = toRw(e.lat, e.lon);
  let psi = (angDiff(rwHdg, e.hdg)) * -D2R; // angle from +x toward +y (left)
  let v = e.v, h = e.h, vs = e.vs ?? 0, pitch = e.pitch ?? 2, roll = 0;
  // pattern waypoints (straight-in, or downwind / base / intercept on the side the aircraft is on)
  let path, segLen;
  const buildPath = (allowStraight) => {
    const side = y >= 0 ? 1 : -1;
    const straightIn = allowStraight && x < -16000 && Math.abs(y) < (-x - 16000) * 1.1 + 4000;
    const wps = [];
    if (!straightIn) {
      if (x > -8000) wps.push([Math.max(4000, Math.min(x + 5000, 9000)), side * 9500]);
      wps.push([-15000, side * 9500], [-24500, side * 7000], [-27500, side * 2500]);
    } else if (x < -34000) wps.push([-30000, 0]);
    wps.push([-21000, 0], [-14000, 0], [0, 0], [rwLen, 0]);
    path = [[x, y], ...wps];
    segLen = [];
    for (let i = 0; i < path.length - 1; i++) segLen.push(Math.hypot(path[i + 1][0] - path[i][0], path[i + 1][1] - path[i][1]));
  };
  buildPath(true);
  let goArounds = 0;

  const R = new Recorder();
  let dt = 0.5;
  let t = 0, seg = 0, onFinal = false, flare = false, landed = false, tTouch = null, decel = 0;
  const tan3 = Math.tan(3 * D2R);
  const recordAt = (ph, force) => {
    if (!force && t - R.lastT < (onFinal ? 1 : 3)) return;
    const [lat, lon] = fromRw(x, y);
    const hdg = norm360(rwHdg - psi * R2D);
    R.rec(t, lat, lon, h, hdg, pitch, roll, v, vs, ph, onFinal ? 1 : 3, force);
  };
  recordAt(PHASE.DESCENT, true);
  for (let k = 0; k < 12000; k++) {
    // progress along path: advance segment when passed
    while (seg < path.length - 2) {
      const [ax, ay] = path[seg], [bx, by] = path[seg + 1];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const tProj = ((x - ax) * dx + (y - ay) * dy) / (L2 || 1);
      if (tProj >= 1 || Math.hypot(bx - x, by - y) < 900) seg++; else break;
    }
    // distance remaining to threshold along path (approx)
    const [nx, ny] = path[seg + 1];
    let rem = Math.hypot(nx - x, ny - y);
    for (let i = seg + 1; i < path.length - 2; i++) rem += segLen[i];
    if (x > -200 && Math.abs(y) < 200) rem = Math.max(0, -x);
    dt = !onFinal && !landed && rem > 20000 ? 1 : 0.5; // coarser steps far out (cheaper planning)
    if (!onFinal && x > -16500 && x < 0 && Math.abs(y) < 600 && Math.abs(psi) < 25 * D2R) onFinal = true;
    // missed the intercept (close in and not established): go around and fly a new pattern
    if (!onFinal && !landed && x > -2500 && seg >= path.length - 3) {
      if (goArounds++ < 2) { buildPath(false); seg = 0; continue; }
      onFinal = true;
    }

    // lateral guidance
    let psiCmd;
    if (onFinal || landed) psiCmd = clamp(-y / 1400, -0.35, 0.35) * (landed ? 0 : 1);
    else {
      const look = Math.max(1800, v * 14);
      // lookahead point along polyline
      let [ax, ay] = path[seg], [bx, by] = path[seg + 1];
      const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
      const tp = clamp(((x - ax) * dx + (y - ay) * dy) / (L * L), 0, 1);
      let px = ax + dx * tp, py = ay + dy * tp, remain = look, i = seg;
      let cx = px, cy = py;
      for (;;) {
        const [qx, qy] = path[i + 1];
        const l = Math.hypot(qx - cx, qy - cy);
        if (l >= remain || i >= path.length - 2) { const f = Math.min(1, remain / (l || 1)); px = cx + (qx - cx) * f; py = cy + (qy - cy) * f; break; }
        remain -= l; cx = qx; cy = qy; i++;
      }
      psiCmd = Math.atan2(py - y, px - x);
    }
    const dpsi = Math.atan2(Math.sin(psiCmd - psi), Math.cos(psiCmd - psi));
    const maxRate = (landed ? 1.5 : onFinal ? 1.2 : 2.8) * D2R;
    const rate = clamp(dpsi * 0.45, -maxRate, maxRate);
    psi += rate * dt;
    psi = Math.atan2(Math.sin(psi), Math.cos(psi)); // keep in (-pi, pi]: |psi| gates the final capture
    const rollT = landed ? 0 : -Math.atan(v * rate / 9.81) * R2D; // left turn (psi+) = left bank (negative roll)
    roll += clamp(rollT - roll, -6 * dt, 6 * dt);

    // vertical + speed
    const agl = h - groundH;
    let ph = PHASE.APPROACH;
    if (landed) {
      ph = PHASE.LANDING;
      // braking: at least the type's normal deceleration, more if needed to vacate before the end
      if (!decel) decel = clamp((v * v - 13 * 13) / (2 * Math.max(150, rwLen - 450 - x)), perf.decel, 3.2);
      v = Math.max(0, v - (v > 30 ? decel : Math.max(perf.decel * 0.6, decel * 0.8)) * dt);
      pitch += clamp(0 - pitch, -1.6 * dt, 1.6 * dt);
      y += clamp(-y, -0.6 * dt, 0.6 * dt);
      vs = 0;
      if (v <= 13 || x > rwLen - 250) break;
    } else if (onFinal) {
      ph = PHASE.FINAL;
      // 3° path crossing the threshold at 15 m (aim point ~290 m in), flare from ~9 m
      const glide = groundH + 15 - x * tan3;
      if (agl < 9 || flare) {
        flare = true;
        vs += clamp(-(0.6 + 0.3 * Math.max(0, agl)) - vs, -1.5 * dt, 2 * dt);
        pitch += clamp(5.5 - pitch, -2 * dt, 2 * dt);
        v = Math.max(perf.vref - 3, v - 0.6 * dt);
        if (h + vs * dt <= groundH) { h = groundH; landed = true; vs = 0; tTouch = t + dt; }
      } else {
        const vsT = clamp(-v * tan3 + (glide - h) * 0.25, -12, 3);
        vs += clamp(vsT - vs, -1.2 * dt, 1.2 * dt);
        pitch += clamp(clamp(Math.atan2(vs, v) * R2D + 5.5, -2, 8) - pitch, -1.5 * dt, 1.5 * dt);
        const vT = -x > 6000 ? perf.vApp : perf.vref + 3;
        v += clamp(vT - v, -0.7 * dt, 0.5 * dt);
      }
      if (!landed) h = Math.max(groundH, h + vs * dt);
    } else {
      const target = Math.min(e.h, groundH + 15 + rem * tan3, groundH + (rem > 30000 ? 1e9 : 1500 + rem * 0.03));
      // descend up to ~3000 fpm when high; climb back after a go-around
      const vsT = clamp((target - h) * 0.03, -15, goArounds ? 8 : 2);
      vs += clamp(vsT - vs, -1 * dt, 1 * dt);
      h += vs * dt;
      const vT = rem > 35000 ? Math.min(e.v, 130) : rem > 18000 ? 105 : perf.vApp;
      v += clamp(vT - v, -0.8 * dt, 0.5 * dt);
      pitch += clamp(clamp(Math.atan2(vs, v) * R2D + 3, -3, 6) - pitch, -1 * dt, 1 * dt);
      ph = rem > 40000 ? PHASE.DESCENT : PHASE.APPROACH;
    }
    x += v * Math.cos(psi) * dt;
    y += v * Math.sin(psi) * dt;
    t += dt;
    recordAt(ph);
  }
  recordAt(PHASE.LANDING, true);
  const [lat, lon] = fromRw(x, y);
  return { s: R.done(), dur: t, landed, tTouch: tTouch ?? t, rollout: { lat, lon, along: x, hdg: rwHdg, v, rwLen } };
}

/** Interpolate a recorded sample array at tRel (seconds). */
export function sampleArr(arr, tRel, out) {
  const n = arr.length / STRIDE;
  let lo = 0, hi = n - 1;
  if (tRel <= arr[0]) hi = 1;
  else if (tRel >= arr[(n - 1) * STRIDE]) lo = n - 2, hi = n - 1;
  else while (hi - lo > 1) { const m = (lo + hi) >> 1; if (arr[m * STRIDE] <= tRel) lo = m; else hi = m; }
  if (n < 2) lo = hi = 0;
  const a = lo * STRIDE, b = hi * STRIDE;
  const f = clamp((tRel - arr[a]) / (arr[b] - arr[a] || 1), 0, 1);
  out.lat = arr[a + 1] + (arr[b + 1] - arr[a + 1]) * f;
  out.lon = normLon(arr[a + 2] + normLon(arr[b + 2] - arr[a + 2]) * f);
  // altitude: cubic Hermite using the recorded vertical speeds, so h and vs stay consistent
  const T = arr[b] - arr[a];
  const ha = arr[a + 3], hb = arr[b + 3], ma = arr[a + 8] * T, mb = arr[b + 8] * T;
  const f2 = f * f, f3 = f2 * f;
  out.h = (2 * f3 - 3 * f2 + 1) * ha + (f3 - 2 * f2 + f) * ma + (-2 * f3 + 3 * f2) * hb + (f3 - f2) * mb;
  if (Math.min(ha, hb) <= 0.01) out.h = Math.max(out.h, Math.min(ha, hb));
  out.hdg = norm360(arr[a + 4] + angDiff(arr[a + 4], arr[b + 4]) * f);
  out.pitch = arr[a + 5] + (arr[b + 5] - arr[a + 5]) * f;
  out.roll = arr[a + 6] + (arr[b + 6] - arr[a + 6]) * f;
  out.gs = arr[a + 7] + (arr[b + 7] - arr[a + 7]) * f;
  out.vs = T > 0 ? ((6 * f2 - 6 * f) * ha + (3 * f2 - 4 * f + 1) * ma + (-6 * f2 + 6 * f) * hb + (3 * f2 - 2 * f) * mb) / T : arr[a + 8];
  out.phase = arr[b + 9];
  return out;
}
