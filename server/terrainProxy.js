// Same-origin terrain tile cache: GET /terrain/{z}/{x}/{y}.png -> AWS Terrain Tiles (Terrarium PNG,
// public bucket elevation-tiles-prod), the Node twin of the Cloudflare Worker route (worker/index.js)
// so Render and local `npm start` serve terrain the same way the edge does.
//
// - Only real tile coordinates are accepted (z 0-15, 0 <= x, y < 2^z), anything else is 400: not an
//   open proxy. Upstream 404s are passed through (and remembered for an hour).
// - Tiles are immutable: kept in a bounded in-memory LRU (TERRAIN_CACHE_MB, default 64 MB, about
//   600-1500 tiles) and sent with Cache-Control public, max-age 30 days, immutable.
// - Concurrent requests for the same tile share one upstream fetch; the three S3 endpoint spellings
//   are rotated and retried in turn.
// Hooked into server/index.js with one line (before the /api routes).

const RE = /^\/terrain\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})\.png$/;
const MAX_Z = 15;
const HOSTS = [
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium",
  "https://elevation-tiles-prod.s3.amazonaws.com/terrarium",
  "https://elevation-tiles-prod.s3.us-east-1.amazonaws.com/terrarium",
];
const CAP_BYTES = Math.max(4, Number(process.env.TERRAIN_CACHE_MB) || 64) * 1048576;
const MISSING_MS = 3600e3;
const MISSING_CAP = 4000;
const UPSTREAM_TIMEOUT_MS = 20000;

const TILE_CACHE = "public, max-age=2592000, immutable";
const BASE = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-expose-headers": "x-terrain-cache",
  "timing-allow-origin": "*",
};

const lru = new Map(); // "z/x/y" -> { buf, etag, lastModified }  (Map order = recency)
let bytes = 0;
const inflight = new Map(); // "z/x/y" -> Promise<entry | null>  (null = 404 upstream)
const missing = new Map(); // "z/x/y" -> expiry (ms)
export const terrainStats = { hits: 0, misses: 0, shared: 0, notFound: 0, errors: 0, get tiles() { return lru.size; }, get mb() { return +(bytes / 1048576).toFixed(1); } };

/** [z, x, y] of a valid tile path, or null */
export function parseTile(pathname) {
  const m = RE.exec(pathname);
  if (!m) return null;
  const z = +m[1], x = +m[2], y = +m[3];
  if (z > MAX_Z) return null;
  const n = 2 ** z;
  return x < n && y < n ? [z, x, y] : null;
}

function remember(key, entry) {
  lru.set(key, entry);
  bytes += entry.buf.length;
  while (bytes > CAP_BYTES && lru.size > 1) {
    const [k, old] = lru.entries().next().value;
    lru.delete(k);
    bytes -= old.buf.length;
  }
}

async function upstream(z, x, y) {
  let lastErr = null;
  for (let i = 0; i < HOSTS.length; i++) {
    try {
      const r = await fetch(`${HOSTS[(x + y + i) % HOSTS.length]}/${z}/${x}/${y}.png`, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      if (r.status === 404) { await r.body?.cancel(); return null; }
      if (!r.ok) { await r.body?.cancel(); lastErr = new Error(`upstream HTTP ${r.status}`); continue; }
      return { buf: Buffer.from(await r.arrayBuffer()), etag: r.headers.get("etag") || "", lastModified: r.headers.get("last-modified") || "" };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("upstream failed");
}

function reply(res, status, headers, body) {
  if (res.destroyed) return;
  res.writeHead(status, { ...BASE, ...headers });
  res.end(body);
}

/** handles a /terrain/... request completely */
export async function serveTerrain(req, res, url = new URL(req.url, "http://x")) {
  if (req.method === "OPTIONS") return reply(res, 204, { "access-control-max-age": "86400" });
  if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, { "content-type": "text/plain", allow: "GET, HEAD, OPTIONS" }, "method not allowed");
  const t = parseTile(url.pathname);
  if (!t) return reply(res, 400, { "content-type": "text/plain", "cache-control": "no-store" }, "bad tile: expected /terrain/{z}/{x}/{y}.png with z 0-15 and 0 <= x, y < 2^z");
  const key = t.join("/");
  const head = req.method === "HEAD";

  let entry = lru.get(key), state = "HIT";
  if (entry) { lru.delete(key); lru.set(key, entry); terrainStats.hits++; }
  else {
    const gone = missing.get(key);
    if (gone && gone > Date.now()) entry = null;
    else {
      state = "MISS";
      let p = inflight.get(key);
      if (p) terrainStats.shared++;
      else {
        terrainStats.misses++;
        p = upstream(...t).catch(e => { terrainStats.errors++; throw e; }).finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      try { entry = await p; }
      catch (e) {
        return reply(res, 502, { "content-type": "text/plain", "cache-control": "no-store" }, `terrain upstream failed: ${e?.message || e}`);
      }
      if (entry && !lru.has(key)) remember(key, entry);
      if (!entry && !missing.has(key)) {
        if (missing.size >= MISSING_CAP) missing.clear();
        missing.set(key, Date.now() + MISSING_MS);
      }
    }
  }
  if (!entry) {
    terrainStats.notFound++;
    return reply(res, 404, { "content-type": "text/plain", "cache-control": "public, max-age=3600", "x-terrain-cache": state }, head ? undefined : "tile not found");
  }
  const headers = { "content-type": "image/png", "cache-control": TILE_CACHE, "x-terrain-cache": state, "content-length": entry.buf.length };
  if (entry.etag) headers.etag = entry.etag;
  if (entry.lastModified) headers["last-modified"] = entry.lastModified;
  const inm = req.headers["if-none-match"];
  if (inm && entry.etag && inm.split(/\s*,\s*/).includes(entry.etag)) {
    delete headers["content-length"];
    return reply(res, 304, headers);
  }
  return reply(res, 200, headers, head ? undefined : entry.buf);
}
