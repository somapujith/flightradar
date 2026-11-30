// Pure sound-model logic (no Web Audio): engine state from flight data / the aircraft layer's visual
// state, per-voice synthesis parameters, propagation (retarded position, delay, Doppler, air absorption),
// voice selection, weather levels, thunder. Kept DOM/Audio-free so it can be unit-checked in node.

export const SPEED_OF_SOUND = 343;
export const MAX_RANGE = 6000; // m - aircraft beyond this are not voiced
export const REF_DIST = 45; // m - full source level at / inside this distance (inverse-distance law beyond)
export const KT = 0.514444;

export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// Per-category timbre. kind: generator mix (jet = turbofan, prop = turboprop, piston, rotor = helicopter);
// loud: relative source level; whine: fan blade-pass tone at take-off N1 (Hz); buzz: buzzsaw / propeller
// blade-pass at full power (Hz); fire: piston firing frequency at full power (Hz); apu: APU level (0 = none).
export const PROFILES = {
  heavy: { kind: "jet", loud: 1.0, whine: 2300, buzz: 58, roarFc: 0.9, apu: 1 },
  wide: { kind: "jet", loud: 0.92, whine: 2650, buzz: 64, roarFc: 1.0, apu: 0.95 },
  narrow: { kind: "jet", loud: 0.78, whine: 3300, buzz: 78, roarFc: 1.12, apu: 0.8 },
  regional: { kind: "jet", loud: 0.62, whine: 3900, buzz: 92, roarFc: 1.25, apu: 0.65 },
  bizjet: { kind: "jet", loud: 0.5, whine: 4600, buzz: 108, roarFc: 1.4, apu: 0.45 },
  turboprop: { kind: "prop", loud: 0.55, whine: 5200, buzz: 102, roarFc: 0.8, apu: 0.3 },
  light: { kind: "piston", loud: 0.34, whine: 0, buzz: 84, fire: 84, roarFc: 0.7, apu: 0 },
  heli: { kind: "rotor", loud: 0.6, whine: 6100, buzz: 96, roarFc: 0.6, rotor: 19, apu: 0 },
};
export const profileOf = cat => PROFILES[cat] || PROFILES.narrow;

// sim/planner.js PHASE_NAMES (the sim publishes the name in sample.phase) -> PHASE code
const PHASE_BY_NAME = { "Parked at stand": 0, Pushback: 1, "Taxiing to runway": 2, "Holding short / line-up": 3, "Takeoff roll": 4, "Initial climb": 5, "Climbing": 6, "Cruise": 7, "Descending": 8, "Approach": 9, "Final approach": 10, "Landing rollout": 11, "Taxiing to stand": 12, "Arrived": 13 };

// Thrust estimate 0..1 (null = engines off) from flight phase / kinematics. Sim phases are numbers
// (sim/planner.js PHASE), live phases are strings (feed/liveFeed.js phaseOf).
// accel: ground-speed derivative (m/s^2) for telling a take-off roll from a landing roll-out.
export function thrustOf(e, accel = 0) {
  const ph = e.phase_, gs = e.gs || 0, vs = e.vs || 0;
  if (typeof ph === "number") {
    switch (ph) {
      case 0: case 13: return null; // parked / arrived
      case 1: return 0.08; // pushback
      case 2: case 12: return 0.06 + 0.06 * clamp(gs / 12, 0, 1); // taxi
      case 3: return 0.05;
      case 4: return 1.0; // take-off roll
      case 5: return 0.95;
      case 6: return 0.85;
      case 7: return 0.8;
      case 8: return 0.15;
      case 9: return 0.36;
      case 10: return 0.4;
      case 11: return 0.2 + 0.5 * clamp((gs - 15) / 50, 0, 1); // reversers, spooling down with speed
      default: break;
    }
  } else if (typeof ph === "string" && ph) {
    const code = PHASE_BY_NAME[ph];
    if (code !== undefined) return thrustOf({ phase_: code, gs, vs, gnd: e.gnd }, accel);
    switch (ph) { // live feed names (feed/liveFeed.js)
      case "Parked": return null;
      case "Taxiing": return 0.06 + 0.06 * clamp(gs / 12, 0, 1);
      case "Runway roll": return accel > 0.25 ? 1.0 : 0.2 + 0.5 * clamp((gs - 15) / 50, 0, 1);
      case "Departure": return 0.95;
      case "Climbing": return 0.85;
      case "Final approach": return 0.4;
      case "Descending": return 0.15;
      case "Cruise": case "Level flight": return 0.8;
      default: break;
    }
  }
  if (e.gnd) return gs < 2 * KT ? null : gs < 18 ? 0.08 : accel > 0.25 ? 1.0 : 0.35;
  return vs > 2 ? 0.88 : vs < -2 ? 0.25 : 0.8;
}

