// "Flights near me" maths: one cheap pass over the aircraft layer per tick (equirectangular local
// frame around the user — exact enough within ~150 km), closest-point-of-approach from the current
// ground track, and the overhead-alert rule. No allocations beyond the result rows.
import { AIRLINE_NAMES, TYPE_NAMES } from "../data/aircraftTypes.js";

const R_EARTH = 6371008.8, D2R = Math.PI / 180, R2D = 180 / Math.PI, FT = 0.3048, KT = 0.514444;
export const OVERHEAD_M = 3000;        // "overhead now" / alert horizontal radius
export const ALERT_MAX_FT = 15000;     // alerts only for aircraft below this
export const ALERT_LOOKAHEAD_S = 75;   // warn this long before the closest approach

const DIRS8 = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
export const compass = brg => DIRS8[Math.round((((brg % 360) + 360) % 360) / 45) % 8];

/** great-circle-ish metres between two points (haversine) */
export function distM(la1, lo1, la2, lo2) {
  const a = Math.sin((la2 - la1) * D2R / 2) ** 2 + Math.cos(la1 * D2R) * Math.cos(la2 * D2R) * Math.sin((lo2 - lo1) * D2R / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}
/** point at distance d (m) and bearing brg (deg) from lat/lon */
export function destPoint(lat, lon, brg, d) {
  const dr = d / R_EARTH, b = brg * D2R, la = lat * D2R, lo = lon * D2R;
  const la2 = Math.asin(Math.sin(la) * Math.cos(dr) + Math.cos(la) * Math.sin(dr) * Math.cos(b));
  const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(dr) * Math.cos(la), Math.cos(dr) - Math.sin(la) * Math.sin(la2));
  return [la2 * R2D, ((lo2 * R2D + 540) % 360) - 180];
}
export function bearingDeg(la1, lo1, la2, lo2) {
  const y = Math.sin((lo2 - lo1) * D2R) * Math.cos(la2 * D2R);
  const x = Math.cos(la1 * D2R) * Math.sin(la2 * D2R) - Math.sin(la1 * D2R) * Math.cos(la2 * D2R) * Math.cos((lo2 - lo1) * D2R);
  return ((Math.atan2(y, x) * R2D) + 360) % 360;
}

/** airline name from the feed's code, else from an ICAO callsign prefix ("BAW869" -> British Airways) */
function airlineOf(m) {
  if (m.al) return AIRLINE_NAMES[m.al] || m.al;
  const pre = /^([A-Z]{3})\d/.exec((m.cs || "").trim());
  return (pre && AIRLINE_NAMES[pre[1]]) || "";
}
const flightOf = (m, id) => (m.fl || m.cs || m.reg || String(id).toUpperCase()).trim();

/**
 * Aircraft within radiusM of loc, nearest first.
 * Row: { id, e, cs, call, al, type, typeName, route, gnd, altFt, kt, vs, d, brg, dir, tCpa, cpa, cpaDir, overhead, elev }
 *  - tCpa: seconds until the closest approach (0 if already past / not moving), cpa: its distance (m)
 */
export function scanNearby(entries, loc, radiusM, { airborneOnly = false, limit = 60 } = {}) {
  const lat0 = loc.lat, lon0 = loc.lon;
  const ky = R_EARTH * D2R, kx = Math.cos(lat0 * D2R) * ky;
  const dLatMax = radiusM / ky, r2 = radiusM * radiusM;
  const rows = [];
  for (const e of entries.values()) {
    const lat = e.lat, lon = e.lon;
    if (lat == null || lon == null) continue;
    const dLat = lat - lat0;
    if (dLat > dLatMax || dLat < -dLatMax) continue;
    let dLon = lon - lon0;
    if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
    const x = dLon * kx, y = dLat * ky, dd = x * x + y * y;
    if (dd > r2) continue;
    const gnd = !!e.gnd;
    if (airborneOnly && gnd) continue;
    rows.push(makeRow(e, x, y, Math.sqrt(dd), gnd));
  }
  rows.sort((a, b) => a.d - b.d);
  if (rows.length > limit) rows.length = limit;
  return rows;
}

function makeRow(e, x, y, d, gnd) {
  const ac = e.ac || {}, m = ac.meta || {};
  const gs = Math.max(0, e.gs || 0), hdg = (e.hdg || 0) * D2R;
  let tCpa = 0, cpa = d, cpaDir = null;
  if (!gnd && gs > 15) {
    const vx = gs * Math.sin(hdg), vy = gs * Math.cos(hdg);
    const t = -(x * vx + y * vy) / (gs * gs);
    if (t > 0) {
      tCpa = t;
      const cx = x + vx * t, cy = y + vy * t;
      cpa = Math.hypot(cx, cy);
      cpaDir = compass(Math.atan2(cx, cy) * R2D);
    }
  }
  const brg = ((Math.atan2(x, y) * R2D) + 360) % 360;
  const altFt = gnd ? 0 : Math.max(0, e.altFt || 0);
  const from = m.from || ac.origin?.iata || ac.origin?.icao || "", to = m.to || ac.dest?.iata || ac.dest?.icao || "";
  return {
    id: ac.id ?? e.id?.id, e,
    cs: flightOf(m, ac.id), call: (m.cs || "").trim(),
    al: airlineOf(m),
    type: m.type || "", typeName: TYPE_NAMES[m.type] || "",
    route: from || to ? `${from || "?"} → ${to || "?"}` : "",
    gnd, altFt, kt: gs / KT, vs: gnd ? 0 : e.vs || 0,
    d, brg, dir: compass(brg), tCpa, cpa, cpaDir,
    overhead: !gnd && d <= OVERHEAD_M,
    elev: Math.atan2(Math.max(0, e.h || altFt * FT), Math.max(1, d)) * R2D,
  };
}

/** Is this row worth an "overhead" alert right now? */
export function alertWorthy(r) {
  if (r.gnd || r.altFt <= 0 || r.altFt > ALERT_MAX_FT) return false;
  if (r.d <= OVERHEAD_M && r.tCpa > 0) return true; // inside the circle, still approaching
  return r.tCpa > 0 && r.tCpa <= ALERT_LOOKAHEAD_S && r.cpa <= OVERHEAD_M;
}

// ------------------------------------------------------------------ formatting
export const fmtDist = m => (m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : m < 9950 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`);
export const fmtFt = ft => `${(Math.round(ft / 100) * 100).toLocaleString("en-US")} ft`;
export const fmtAlt = r => (r.gnd ? "GND" : fmtFt(r.altFt));
export function fmtDur(s) {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${Math.max(5, Math.round(s / 5) * 5)} s`;
  if (s < 600) { const m = Math.floor(s / 60), r = Math.round((s % 60) / 10) * 10; return r ? `${m} min ${r === 60 ? 50 : r} s` : `${m} min`; }
  return `${Math.round(s / 60)} min`;
}
/** "Look up! BA287 B77W at 3,200 ft passing NE in 40 s" */
export function alertText(r) {
  const who = [r.cs, r.type].filter(Boolean).join(" ");
  const where = r.cpa < 700 || !r.cpaDir ? "passing overhead" : `passing ${r.cpaDir}`;
  const when = r.d <= OVERHEAD_M || r.tCpa < 8 ? "now" : `in ${fmtDur(r.tCpa)}`;
  return `Look up! ${who} at ${fmtFt(r.altFt)} ${where} ${when}`;
}
