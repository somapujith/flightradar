// Geodesy + small math helpers (degrees in, meters out unless noted).
export const D2R = Math.PI / 180;
export const R2D = 180 / Math.PI;
export const R_EARTH = 6371008.8;
export const FT = 0.3048;
export const KT = 0.514444;
export const FPM = 0.00508;
export const NM = 1852;

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const normLon = lon => ((((lon + 180) % 360) + 360) % 360) - 180;
export const norm360 = a => ((a % 360) + 360) % 360;
/** signed smallest difference b - a in degrees (-180..180] */
export const angDiff = (a, b) => { let d = ((b - a) % 360 + 540) % 360 - 180; return d === -180 ? 180 : d; };
export const lerpAngle = (a, b, t) => norm360(a + angDiff(a, b) * t);

export function dist(la1, lo1, la2, lo2) {
  const p1 = la1 * D2R, p2 = la2 * D2R;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * D2R / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearing(la1, lo1, la2, lo2) {
  const p1 = la1 * D2R, p2 = la2 * D2R, dl = (lo2 - lo1) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return norm360(Math.atan2(y, x) * R2D);
}

export function destination(lat, lon, brg, d) {
  const p1 = lat * D2R, l1 = lon * D2R, b = brg * D2R, dr = d / R_EARTH;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(dr) + Math.cos(p1) * Math.sin(dr) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(dr) * Math.cos(p1), Math.cos(dr) - Math.sin(p1) * Math.sin(p2));
  return [p2 * R2D, normLon(l2 * R2D)];
}

/** point at fraction f along the great circle */
export function gcPoint(la1, lo1, la2, lo2, f) {
  const p1 = la1 * D2R, l1 = lo1 * D2R, p2 = la2 * D2R, l2 = lo2 * D2R;
  const d = dist(la1, lo1, la2, lo2) / R_EARTH;
  if (d < 1e-9) return [la1, lo1];
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
  const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
  const z = A * Math.sin(p1) + B * Math.sin(p2);
  return [Math.atan2(z, Math.hypot(x, y)) * R2D, Math.atan2(y, x) * R2D];
}

/** local tangent-plane offset (east, north) in meters of (lat,lon) from origin */
export function toLocal(lat0, lon0, lat, lon) {
  return [normLon(lon - lon0) * D2R * R_EARTH * Math.cos(lat0 * D2R), (lat - lat0) * D2R * R_EARTH];
}
export function fromLocal(lat0, lon0, e, n) {
  return [lat0 + (n / R_EARTH) * R2D, normLon(lon0 + (e / (R_EARTH * Math.cos(lat0 * D2R))) * R2D)];
}

/** Move along a heading for distance d (fast, flat-earth step; fine for small d). */
export function step(lat, lon, hdg, d) {
  const h = hdg * D2R;
  return [lat + (d * Math.cos(h) / R_EARTH) * R2D, normLon(lon + (d * Math.sin(h) / (R_EARTH * Math.cos(lat * D2R))) * R2D)];
}

/** Solar elevation angle (deg) — NOAA approximation, accurate to ~0.1° */
export function sunElevation(ms, lat, lon) {
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const g = norm360(357.529 + 0.98560028 * d) * D2R;
  const q = norm360(280.459 + 0.98564736 * d);
  const L = norm360(q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * D2R;
  const e = (23.439 - 0.00000036 * d) * D2R;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = norm360(280.46061837 + 360.98564736629 * d);
  const ha = (gmst + lon) * D2R - ra;
  const la = lat * D2R;
  return Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha)) * R2D;
}

// deterministic PRNG helpers
export function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = (rnd, arr) => arr[Math.floor(rnd() * arr.length) % arr.length];
