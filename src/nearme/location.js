// User location: browser Geolocation (only when asked), localStorage persistence and a local-only
// place label (nearest airport city from the bundled airport DB — no reverse-geocoding service,
// no IP lookup: the location never leaves the browser through this add-on).
const STORE = "aeroscope.nearme.v1";
const DEFAULTS = { loc: null, radiusKm: 25, rings: true, alerts: false, airborne: true, open: false };

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || "{}");
    const out = { ...DEFAULTS, ...s };
    if (!out.loc || !Number.isFinite(out.loc.lat) || !Number.isFinite(out.loc.lon)) out.loc = null;
    if (![10, 25, 50, 100].includes(out.radiusKm)) out.radiusKm = 25;
    return out;
  } catch { return { ...DEFAULTS }; }
}
export function saveSettings(s) {
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* private mode: session only */ }
}

const MESSAGES = {
  denied: "Location access is blocked for this site. You can allow it in your browser's site settings — or just set your location manually.",
  unavailable: "Your device couldn't work out where you are right now (no GPS / Wi-Fi fix).",
  timeout: "Finding your location took too long.",
  unsupported: "This browser doesn't offer location services.",
  insecure: "Your browser only shares location over a secure (https) connection.",
};

/** One-shot browser geolocation. Resolves {lat, lon, acc}; rejects Error with .kind + friendly .message */
export function locate({ timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const fail = kind => reject(Object.assign(new Error(MESSAGES[kind] || MESSAGES.unavailable), { kind }));
    if (!window.isSecureContext) return fail("insecure");
    if (!navigator.geolocation) return fail("unsupported");
    let done = false;
    // the permission prompt itself does not count toward the API timeout: hard stop after a while
    const guard = setTimeout(() => { if (!done) { done = true; fail("timeout"); } }, timeout + 45000);
    navigator.geolocation.getCurrentPosition(p => {
      if (done) return;
      done = true; clearTimeout(guard);
      resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || null });
    }, err => {
      if (done) return;
      done = true; clearTimeout(guard);
      fail(err.code === 1 ? "denied" : err.code === 3 ? "timeout" : "unavailable");
    }, { enableHighAccuracy: false, timeout, maximumAge: 5 * 60e3 });
  });
}

export const fmtCoord = (lat, lon) =>
  `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(3)}°${lon >= 0 ? "E" : "W"}`;

/** Human label from the local airport DB: "Near London", or plain coordinates in the wilderness. */
export function placeLabel(airports, lat, lon) {
  const n = airports?.nearby?.(lat, lon, 60000, 2)?.[0] || airports?.nearest?.(lat, lon, 40000, 1);
  if (!n) return fmtCoord(lat, lon);
  const city = n.ap.city || n.ap.name;
  return n.d < 3500 && n.ap.size >= 2 ? `${n.ap.name}` : `Near ${city}`;
}
