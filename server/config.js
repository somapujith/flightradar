import "dotenv/config";

const num = (v, d) => (v === undefined || v === "" ? d : Number(v));
const bool = (v, d) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  port: num(process.env.PORT, 8787),
  host: process.env.HOST || "0.0.0.0",

  // FlightRadar24 (via the flightradarapi SDK) — primary global source
  fr24: {
    enabled: bool(process.env.FR24_ENABLED, true),
    sweepSeconds: num(process.env.FR24_SWEEP_SECONDS, 30), // whole-world refresh
    focusSeconds: num(process.env.FR24_FOCUS_SECONDS, 8), // refresh of the region users look at
    concurrency: num(process.env.FR24_CONCURRENCY, 1),
    minGapMs: num(process.env.FR24_MIN_GAP_MS, 1500), // min spacing between feed requests
    user: process.env.FR24_USER || "",
    password: process.env.FR24_PASSWORD || "",
  },

  // adsb.lol (readsb v2 API) — high-rate regional source + fallback global source
  adsb: {
    enabled: bool(process.env.ADSB_ENABLED, true),
    baseUrl: (process.env.ADSB_BASE_URL || "https://api.adsb.lol").replace(/\/$/, ""),
    apiKey: process.env.ADSB_API_KEY || "",
    focusSeconds: num(process.env.ADSB_FOCUS_SECONDS, 3),
    fallbackSweepGapMs: num(process.env.ADSB_FALLBACK_GAP_MS, 1300),
  },

  overpass: (process.env.OVERPASS_URLS || [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  ].join(",")).split(",").map(s => s.trim()).filter(Boolean),

  userAgent: process.env.HTTP_USER_AGENT || "radar3d/1.0 (3D flight radar; non-commercial)",
  staleAirSeconds: num(process.env.STALE_AIR_SECONDS, 240),
  staleGroundSeconds: num(process.env.STALE_GROUND_SECONDS, 300),
  broadcastMs: num(process.env.BROADCAST_MS, 1000),
};