// Engine state for one aircraft: out = { T thrust above idle 0..1, rev reverser 0..1 }, or null when
// its engines are off. Prefers the aircraft layer's visual state (entry.fx: the same N1 spool and
// reverser deployment the 3D model shows) while it is fresh; a kinematic take-off-roll detector sits on
// top (fx only calls the roll from ~38 kt, real thrust is set at brake release).
// rollSec: seconds the aircraft has been accelerating hard on the ground (> 0.8 m/s^2).
export function engineState(e, accel, nowMs, rollSec, out) {
  const fx = e.fx, gs = e.gs || 0;
  let T, rev = 0;
  if (fx && fx.init && nowMs - (fx.t || 0) < 1500) {
    if (!fx.running || !(fx.n1 > 0.04)) T = null;
    else { T = clamp((fx.n1 - 0.24) / 0.71, 0, 1); rev = clamp(fx.reverser || 0, 0, 1); }
  } else {
    T = thrustOf(e, accel);
    // roll-out right after touchdown: reversers while fast and braking hard
    if (T != null && e.gnd && gs > 30 && accel < -1.0) rev = clamp((gs - 28) / 20, 0, 1);
  }
  if (e.gnd && rollSec > 0.6 && gs > 3) T = 1; // take-off roll: spooled to take-off thrust
  if (T == null) return null;
  out.T = T; out.rev = rev;
  return out;
}

// Doppler factor f'/f. u = unit vector source->listener; vS / vL world velocities (m/s).
export function dopplerFactor(u, vS, vL) {
  const sr = vS.x * u.x + vS.y * u.y + vS.z * u.z; // source speed toward listener
  const lr = -(vL.x * u.x + vL.y * u.y + vL.z * u.z); // listener speed toward source
  const c = SPEED_OF_SOUND;
  return clamp((c + clamp(lr, -250, 250)) / (c - clamp(sr, -250, 250)), 0.6, 1.6);
}

// Retarded (emission) geometry: the sound heard now left the source tau seconds ago, when it was at
// P - v*tau (straight-line motion). rx.. = source(now) - listener(now), v = source velocity (m/s).
// Writes out = { x, y, z: retarded source - listener, d: path length (m), tau: travel time (s) }.
export function retarded(rx, ry, rz, vx, vy, vz, out) {
  const c = SPEED_OF_SOUND;
  let x = rx, y = ry, z = rz, tau = Math.sqrt(x * x + y * y + z * z) / c;
  for (let i = 0; i < 5; i++) { // fixed point, contracts by |v|/c per step
    x = rx - vx * tau; y = ry - vy * tau; z = rz - vz * tau;
    tau = Math.sqrt(x * x + y * y + z * z) / c;
  }
  out.x = x; out.y = y; out.z = z; out.d = tau * c; out.tau = tau;
  return out;
}

// Air absorption as a low-pass corner (Hz): roughly where ISO 9613-1 attenuation over the path reaches
// ~6 dB (dry-ish 15-20 C air: ~5 kHz at 300 m, ~1.8 kHz at 1 km, ~650 Hz at 3 km).
export const airFc = d => clamp(20000 / (1 + Math.max(d, 0) / 100), 300, 20000);

