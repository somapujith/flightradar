// Shareable-link helpers (pure: no DOM, no Cesium), used by boot.js.
//
// URL scheme (query string on the site root; works on every origin the app is served from):
//   ?flight=<callsign | registration | ICAO hex>[&view=drone|follow|overview]   (view defaults to drone)
//   ?airport=<ICAO | IATA>
//   &cam=lat,lon,alt,heading,pitch   (optional; degrees / metres MSL / degrees / degrees)
// Only these keys are managed; any other query parameters and the hash are left untouched.

export const KEYS = ["flight", "view", "airport", "cam"];
export const VIEWS = ["drone", "follow", "overview"];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** cam=lat,lon,alt[,heading[,pitch]] -> {lat, lon, alt, heading, pitch} | null */
export function parseCam(s) {
  if (!s) return null;
  const v = String(s).split(",").map(x => (x.trim() === "" ? NaN : Number(x)));
  const [lat, lon, alt, heading, pitch] = v;
  if (![lat, lon, alt].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || alt < -500 || alt > 5e7) return null;
  return {
    lat, lon, alt,
    heading: Number.isFinite(heading) ? ((heading % 360) + 360) % 360 : 0,
    pitch: Number.isFinite(pitch) ? clamp(pitch, -90, 90) : alt > 200000 ? -90 : -35,
  };
}

export const fmtCam = c => [c.lat.toFixed(5), c.lon.toFixed(5), Math.round(c.alt), c.heading.toFixed(1), c.pitch.toFixed(1)].join(",");

/** location.search -> { flight, view, airport, cam, any } */
export function parseLink(search) {
  const q = new URLSearchParams(search || "");
  const flight = (q.get("flight") || "").trim().replace(/\s+/g, "").slice(0, 24);
  const ap = (q.get("airport") || "").trim().toUpperCase();
  const v = (q.get("view") || "").trim().toLowerCase();
  const cam = parseCam(q.get("cam"));
  const airport = /^[A-Z0-9]{3,4}$/.test(ap) ? ap : "";
  return { flight, view: VIEWS.includes(v) ? v : "drone", airport, cam, any: !!(flight || airport || cam) };
}

// keep the link readable: commas in cam and dashes in registrations stay as they are
const enc = v => encodeURIComponent(v).replace(/%2C/gi, ",");

/**
 * The query string for state s = { flight?, view?, airport?, cam? }, keeping every query parameter
 * that is not ours exactly as it was in `current`. Returns "" or "?...".
 */
export function buildSearch(current, s) {
  const keep = String(current || "").replace(/^\?/, "").split("&").filter(p => {
    if (!p) return false;
    let k = p.split("=")[0];
    try { k = decodeURIComponent(k); } catch { /* keep as is */ }
    return !KEYS.includes(k);
  });
  const ours = [];
  if (s.flight) {
    ours.push(`flight=${enc(s.flight)}`);
    if (s.view && s.view !== "drone" && VIEWS.includes(s.view)) ours.push(`view=${s.view}`);
  } else if (s.airport) ours.push(`airport=${enc(s.airport)}`);
  if (s.cam) ours.push(`cam=${fmtCam(s.cam)}`);
  const all = [...ours, ...keep];
  return all.length ? `?${all.join("&")}` : "";
}

/** what a link names a live track by: callsign, else registration, else its id (ICAO hex) */
export const linkName = t => (t?.meta?.cs || t?.meta?.reg || t?.id || "").trim();

/**
 * Find a live track by callsign, flight number, registration or ICAO hex (case / dash
 * insensitive). Only tracks with a position that the layer has an entry for qualify (so the camera
 * can go there). Best match: id > callsign > flight number > registration, then the freshest fix.
 */
export function resolveFlight(tracks, entries, query) {
  const raw = String(query || "").trim();
  if (!raw || !tracks) return null;
  const Q = raw.toUpperCase(), Qr = Q.replace(/[-\s]/g, ""), lo = raw.toLowerCase().replace(/^~/, "");
  let best = null, bestScore = 9;
  for (const t of tracks.values()) {
    if (!t.fix || (entries && !entries.has(t.id))) continue;
    const m = t.meta || {};
    const s = t.id === lo ? 0
      : m.cs && m.cs.toUpperCase() === Q ? 1
        : m.fl && m.fl.toUpperCase() === Q ? 2
          : m.reg && m.reg.toUpperCase().replace(/[-\s]/g, "") === Qr ? 3 : 9;
    if (s === 9) continue;
    if (s < bestScore || (s === bestScore && t.fix.t > best.fix.t)) { best = t; bestScore = s; }
  }
  return best;
}
