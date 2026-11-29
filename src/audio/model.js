// Pure sound-model logic (no Web Audio): engine state from flight data, per-voice synthesis
// parameters, Doppler, voice selection, weather parsing. Kept DOM/Audio-free so it can be unit-checked in node.

export const SPEED_OF_SOUND = 343;
export const MAX_RANGE = 4000; // m - aircraft beyond this are not voiced
const KT = 0.514444;

export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// Per-category timbre. loud: relative source level; whine: turbine whine base (Hz, at full N1);
// buzz: buzzsaw / blade-pass base (Hz); kind selects the generator mix.
export const PROFILES = {
  heavy: { kind: "jet", loud: 1.0, whine: 2300, buzz: 58, roarFc: 1.0 },
  wide: { kind: "jet", loud: 0.92, whine: 2600, buzz: 64, roarFc: 1.05 },
  narrow: { kind: "jet", loud: 0.78, whine: 3300, buzz: 78, roarFc: 1.15 },
  regional: { kind: "jet", loud: 0.62, whine: 3800, buzz: 90, roarFc: 1.25 },
  bizjet: { kind: "jet", loud: 0.5, whine: 4400, buzz: 105, roarFc: 1.35 },
  turboprop: { kind: "prop", loud: 0.55, whine: 5200, buzz: 102, roarFc: 0.8 },
  light: { kind: "prop", loud: 0.32, whine: 0, buzz: 78, roarFc: 0.7 },
  heli: { kind: "rotor", loud: 0.6, whine: 6100, buzz: 96, roarFc: 0.6, rotor: 19 },
};
export const profileOf = cat => PROFILES[cat] || PROFILES.narrow;

// sim/planner.js PHASE_NAMES (the sim publishes the name in sample.phase) -> PHASE code
const PHASE_BY_NAME = { "Parked at stand": 0, Pushback: 1, "Taxiing to runway": 2, "Holding short / line-up": 3, "Takeoff roll": 4, "Initial climb": 5, "Climbing": 6, "Cruise": 7, "Descending": 8, "Approach": 9, "Final approach": 10, "Landing rollout": 11, "Taxiing to stand": 12, "Arrived": 13 };

// Thrust estimate 0..1 (null = engines off). Sim phases are numbers (see sim/planner.js PHASE),
// live phases are strings (feed/liveFeed.js phaseOf); fall back to kinematics otherwise.
// accel: ground-speed derivative (m/s^2) for telling a takeoff roll from a landing rollout.
export function thrustOf(e, accel = 0) {
  const ph = e.phase_, gs = e.gs || 0, vs = e.vs || 0;
  if (typeof ph === "number") {
    switch (ph) {
      case 0: case 13: return null; // parked / arrived
      case 1: return 0.08; // pushback
      case 2: case 12: return 0.12 + 0.06 * clamp(gs / 12, 0, 1); // taxi
      case 3: return 0.1;
      case 4: return 1.0; // takeoff roll
      case 5: return 0.95;
      case 6: return 0.82;
      case 7: return 0.62;
      case 8: return 0.3;
      case 9: return 0.42;
      case 10: return 0.48;
      case 11: return 0.22 + 0.62 * clamp((gs - 15) / 50, 0, 1); // reversers spool down with speed
      default: break;
    }
  } else if (typeof ph === "string" && ph) {
    const code = PHASE_BY_NAME[ph];
    if (code !== undefined) return thrustOf({ phase_: code, gs, vs, gnd: e.gnd }, accel);
    switch (ph) { // live feed names (feed/liveFeed.js)
      case "Parked": return null;
      case "Taxiing": return 0.12 + 0.06 * clamp(gs / 12, 0, 1);
      case "Runway roll": return accel > 0.25 ? 1.0 : 0.22 + 0.62 * clamp((gs - 15) / 50, 0, 1);
      case "Departure": return 0.95;
      case "Climbing": return 0.82;
      case "Final approach": return 0.48;
      case "Descending": return 0.3;
      case "Cruise": case "Level flight": return 0.62;
      default: break;
    }
  }
  if (e.gnd) return gs < 2 * KT ? null : gs < 18 ? 0.14 : accel > 0.25 ? 1.0 : 0.4;
  return vs > 2 ? 0.85 : vs < -2 ? 0.32 : 0.6;
}

// Doppler factor f'/f. u = unit vector source->listener; vS / vL world velocities (m/s).
export function dopplerFactor(u, vS, vL) {
  const sr = vS.x * u.x + vS.y * u.y + vS.z * u.z; // source speed toward listener
  const lr = -(vL.x * u.x + vL.y * u.y + vL.z * u.z); // listener speed toward source
  const c = SPEED_OF_SOUND;
  return clamp((c + clamp(lr, -250, 250)) / (c - clamp(sr, -250, 250)), 0.6, 1.6);
}