// Inverse-distance (spherical spreading) gain referenced at REF_DIST, faded out at the voicing range edge
export const distGain = (d, ref = REF_DIST, range = MAX_RANGE) => Math.min(1, ref / Math.max(d, 1)) * (1 - smoothstep(range * 0.75, range, d));

// Synthesis parameters for one aircraft voice.
// T thrust 0..1, rev reverser 0..1, d path length (m), front = cos(angle between nose and listener)
// (-1 behind .. +1 ahead), dop Doppler factor, rollMs ground speed while rolling on the ground (m/s, else 0).
export function voiceParams(prof, T, rev, d, front, dop, rollMs, out = {}) {
  const t = clamp(T, 0, 1), r = clamp(rev || 0, 0, 1);
  const dist = Math.max(d, 1);
  const n1 = 0.25 + 0.75 * t; // spool (shaft speed) 0.25 idle .. 1 take-off
  const roll = clamp(rollMs / 70, 0, 1); // tyre / runway rumble
  out.level = prof.loud * distGain(dist);
  out.airFc = airFc(dist);
  out.send = clamp(0.05 + dist / 5000, 0.05, 0.6); // farther -> more ambience / echo
  const frontW = 0.5 + 0.5 * front; // fan tones & buzzsaw radiate forward
  const rearW = 0.55 + 0.45 * -front; // jet mixing noise radiates aft
  out.whineF = 0; out.whine = 0; out.whine2 = 0; out.whine2F = 0; out.hpc = 0; out.hpcF = 8000;
  out.buzz = 0; out.buzzF = prof.buzz; out.buzzFc = 600; out.beat = 0; out.beatF = 1.4;
  out.thump = 0; out.thumpFc = 380; out.pulseF = prof.rotor || 18;
  out.roar = 0; out.roarFc = 800; out.rumble = 0;
  if (prof.kind === "jet") {
    out.whineF = prof.whine * n1 * dop;
    out.whine = 0.15 * (0.4 + 0.6 * t) * frontW * (1 - 0.35 * r);
    out.whine2 = out.whine * 0.8; // second engine, slightly detuned: the slow twin-jet beat
    out.whine2F = out.whineF * 1.0008;
    out.hpc = 0.045 * (0.45 + 0.55 * t) * frontW; // compressor whine (the approach "scream")
    out.hpcF = prof.whine * 2.73 * (0.55 + 0.45 * n1) * dop;
    out.roar = (0.1 + 0.9 * Math.pow(t, 1.6)) * rearW + r * (0.55 + 0.45 * t) * (0.65 + 0.35 * frontW);
    out.roarFc = (240 + 2600 * t * t) * prof.roarFc * dop;
    if (r > 0) out.roarFc = Math.max(out.roarFc, (700 + 1500 * t) * prof.roarFc * dop * r + out.roarFc * (1 - r));
    out.buzz = 0.2 * smoothstep(0.72, 0.95, t) * frontW * (1 - r); // take-off "buzzsaw"
    out.buzzF = prof.buzz * (0.85 + 0.25 * t) * dop;
    out.buzzFc = 1100;
    out.rumble = 0.28 * t * t * rearW + 0.4 * r + 0.18 * roll;
  } else if (prof.kind === "prop") {
    out.buzzF = prof.buzz * (0.88 + 0.16 * t) * dop; // constant-speed props: pitch rises only a little
    out.buzz = 0.3 * (0.35 + 0.65 * t);
    out.buzzFc = 600 + 1400 * t;
    out.beat = 0.22 * out.buzz; out.beatF = 1.1 + 0.8 * t; // the two propellers beating
    out.whineF = prof.whine * (0.85 + 0.15 * n1) * dop;
    out.whine = 0.06 * (0.4 + 0.6 * t) * frontW;
    out.whine2 = out.whine * 0.6; out.whine2F = out.whineF * 1.0011;
    out.roar = 0.07 + 0.25 * t + 0.4 * r; // reverse pitch: a broad roar
    out.roarFc = (320 + 1000 * t) * prof.roarFc * dop;
    out.rumble = 0.1 * t + 0.25 * r + 0.15 * roll;
  } else if (prof.kind === "piston") {
    const k = 0.42 + 0.58 * t; // rpm fraction (idle ~1100, full ~2600 rpm)
    out.pulseF = (prof.fire || 80) * k * dop; // exhaust firing pulses
    out.thump = 0.5 * (0.4 + 0.6 * t);
    out.thumpFc = 500 + 900 * t;
    out.buzz = 0.17 * (0.3 + 0.7 * t); // propeller blade-pass
    out.buzzF = prof.buzz * k * dop;
    out.buzzFc = 380 + 800 * t;
    out.roar = 0.05 + 0.1 * t; out.roarFc = 420 * dop;
    out.rumble = 0.2 + 0.25 * t + 0.1 * roll;
  } else { // rotor
    out.whineF = prof.whine * (0.9 + 0.1 * t) * dop;
    out.whine = 0.05; out.whine2 = 0.03; out.whine2F = out.whineF * 0.5;
    out.thump = 0.55 * (0.5 + 0.5 * t);
    out.pulseF = (prof.rotor || 19) * (0.95 + 0.08 * t) * dop;
    out.buzz = 0.12; // tail rotor
    out.buzzF = prof.buzz * 1.1 * dop;
    out.buzzFc = 700;
    out.roar = 0.1 + 0.15 * t;
    out.roarFc = 500 * dop;
    out.rumble = 0.12;
  }
  return out;
}

