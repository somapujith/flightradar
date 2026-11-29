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
  R.rec(0, lat, lon, h, hdg, 0, 0, 0, 0, PHASE.TAKEOFF, 0, true);
  for (let k = 0; k < 2400; k++) {
    const agl = h - groundH;
    let ph = PHASE.TAKEOFF;
    if (!airborne) {
      v += (rotating ? perf.acc * 0.7 : perf.acc) * dt;
      if (v >= perf.vr) rotating = true;
      if (rotating) pitch = Math.min(15, pitch + 2.8 * dt);
      if (rotating && pitch >= 7.5) airborne = true;
    } else {
      ph = agl < 900 ? PHASE.INITIAL_CLIMB : PHASE.CLIMB;
      const vT = agl < 450 ? perf.v2 + 8 : agl < 3000 ? Math.min(128, perf.vClimb) : perf.vClimb;
      v += clamp(vT - v, -0.8 * dt, 1.1 * dt);
      const vsT = agl < 3000 ? perf.climbVs : perf.climbVs * 0.85;
      vs += clamp(vsT - vs, -1.5 * dt, 2.2 * dt);
      h += vs * dt;
      const pT = clamp(Math.atan2(vs, v) * R2D + 4, 0, 18);
      pitch += clamp(pT - pitch, -2 * dt, 2 * dt);
      let rollT = 0;
      if (agl > 220) {
        const want = bearing(lat, lon, target.lat, target.lon);
        const diff = angDiff(hdg, want);
        const rate = clamp(diff * 0.4, -2.6, 2.6);
        hdg = norm360(hdg + rate * dt);
        rollT = Math.atan(v * rate * D2R / 9.81) * R2D;
        if (agl >= 3000 && Math.abs(diff) < 1.5) { roll = 0; t += dt; [lat, lon] = step(lat, lon, hdg, v * dt); break; }
      }
      roll += clamp(rollT - roll, -6 * dt, 6 * dt);
    }
    [lat, lon] = step(lat, lon, hdg, v * Math.cos(pitch * D2R * 0.3) * dt);
    t += dt;
    R.rec(t, lat, lon, h, hdg, pitch, roll, v, vs, ph, t < 90 ? 1 : 3);
  }
  R.rec(t, lat, lon, h, hdg, pitch, 0, v, vs, PHASE.CLIMB, 0, true);
  return { s: R.done(), dur: t, end: { lat, lon, h, hdg, v, vs } };
}

/** Cruise along the great circle from c0 to e with climb, cruise and 3° descent profile. */
export function planCruise(c0, e, perf) {
  const D = dist(c0.lat, c0.lon, e.lat, e.lon);
  const g1 = 0.045, g2 = Math.tan(2.8 * D2R);
  const hTop = Math.min(perf.hCruise, (D + c0.h / g1 + e.h / g2) / (1 / g1 + 1 / g2));
  const d1 = Math.max(0, (hTop - c0.h) / g1), d2 = Math.max(0, (hTop - e.h) / g2);
  const N = 72;
  const s = new Float64Array(N + 1), h = new Float64Array(N + 1), v = new Float64Array(N + 1), t = new Float64Array(N + 1);
  for (let i = 0; i <= N; i++) {
    const x = (i / N) * D;
    s[i] = x;
    h[i] = x < d1 ? c0.h + x * g1 : x > D - d2 ? e.h + (D - x) * g2 : hTop;
    if (d1 + d2 > D) h[i] = Math.min(c0.h + x * g1, e.h + (D - x) * g2);
    const fc = clamp(x / Math.max(1, d1), 0, 1), fd = clamp((D - x) / Math.max(1, d2 * 0.8), 0, 1);
    v[i] = Math.min(c0.v + (perf.vCruise - c0.v) * fc, e.v + (perf.vCruise - e.v) * fd);
    if (i) t[i] = t[i - 1] + (s[i] - s[i - 1]) / ((v[i] + v[i - 1]) / 2);
  }
  return { D, s, h, v, t, dur: t[N], a: c0, b: e, hTop, d1, d2 };
}

