// Cloudflare Worker for flightradar.<account>.workers.dev
//
// Serves the built site (static assets from dist/) and forwards the live-data API to the Node
// backend (server/index.js), which runs wherever Node can run continuously and is reached
// through a cloudflared tunnel:
//   /api/*  -> BACKEND_ORIGIN/api/*   (HTTP, passed through as-is)
//   /ws     -> BACKEND_ORIGIN/ws      (WebSocket upgrade passed through)
//   /terrain/{z}/{x}/{y}.png -> AWS Terrain Tiles (Terrarium PNG), cached at the edge (see below)
// BACKEND_ORIGIN (wrangler.jsonc "vars") is the backend's URL, e.g. the Render web service
// https://aeroscope3d.onrender.com (or a cloudflared tunnel URL).
//
// Keep-alive (scheduled(), wrangler.jsonc "triggers"): every 10 minutes the Worker GETs
// BACKEND_ORIGIN/api/health so the free Render instance (which sleeps after ~15 minutes without
// inbound traffic) stays awake. Render's free plan includes 750 instance-hours per month, enough
// for exactly one always-on service (a 31-day month is 744 h); a second free service kept awake the
// same way would run out mid-month. The alternative is a paid Starter instance, which never
// sleeps. If a ping is missed the front end's wake-up screen (src/ui/startup.js) still covers the
// cold start.

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS", "access-control-allow-headers": "*" };

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
}

const backendOrigin = env => (env.BACKEND_ORIGIN || "").trim().replace(/\/+$/, "");

// ------------------------------------------------------------------ terrain tile cache
// The terrain worker (src/terrain/worker.js) fetches /terrain/{z}/{x}/{y}.png same-origin and
// falls back to the S3 bucket directly when this route fails. Tiles are immutable, so they are kept
// in the edge cache (Cache API, per data center) for a year and in the browser for 30 days.
// Only real tile coordinates are accepted (z 0-15, 0 <= x, y < 2^z): not an open proxy.
// Note: Cloudflare has documented Cache API operations as having no effect on *.workers.dev in the
// past; the response header x-terrain-cache: HIT / MISS shows whether the edge cache is live (if it
// always says MISS, attach the Worker to a custom domain). The subrequest also carries cf cache
// options, a second edge-cache layer where available.
const TERRAIN_RE = /^\/terrain\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})\.png$/;
const TERRAIN_MAX_Z = 15;
const TERRAIN_HOSTS = [
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium",
  "https://elevation-tiles-prod.s3.amazonaws.com/terrarium",
];
const TILE_CACHE = "public, max-age=2592000, s-maxage=31536000, immutable"; // browser 30 d, edge 1 y
const MISSING_CACHE = "public, max-age=3600, s-maxage=86400"; // a 404 from the bucket
const TERRAIN_HEADERS = { ...CORS, "access-control-expose-headers": "x-terrain-cache", "timing-allow-origin": "*" };

const terrainError = (status, msg) =>
  new Response(msg, { status, headers: { "content-type": "text/plain", "cache-control": "no-store", ...TERRAIN_HEADERS } });

/** [z, x, y] of a valid tile path, or null */
function parseTerrainPath(pathname) {
  const m = TERRAIN_RE.exec(pathname);
  if (!m) return null;
  const z = +m[1], x = +m[2], y = +m[3];
  if (z > TERRAIN_MAX_Z) return null;
  const n = 2 ** z;
  return x < n && y < n ? [z, x, y] : null;
}

async function terrain(request, url, ctx) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...TERRAIN_HEADERS, "access-control-max-age": "86400" } });
  if (request.method !== "GET" && request.method !== "HEAD") return terrainError(405, "method not allowed");
  const t = parseTerrainPath(url.pathname);
  if (!t) return terrainError(400, "bad tile: expected /terrain/{z}/{x}/{y}.png with z 0-15 and 0 <= x, y < 2^z");
  const [z, x, y] = t;
  // canonical key: no query string, no client headers (cache busting cannot fill the cache)
  const key = new Request(`${url.origin}/terrain/${z}/${x}/${y}.png`, { method: "GET" });
  const cache = caches.default;
  let hit = null;
  try { hit = await cache.match(key); } catch { /* cache unavailable: fetch upstream */ }
  if (hit) return withState(hit, "HIT", request);

  let res = null, lastErr = "";
  for (let i = 0; i < TERRAIN_HOSTS.length && !res; i++) {
    try {
      const r = await fetch(`${TERRAIN_HOSTS[(x + y + i) % TERRAIN_HOSTS.length]}/${z}/${x}/${y}.png`, {
        cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 31536000, 404: 86400, "500-599": 0 } },
      });
      if (r.ok || r.status === 404) res = r;
      else { lastErr = `upstream HTTP ${r.status}`; r.body?.cancel(); }
    } catch (e) { lastErr = String(e?.message || e); }
  }
  if (!res) return terrainError(502, `terrain upstream failed: ${lastErr}`);

  const ok = res.ok;
  const headers = new Headers({ ...TERRAIN_HEADERS, "content-type": ok ? "image/png" : "text/plain", "cache-control": ok ? TILE_CACHE : MISSING_CACHE });
  for (const h of ["etag", "last-modified"]) { const v = res.headers.get(h); if (v && ok) headers.set(h, v); }
  const body = ok ? await res.arrayBuffer() : "tile not found";
  const stored = new Response(body, { status: ok ? 200 : 404, headers });
  ctx.waitUntil(cache.put(key, stored.clone()).catch(() => {}));
  return withState(stored, "MISS", request);
}

function withState(res, state, request) {
  const out = new Response(request.method === "HEAD" ? null : res.body, res);
  out.headers.set("x-terrain-cache", state);
  return out;
}

// ------------------------------------------------------------------ keep-alive
async function keepAlive(env) {
  const origin = backendOrigin(env);
  if (!/^https?:\/\//.test(origin)) { console.log("[keepalive] BACKEND_ORIGIN not set"); return; }
  const t0 = Date.now();
  try {
    // a sleeping free instance takes 30-60 s to answer the first request; Cron Triggers may run
    // that long, so the ping simply waits for the cold start
    const r = await fetch(`${origin}/api/health`, { headers: { "user-agent": "aeroscope-keepalive (cloudflare cron)" } });
    await r.body?.cancel();
    console.log(`[keepalive] ${origin}/api/health -> ${r.status} in ${Date.now() - t0} ms`);
  } catch (e) {
    console.log(`[keepalive] ${origin}/api/health failed after ${Date.now() - t0} ms: ${e?.message || e}`);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/terrain/")) return terrain(request, url, ctx);
    const isApi = url.pathname.startsWith("/api/") || url.pathname === "/ws";
    if (!isApi) return env.ASSETS.fetch(request);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-max-age": "86400" } });

    const origin = backendOrigin(env);
    if (!/^https?:\/\//.test(origin)) return json(503, { error: "backend not configured", hint: "set the BACKEND_ORIGIN variable (wrangler.jsonc vars) to the backend URL" });

    const target = new URL(url.pathname + url.search, origin);
    // new Request(target, request) keeps method, headers (incl. Upgrade: websocket) and body,
    // so WebSocket handshakes pass straight through to the backend
    const upstream = new Request(target, request);
    try {
      const res = await fetch(upstream);
      if (res.status === 101) return res; // WebSocket: hand the upgraded socket back untouched
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
      return out;
    } catch (e) {
      return json(502, { error: "backend unreachable", detail: String(e && e.message || e) });
    }
  },

  // Cron Trigger (wrangler.jsonc "triggers.crons"): keep the free Render backend awake
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(keepAlive(env));
  },
};