// Rank the candidates by estimated loudness: [{ e, d, T, rev, score }] (mutated in place), best first.
// keep: ids currently voiced (hysteresis bonus so the pool doesn't churn); pri: id that must win (drone / own).
export function rankTargets(cands, maxN, keep = null, pri = null) {
  for (const c of cands) {
    const id = c.e.ac?.id;
    c.score = profileOf(c.e.ac?.category).loud * (0.15 + c.T + 0.5 * c.rev) / Math.max(c.d, 30)
      * (keep?.has(id) ? 1.6 : 1);
    if (pri != null && id === pri) c.score = 1e9; // the followed aircraft always has a voice
  }
  cands.sort((a, b) => b.score - a.score);
  if (cands.length > maxN) cands.length = maxN;
  return cands;
}

// Backwards-compatible helper (older boot.js): pick the loudest few running aircraft within range.
export function selectTargets(entries, maxN, excludeId, thrustFor, maxRange = MAX_RANGE, keep = null) {
  const max2 = maxRange * maxRange, out = [];
  for (const e of entries.values()) {
    if (!(e.d2 > 0 && e.d2 < max2) || e.ac?.id === excludeId) continue;
    const T = thrustFor(e);
    if (T != null) out.push({ e, d: Math.sqrt(e.d2), T, rev: 0 });
  }
  return rankTargets(out, maxN, keep);
}

// Ambient wind level 0..1. agl / alt camera height above ground / sea level (m), windKt weather wind,
// camSpeed camera speed (m/s), riding: camera rides with an aircraft (drone / chase): little motion whoosh.
// Near the ground the weather wind dominates (calm = almost silent); aloft a soft, steady wind that gets
// quieter towards cruise heights; silent towards space.
export function windLevel(agl, alt, windKt = 0, camSpeed = 0, riding = false) {
  if (!(alt < 60000)) return 0;
  const space = 1 - smoothstep(20000, 60000, alt);
  const wx = clamp(windKt / 35, 0, 1);
  const low = 1 - smoothstep(150, 1500, agl);
  const ground = 0.03 + 0.55 * Math.pow(wx, 1.2);
  const aloft = (0.1 + 0.2 * wx) * (1 - 0.45 * smoothstep(4000, 10000, alt));
  const motion = clamp(camSpeed / 300, 0, 1) * (riding ? 0.06 : 0.25);
  return clamp(ground * low + aloft * (1 - low) + motion, 0, 1) * space;
}