// Synthesis parameters for one aircraft voice.
// T thrust 0..1, d distance (m), front = cos(angle between nose and listener) (-1 behind .. +1 ahead), dop Doppler factor.
export function voiceParams(prof, T, d, front, dop, out = {}) {
  const t = clamp(T, 0, 1);
  const dist = Math.max(d, 1);
  // inverse-distance law referenced at 45 m, faded out towards the edge of the voicing range
  const level = prof.loud * Math.min(1, 45 / dist) * (1 - smoothstep(MAX_RANGE * 0.78, MAX_RANGE, dist));
  const frontW = 0.5 + 0.5 * front; // whine & buzzsaw radiate forward
  const rearW = 0.55 + 0.45 * -front; // jet mixing noise radiates aft
  out.level = level;
  out.airFc = clamp(19000 * Math.exp(-dist / 950), 380, 18000); // air absorption
  out.send = clamp(0.05 + dist / 5000, 0.05, 0.6); // farther -> more ambience/echo
  out.whineF = 0;
  out.whine = 0; out.whine2 = 0; out.buzz = 0; out.thump = 0; out.roar = 0;
  out.buzzF = prof.buzz; out.buzzFc = 600; out.pulseF = prof.rotor || 18; out.roarFc = 800;
  if (prof.kind === "jet") {
    out.whineF = prof.whine * (0.55 + 0.45 * t) * dop;
    out.whine = 0.16 * (0.35 + 0.65 * t) * frontW;
    out.whine2 = 0.09 * (0.5 + 0.5 * t);
    out.roar = (0.12 + 0.88 * Math.pow(t, 1.6)) * rearW;
    out.roarFc = (260 + 2600 * t * t) * prof.roarFc * dop;
    out.buzz = 0.22 * smoothstep(0.75, 0.95, t) * frontW; // takeoff "buzzsaw"
    out.buzzF = prof.buzz * (0.85 + 0.25 * t) * dop;
    out.buzzFc = 900;
  } else if (prof.kind === "prop") {
    out.whineF = (prof.whine || 4000) * (0.8 + 0.2 * t) * dop;
    out.whine = prof.whine ? 0.07 * (0.4 + 0.6 * t) * frontW : 0;
    out.whine2 = prof.whine ? 0.03 : 0;
    out.buzz = 0.32 * (0.35 + 0.65 * t);
    out.buzzF = prof.buzz * (0.78 + 0.3 * t) * dop;
    out.buzzFc = 500 + 1200 * t;
    out.roar = 0.08 + 0.3 * t;
    out.roarFc = (300 + 900 * t) * prof.roarFc * dop;
  } else { // rotor
    out.whineF = prof.whine * (0.9 + 0.1 * t) * dop;
    out.whine = 0.05;
    out.whine2 = 0.03;
    out.thump = 0.55 * (0.5 + 0.5 * t);
    out.pulseF = (prof.rotor || 19) * (0.95 + 0.08 * t) * dop;
    out.buzz = 0.12; // tail rotor
    out.buzzF = prof.buzz * 1.1 * dop;
    out.buzzFc = 700;
    out.roar = 0.1 + 0.15 * t;
    out.roarFc = 500 * dop;
  }
  return out;
}

// Pick the loudest few aircraft within range. Returns [{e, d, T}] sorted by estimated loudness.
// keep: ids currently voiced get a hysteresis bonus so the pool doesn't churn between near-equal aircraft.
export function selectTargets(entries, maxN, excludeId, thrustFor, maxRange = MAX_RANGE, keep = null) {
  const max2 = maxRange * maxRange;
  const out = [];
  for (const e of entries.values()) {
    if (!(e.d2 < max2) || e.ac?.id === excludeId) continue;
    const T = thrustFor(e);
    if (T == null) continue;
    const d = Math.sqrt(e.d2);
    const score = profileOf(e.ac?.category).loud * (0.15 + T) / Math.max(d, 30) * (keep?.has(e.ac?.id) ? 1.6 : 1);
    out.push({ e, d, T, score });
  }
  out.sort((a, b) => b.score - a.score);
  if (out.length > maxN) out.length = maxN;
  return out;
}

// Ambient wind level from camera height (m) and weather wind (m/s).
export function windLevel(camH, windMs = 0, camSpeed = 0) {
  if (!(camH < 80000)) return 0; // vacuum-ish: orbit views are silent
  const h = Math.max(camH, 2);
  const alt = clamp(0.12 + 0.17 * Math.log10(h), 0.1, 0.85) * (1 - smoothstep(25000, 80000, h));
  const wx = clamp(windMs / 18, 0, 1);
  const motion = clamp(camSpeed / 250, 0, 1) * 0.35;
  return clamp(alt * (0.45 + 0.55 * wx) + motion * (1 - smoothstep(25000, 80000, h)), 0, 1);
}

// Rain gets quieter above the cloud base; mm/h -> 0..1
export const rainLevel = (mmH, camH) => clamp(Math.pow(clamp(mmH, 0, 30) / 10, 0.6), 0, 1) * (1 - smoothstep(2500, 7000, camH));

const num = v => (typeof v === "number" && isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && isFinite(+v) ? +v : null);
const first = (...vs) => { for (const v of vs) { const n = num(v); if (n != null) return n; } return null; };

// Defensive read of whatever the weather add-on exposes. Returns {rain mm/h, wind m/s, cloud 0..1, thunder bool} or null.
export function parseWeather(w) {
  if (!w || typeof w !== "object") return null;
  let c = w;
  try {
    if (typeof w.get === "function") c = w.get() || w;
    else if (typeof w.current === "function") c = w.current() || w;
  } catch { c = w; }
  if (c && typeof c === "object" && w === c) {
    // src/weather exposes window.__weather = { sys: WeatherSystem (sys.wx = current conditions), force, stats }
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
