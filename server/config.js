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

  // Community ADS-B networks (readsb v2 JSON: {ac:[...], now, ...}). ADSB_ENABLED is the
  // master switch for all of them; each source can also be disabled on its own. All sources take
  // turns (round robin) in two jobs, each source behind its own pacer / quota budget:
  //  - focus: the area viewers look at, every ADSB_FOCUS_SECONDS
  //  - hub sweep (250 NM circles around ~100 busy airports), one request per gap below:
  //      FR24 stale in some areas -> fill those      (ADSB_FILL_GAP_MS)
  //      FR24 failing for ADSB_TAKEOVER_SECONDS      -> takeover: every hub (ADSB_TAKEOVER_GAP_MS)
  //      FR24 healthy                                 -> slow baseline (ADSB_BASELINE_GAP_SECONDS)
  //      nobody connected                             -> keep-warm (ADSB_IDLE_*_SECONDS)
  //  - adsb.lol takes part only as far as its daily quota budget allows (+ route lookups)
  adsb: {
    enabled: bool(process.env.ADSB_ENABLED, true),
    focusSeconds: num(process.env.ADSB_FOCUS_SECONDS, 5), // focus refresh interval, shared (alternating) by the sources
    // hub sweep: "auto" = fill where FR24 is stale + takeover + baseline, "always" = treat FR24 as stale everywhere, "off" = focus only
    sweep: (process.env.ADSB_SWEEP || "auto").toLowerCase(),
    fillGapMs: num(process.env.ADSB_FILL_GAP_MS, 4000), // spacing of fill requests (all sources together) while FR24 is partly stale
    takeoverGapMs: num(process.env.ADSB_TAKEOVER_GAP_MS, 2500), // spacing while FR24 is down (pacers still cap each source)
    fillSeconds: num(process.env.ADSB_FILL_SECONDS, 60), // min revisit interval of one busy stale hub (quieter hubs: 2-4x)
    fr24FreshSeconds: num(process.env.ADSB_FR24_FRESH_SECONDS, 150), // FR24 tile younger than this = no fill needed
    takeoverSeconds: num(process.env.ADSB_TAKEOVER_SECONDS, 60), // FR24 without a good answer this long = ADS-B covers every hub
    baselineGapSeconds: num(process.env.ADSB_BASELINE_GAP_SECONDS, 20), // FR24 healthy, viewers on: one hub refresh per N s (0 = off)
    idleGapSeconds: num(process.env.ADSB_IDLE_GAP_SECONDS, 60), // nobody connected, FR24 healthy: one hub per N s (0 = off)
    idleTakeoverGapSeconds: num(process.env.ADSB_IDLE_TAKEOVER_GAP_SECONDS, 15), // nobody connected, FR24 down: keep the store warm (0 = off)
    idleSeconds: num(process.env.ADSB_IDLE_SECONDS, 120), // "nobody connected" = no client for this long
  },
  adsbfi: {
    enabled: bool(process.env.ADSBFI_ENABLED, true),
    baseUrl: (process.env.ADSBFI_BASE_URL || "https://opendata.adsb.fi/api").replace(/\/$/, ""),
    pointPath: process.env.ADSBFI_POINT_PATH || "/v3/lat/{lat}/lon/{lon}/dist/{nm}", // v2 path is deprecated upstream
    // documented: 1 request/s, max 250 NM, personal / non-commercial use, cite + link adsb.fi;
    // 4xx answers (incl. 429) count toward a temporary IP ban -> stay at half the limit or slower
    minGapMs: num(process.env.ADSBFI_MIN_GAP_MS, 2000),
  },
  airplaneslive: {
    // off by default: the API answers HTTP 403 "please contact us" to unregistered projects (re-checked
    // 2026-11-30). Enable only after airplanes.live approved this deployment.
    enabled: bool(process.env.AIRPLANESLIVE_ENABLED, false),
    baseUrl: (process.env.AIRPLANESLIVE_BASE_URL || "https://api.airplanes.live").replace(/\/$/, ""),
    pointPath: process.env.AIRPLANESLIVE_POINT_PATH || "/v2/point/{lat}/{lon}/{nm}",
    minGapMs: num(process.env.AIRPLANESLIVE_MIN_GAP_MS, 2000), // documented limit: 1 request/s
  },
  adsblol: {
    enabled: bool(process.env.ADSBLOL_ENABLED, true),
    baseUrl: (process.env.ADSBLOL_BASE_URL || process.env.ADSB_BASE_URL || "https://api.adsb.lol").replace(/\/$/, ""),
    pointPath: process.env.ADSBLOL_POINT_PATH || "/v2/point/{lat}/{lon}/{nm}",
    // sent as `x-api-key`. Without a key the quota is 500 requests/day *per IP* - on a host with shared
    // egress IPs (Render free plan) other tenants use it up. A free key is counted per key instead:
    // anonymous 500/day, ad-hoc (request form) 1,000/day, feeder 7,200/day (see api.adsb.lol/docs)
    apiKey: process.env.ADSBLOL_API_KEY || process.env.ADSB_API_KEY || "",
    minGapMs: num(process.env.ADSBLOL_MIN_GAP_MS ?? process.env.ADSB_MIN_GAP_MS ?? process.env.ADSB_FALLBACK_GAP_MS, 1500),
    focusSeconds: num(process.env.ADSBLOL_FOCUS_SECONDS, 15), // min spacing of adsb.lol point queries (its quota budget is usually slower)
    quotaShare: Math.min(1, Math.max(0.1, num(process.env.ADSBLOL_QUOTA_SHARE, 0.9))), // spend at most this share of the quota
    assumedDailyQuota: num(process.env.ADSBLOL_DAILY_QUOTA, 500), // used until the first x-ratelimit-* headers arrive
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

  // generic, descriptive, no personal details (used for every upstream except the FR24 SDK)
  userAgent: process.env.HTTP_USER_AGENT || "AeroScope3D/1.0 (open-source 3D flight radar viewer; non-commercial)",
  staleAirSeconds: num(process.env.STALE_AIR_SECONDS, 240), // airborne: dropped after this once a source re-checked its area
  staleMaxSeconds: num(process.env.STALE_MAX_SECONDS, 480), // airborne: dropped after this no matter what
  staleGroundSeconds: num(process.env.STALE_GROUND_SECONDS, 300),
  broadcastMs: num(process.env.BROADCAST_MS, 1000),
};