// Gust strength 0..1 from the gust spread (gust - mean wind, kt); felt near the ground only
export const gustLevel = (windKt, gustKt, agl) => clamp(((gustKt || 0) - (windKt || 0)) / 18, 0, 1) * (gustKt > 0 ? 1 : 0) * (1 - smoothstep(300, 2500, agl));

// Rain 0..1 (weather state: rate / 8 mm/h) -> level; quiet above the cloud base (no rain up there)
export function rainLevel(rain, camH, cloudBaseM) {
  const base = Number.isFinite(cloudBaseM) && cloudBaseM > 0 ? cloudBaseM : 2500;
  return Math.pow(clamp(rain, 0, 1), 0.6) * (1 - smoothstep(base, base + 900, camH));
}

// Thunder heard d metres from a lightning stroke: null beyond ~22 km (inaudible); else
// { delay s (d / c), level, fc rumble low-pass corner (Hz), crack 0..1 (only close strokes), km }.
export function thunderParams(dM) {
  if (!(dM >= 0) || dM > 22000) return null;
  const km = Math.max(dM / 1000, 0.2);
  return {
    km, delay: dM / SPEED_OF_SOUND,
    level: clamp(1.2 / Math.sqrt(km), 0.1, 1.5) * (1 - smoothstep(14, 22, km)),
    fc: clamp(3800 / (1 + km), 140, 3200),
    crack: km < 2.5 ? 1 - km / 2.5 : 0,
  };
}

// APU at the gate: about 60% of parked airliners run theirs (the rest use ground power), stable per id
export function apuOn(id, prof) {
  if (!prof.apu) return false;
  let h = 2166136261;
  const s = String(id);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 100) < 60;
}

// Interpolated look-up in a per-aircraft engine history (ring buffer written at the control rate):
// the engine state at emission time (now - travel time). Returns T (-1 = engines off) and sets o.rev.
export function historyAt(h, t, o) {
  const n = h.n, N = h.t.length;
  if (!n) { o.rev = 0; return -1; }
  let k = (h.i - 1 + N) % N; // newest
  if (t >= h.t[k]) { o.rev = h.rev[k]; return h.T[k]; }
  for (let j = 1; j < n; j++) {
    const k0 = (h.i - 1 - j + 2 * N) % N;
    if (h.t[k0] <= t) {
      const a = h.T[k0], b = h.T[k];
      o.rev = h.rev[k0];
      if (a < 0 || b < 0) return (t - h.t[k0]) < (h.t[k] - t) ? a : b; // on/off edge: nearest sample
      const u = (t - h.t[k0]) / Math.max(1e-6, h.t[k] - h.t[k0]);
      return a + (b - a) * u;
    }
    k = k0;
  }
  o.rev = h.rev[k]; return h.T[k]; // older than the history: oldest sample
}

export function newHistory(N = 300) { return { t: new Float64Array(N), T: new Float32Array(N), rev: new Float32Array(N), i: 0, n: 0 }; }
export function pushHistory(h, t, T, rev) {
  const N = h.t.length;
  h.t[h.i] = t; h.T[h.i] = T; h.rev[h.i] = rev;
  h.i = (h.i + 1) % N; if (h.n < N) h.n++;
}

const num = v => (typeof v === "number" && isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && isFinite(+v) ? +v : null);
const first = (...vs) => { for (const v of vs) { const n = num(v); if (n != null) return n; } return null; };