export function sampleCruise(c, tRel, out) {
  const { t, s, h, v } = c, N = t.length - 1;
  let lo = 0, hi = N;
  if (tRel >= t[N]) lo = N - 1;
  else while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= tRel) lo = m; else hi = m; }
  const f = clamp((tRel - t[lo]) / (t[lo + 1] - t[lo] || 1), 0, 1);
  const x = s[lo] + (s[lo + 1] - s[lo]) * f;
  const fr = c.D > 0 ? x / c.D : 0;
  const [lat, lon] = gcPoint(c.a.lat, c.a.lon, c.b.lat, c.b.lon, fr);
  const [lat2, lon2] = gcPoint(c.a.lat, c.a.lon, c.b.lat, c.b.lon, Math.min(1, fr + 0.002));
  out.lat = lat; out.lon = lon;
  out.h = h[lo] + (h[lo + 1] - h[lo]) * f;
  out.gs = v[lo] + (v[lo + 1] - v[lo]) * f;
  out.vs = (h[lo + 1] - h[lo]) / (t[lo + 1] - t[lo] || 1);
  out.hdg = fr >= 0.998 ? c.b.hdg : bearing(lat, lon, lat2, lon2);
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
  const th = end.hdg * D2R;
  const ux = Math.sin(th), uy = Math.cos(th); // east, north components of landing direction
  const toRw = (lat, lon) => {
    const [E, N] = toLocal(end.thrLat, end.thrLon, lat, lon);
    return [E * ux + N * uy, -E * uy + N * ux];
  };
  const fromRw = (x, y) => fromLocal(end.thrLat, end.thrLon, x * ux - y * uy, x * uy + y * ux);
  const rwLen = dist(end.thrLat, end.thrLon, end.farLat, end.farLon);

  let [x, y] = toRw(e.lat, e.lon);
  let psi = (angDiff(end.hdg, e.hdg)) * -D2R; // angle from +x toward +y (left)
  let v = e.v, h = e.h, vs = 0, pitch = 2, roll = 0;
  // pattern waypoints
  const side = y >= 0 ? 1 : -1;
  const straightIn = x < -16000 && Math.abs(y) < (-x - 16000) * 1.1 + 4000;
  const wps = [];
  if (!straightIn) {
    if (x > -8000) wps.push([Math.max(4000, Math.min(x, 9000)), side * 9500]);
    wps.push([-15000, side * 9500], [-24500, side * 7000], [-27500, side * 2500]);
  } else if (x < -34000) wps.push([-30000, 0]);
  wps.push([-21000, 0], [-14000, 0], [0, 0], [rwLen, 0]);
  const path = [[x, y], ...wps];
  const segLen = [];
  let totalLen = 0;
  for (let i = 0; i < path.length - 1; i++) { const l = Math.hypot(path[i + 1][0] - path[i][0], path[i + 1][1] - path[i][1]); segLen.push(l); totalLen += l; }

  const R = new Recorder();
  const dt = 0.5;
  let t = 0, seg = 0, onFinal = false, flare = false, landed = false;
  const tan3 = Math.tan(3 * D2R);
  const recordAt = (ph, force) => {
    const [lat, lon] = fromRw(x, y);
    const hdg = norm360(end.hdg - psi * R2D);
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
    if (!onFinal && x > -16500 && x < 0 && Math.abs(y) < 600 && Math.abs(psi) < 25 * D2R) onFinal = true;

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
    const rollT = landed ? 0 : -Math.atan(v * rate / 9.81) * R2D; // left turn (psi+) = left bank (negative roll)
    roll += clamp(rollT - roll, -6 * dt, 6 * dt);

    // vertical + speed
    const agl = h - groundH;
    let ph = PHASE.APPROACH;
    if (landed) {
      ph = PHASE.LANDING;
      v = Math.max(0, v - (v > 30 ? perf.decel : perf.decel * 0.6) * dt);
      pitch += clamp(0 - pitch, -1.6 * dt, 1.6 * dt);
      y += clamp(-y, -0.6 * dt, 0.6 * dt);
      vs = 0;
      if (v <= 13 || x > rwLen - 250) break;
    } else if (onFinal) {
      ph = PHASE.FINAL;
      const glide = groundH + 15 + Math.max(0, -x) * tan3;
      if (agl < 14 || flare) {
        flare = true;
        vs += clamp(-0.9 - vs, -1.5 * dt, 2.5 * dt);
        pitch += clamp(5.5 - pitch, -2 * dt, 2 * dt);
        v = Math.max(perf.vref - 3, v - 0.6 * dt);
        if (h + vs * dt <= groundH) { h = groundH; landed = true; vs = 0; }
      } else {
        vs = clamp(-v * tan3 + (glide - h) * 0.25, -12, 3);
        pitch += clamp(clamp(Math.atan2(vs, v) * R2D + 5.5, -2, 8) - pitch, -1.5 * dt, 1.5 * dt);
        const vT = -x > 6000 ? perf.vApp : perf.vref + 3;
        v += clamp(vT - v, -0.7 * dt, 0.5 * dt);
      }
      if (!landed) h = Math.max(groundH, h + vs * dt);
    } else {
      const target = Math.min(e.h, groundH + 15 + rem * tan3, groundH + (rem > 30000 ? 1e9 : 1500 + rem * 0.03));
      vs = clamp((target - h) * 0.03, -9, 2);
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
  return { s: R.done(), dur: t, rollout: { lat, lon, along: x, hdg: end.hdg, v } };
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
  out.h = arr[a + 3] + (arr[b + 3] - arr[a + 3]) * f;
  out.hdg = norm360(arr[a + 4] + angDiff(arr[a + 4], arr[b + 4]) * f);
  out.pitch = arr[a + 5] + (arr[b + 5] - arr[a + 5]) * f;
  out.roll = arr[a + 6] + (arr[b + 6] - arr[a + 6]) * f;
  out.gs = arr[a + 7] + (arr[b + 7] - arr[a + 7]) * f;
  out.vs = arr[a + 8] + (arr[b + 8] - arr[a + 8]) * f;
  out.phase = arr[b + 9];
  return out;
}
