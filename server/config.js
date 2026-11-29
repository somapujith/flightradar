import "dotenv/config";

const num = (v, d) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const bool = (v, d) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  port: num(process.env.PORT, 8787),
  host: process.env.HOST || "0.0.0.0",

  // FlightRadar24 (via the flightradarapi SDK) — primary global source
  fr24: {
    enabled: bool(process.env.FR24_ENABLED, true),
    sweepSeconds: num(process.env.FR24_SWEEP_SECONDS, 30), // min revisit interval of one world tile
    focusSeconds: num(process.env.FR24_FOCUS_SECONDS, 8), // min refresh interval of the region users look at
    minGapMs: num(process.env.FR24_MIN_GAP_MS, 2500), // fastest request spacing the pacer may reach
    startGapMs: num(process.env.FR24_START_GAP_MS, 4000), // initial request spacing
    maxGapMs: num(process.env.FR24_MAX_GAP_MS, 20000), // slowest spacing after repeated HTTP 429
    tileCap: num(process.env.FR24_TILE_CAP, 1100), // target aircraft per tile (feed caps at 1500)
    user: process.env.FR24_USER || "",
    password: process.env.FR24_PASSWORD || "",
  },

  // adsb.lol (readsb v2 API) — high-rate regional source + global gap filler / fallback
  adsb: {
    enabled: bool(process.env.ADSB_ENABLED, true),
    baseUrl: (process.env.ADSB_BASE_URL || "https://api.adsb.lol").replace(/\/$/, ""),
    apiKey: process.env.ADSB_API_KEY || "",
    focusSeconds: num(process.env.ADSB_FOCUS_SECONDS, 3),
    minGapMs: num(process.env.ADSB_MIN_GAP_MS ?? process.env.ADSB_FALLBACK_GAP_MS, 1500),
    // global sweep over busy regions: "auto" = where FR24 data is stale, "always", "off"
    sweep: (process.env.ADSB_SWEEP || "auto").toLowerCase(),
    fr24FreshSeconds: num(process.env.ADSB_FR24_FRESH_SECONDS, 150), // FR24 tile younger than this = no adsb sweep needed
  },

  // OpenWeatherMap — optional secondary weather source (server-side proxy; key never sent to browsers)
  openweather: {
    apiKey: process.env.OPENWEATHER_API_KEY || "",
  },

  overpass: (process.env.OVERPASS_URLS || [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  ].join(",")).split(",").map(s => s.trim()).filter(Boolean),

  userAgent: process.env.HTTP_USER_AGENT || "radar3d/1.0 (3D flight radar; non-commercial)",
  staleAirSeconds: num(process.env.STALE_AIR_SECONDS, 240), // airborne: dropped after this once a source re-checked its area
  staleMaxSeconds: num(process.env.STALE_MAX_SECONDS, 480), // airborne: dropped after this no matter what
  staleGroundSeconds: num(process.env.STALE_GROUND_SECONDS, 300),
  broadcastMs: num(process.env.BROADCAST_MS, 1000),
};