// Conditions at the camera. Prefers window.__weatherState (sky & weather add-on, updated 4x/s):
// { rain 0..1, snow 0..1, windKt, gustKt, thunder, fog, inCloud, cloudBaseM, local }; falls back to a
// defensive parse of window.__weather (older weather add-on shapes). Returns a normalised object.
export function readWeather(ws, w, nowMs) {
  if (ws && typeof ws === "object" && Number.isFinite(ws.rain) && (!ws.updated || nowMs - ws.updated < 10000)) {
    const local = Number.isFinite(ws.local) ? clamp(ws.local, 0, 1) : 1;
    return {
      rain: clamp(ws.rain, 0, 1) * local, snow: clamp(ws.snow || 0, 0, 1) * local, windKt: Math.max(0, num(ws.windKt) ?? 0),
      gustKt: Math.max(0, num(ws.gustKt) ?? 0), thunder: !!ws.thunder, fog: clamp(ws.fog || 0, 0, 1), inCloud: clamp(ws.inCloud || 0, 0, 1),
      cloudBaseM: num(ws.cloudBaseM), snowCover: clamp(ws.snowCover || 0, 0, 1),
    };
  }
  const p = parseWeather(w);
  if (!p) return null;
  return { rain: clamp(p.rain / 8, 0, 1), snow: p.snow ? 0.5 : 0, windKt: p.wind / KT, gustKt: 0, thunder: p.thunder, fog: 0, inCloud: 0, cloudBaseM: null, snowCover: 0 };
}

// Defensive read of whatever an older weather add-on exposes. Returns {rain mm/h, wind m/s, cloud 0..1, thunder bool} or null.
export function parseWeather(w) {
  if (!w || typeof w !== "object") return null;
  let c = w;
  try {
    if (typeof w.get === "function") c = w.get() || w;
    else if (typeof w.current === "function") c = w.current() || w;
  } catch { c = w; }
  if (c && typeof c === "object" && w === c) {
    const sub = [w.sys?.wx, w.current, w.conditions, w.now, w.state, w.wx].find(x => x && typeof x === "object");
    if (sub) c = { ...w, ...sub };
  }
  if (!c || typeof c !== "object") return null;
  const wind = c.wind && typeof c.wind === "object" ? c.wind : null;
  let windMs = first(c.windMs, c.windSpeedMs, c.wind_ms, wind?.ms, wind?.speedMs);
  if (windMs == null) { const kt = first(c.windKt, c.windKts, c.wind_kt, wind?.kt, wind?.kts, wind?.speedKt); if (kt != null) windMs = kt * KT; }
  if (windMs == null) { const kmh = first(c.windKmh, c.wind_kmh, c.windSpeedKmh, c.wind_speed_10m, wind?.kmh); if (kmh != null) windMs = kmh / 3.6; }
  if (windMs == null) windMs = first(c.windSpeed, c.wind_speed, wind?.speed, typeof c.wind === "number" ? c.wind : null);
  const gust = first(c.gustMs, c.gust_ms, wind?.gustMs) ?? (first(c.gustKt, c.gustKts, wind?.gustKt, wind?.gust) ?? 0) * KT;
  const snow = c.precipType === "snow" || c.precip_type === "snow";
  const rain = snow ? 0 : first(c.rainMmH, c.rain_mmh, c.precipMmH, c.precipitationMmH, c.precipRate, c.rain, c.precipitation, c.precip, c.rainRate, c.showers);
  let cloud = first(c.cloudCover, c.cloud_cover, c.clouds, c.cloud, c.cloudiness);
  if (cloud != null && cloud > 1) cloud /= 100;
  const code = first(c.weatherCode, c.weather_code, c.code, c.wmo);
  const kind = String(c.kind || c.type || c.condition || c.summary || c.wx || c.phenomena || "").toLowerCase();
  const thunder = !!(c.thunder || c.thunderstorm || c.storm || c.lightning || c.isThunderstorm)
    || (code != null && code >= 95 && code <= 99) || /thunder|\bts\b|tsra|storm/.test(kind);
  let rainV = rain ?? 0;
  if (!rainV && !snow && (thunder || /rain|shower|drizzle|(^|[\s+-]|ts|sh|fz)ra\b|\bdz\b/.test(kind) || (code != null && code >= 51 && code <= 82 && !(code >= 71 && code <= 77)))) rainV = /heavy|\+/.test(kind) ? 8 : 2;
  return { snow, rain: clamp(rainV, 0, 100), wind: clamp(Math.max(windMs ?? 0, gust * 0.7), 0, 80), cloud: cloud == null ? null : clamp(cloud, 0, 1), thunder };
}
