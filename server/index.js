// radar3d backend: aggregates FlightRadar24 + community ADS-B (adsb.fi, airplanes.live,
// adsb.lol) into one live picture,
// streams it to browsers over WebSocket and proxies details / airports / weather.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import { config } from "./config.js";
import { AircraftStore } from "./store.js";
import { FR24Provider } from "./providers/fr24.js";
import { CommunityAdsb } from "./providers/community.js";
import { getLayoutJson } from "./osm.js";
import { airlineLogo } from "./logos.js";
import { RawJson, toRawJson, brotliEnabled } from "./httpcache.js";
import { Wire } from "./wire.js";
import { clientConnected, clientDisconnected } from "./activity.js";
import { attachHistory } from "./history.js";

const store = new AircraftStore();
const history = attachHistory(store); // last 60 min of traffic for replay (/api/history)
const clients = new Set();
let lastClientAt = 0; // last moment a browser was connected (community fill pauses when idle)

// focus regions = where connected users are looking (most recent first)
const focus = () => [...clients].filter(c => c.view && Date.now() - c.view.at < 60000)
  .sort((a, b) => b.view.at - a.view.at).map(c => c.view);

const fr24 = config.fr24.enabled ? new FR24Provider(store, focus) : null;
// community ADS-B: focus where users look + fill wherever FR24 data is stale (everywhere, when FR24 is off or down)
const fr24CoverAge = (lat, lon) => (fr24 ? fr24.coverAge(lat, lon) : Infinity);
const adsb = new CommunityAdsb(store, {
  focus, coverAge: fr24CoverAge, fr24State: () => (fr24 ? fr24.availability() : "off"),
  active: () => clients.size > 0 || Date.now() - lastClientAt < config.adsb.idleSeconds * 1000,
});

// ------------------------------------------------------------------ helpers
const DIST = path.resolve(process.env.DIST_DIR || "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".glb": "model/gltf-binary", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".xml": "text/xml", ".ktx2": "image/ktx2", ".avif": "image/avif", ".webp": "image/webp" };
const cache = new Map();
/** memoised async call; failures are remembered for errTtlMs so a broken upstream isn't hammered */
async function cached(key, ttlMs, fn, errTtlMs = 0) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < (hit.err ? errTtlMs : ttlMs)) { if (hit.err) throw hit.err; return hit.v; }
  try {
    const v = await fn();
    cache.set(key, { t: Date.now(), v });
    return v;
  } catch (e) {
    if (errTtlMs) cache.set(key, { t: Date.now(), err: e });
    throw e;
  } finally {
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
  }
}
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`${what} timed out`), { code: 504 })), ms))]);
const httpError = (code, msg) => Object.assign(new Error(msg), { code });
const send = (res, code, body, type = "application/json", extra = {}) => {
  res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*", "cache-control": "no-store", ...extra });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

// ------------------------------------------------------------------ OpenWeatherMap (optional)
const owm = {
  status: { name: "OpenWeatherMap", configured: !!config.openweather.apiKey, ok: false, rejected: false, lastOk: 0, lastErr: config.openweather.apiKey ? "" : "not configured" },
  rejectedUntil: 0,
  tiles: new Map(), // LRU: key -> {t, buf}
  check() {
    if (!config.openweather.apiKey) throw httpError(404, "not configured");
    if (Date.now() < this.rejectedUntil) throw httpError(503, "key rejected");
  },
  async call(url) {
    this.check();
    let r;
    try { r = await fetch(`${url}${url.includes("?") ? "&" : "?"}appid=${encodeURIComponent(config.openweather.apiKey)}`, { headers: { "user-agent": config.userAgent }, signal: AbortSignal.timeout(10000) }); }
    catch (e) { this.status.ok = false; this.status.lastErr = e.name === "TimeoutError" ? "timeout" : "network error"; throw httpError(502, `OpenWeatherMap ${this.status.lastErr}`); }
    if (r.status === 401) {
      r.body?.cancel().catch(() => {});
      this.rejectedUntil = Date.now() + 15 * 60000;
      Object.assign(this.status, { ok: false, rejected: true, lastErr: "key rejected (HTTP 401), retrying in 15 min" });
      console.warn("[owm] API key rejected (HTTP 401); backing off 15 min");
      throw httpError(503, "key rejected");
    }
    if (r.status === 429) { r.body?.cancel().catch(() => {}); this.status.lastErr = "rate limited"; throw httpError(503, "OpenWeatherMap rate limited"); }
    if (!r.ok) { r.body?.cancel().catch(() => {}); this.status.lastErr = `HTTP ${r.status}`; throw httpError(502, `OpenWeatherMap HTTP ${r.status}`); }
    Object.assign(this.status, { ok: true, rejected: false, lastOk: Date.now(), lastErr: "" });
    return r;
  },
};

async function owmWeather(url) {
  const lat = Number(url.searchParams.get("lat")), lon = Number(url.searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw httpError(400, "lat & lon required");
  owm.check();
  const la = Math.round(lat * 10) / 10, lo = Math.round(lon * 10) / 10;
  return cached(`owm:${la},${lo}`, 600000, async () => {
    const r = await owm.call(`https://api.openweathermap.org/data/2.5/weather?lat=${la}&lon=${lo}&units=metric`);
    const j = await r.json();
    const w = j.weather?.[0] || {};
    const dt = (j.dt || Date.now() / 1000);
    return {
      source: "openweathermap", lat: j.coord?.lat ?? la, lon: j.coord?.lon ?? lo, time: dt * 1000,
      cloudCover: j.clouds?.all ?? 0, rain1h: j.rain?.["1h"] || 0, snow1h: j.snow?.["1h"] || 0,
      visibility: j.visibility ?? null, windSpeed: j.wind?.speed ?? 0, windDir: j.wind?.deg ?? 0, windGust: j.wind?.gust ?? null,
      tempC: j.main?.temp ?? null, weatherId: w.id ?? null, description: w.description || "",
      isDay: j.sys?.sunrise && j.sys?.sunset ? dt >= j.sys.sunrise && dt < j.sys.sunset : true,
      thunder: w.id >= 200 && w.id < 300,
    };
  }, 30000);
}

const OWM_LAYERS = new Set(["clouds_new", "precipitation_new", "wind_new", "temp_new"]);
async function owmTile([, layer, z, x, y]) {
  z = +z; x = +x; y = +y;
  if (!OWM_LAYERS.has(layer)) throw httpError(400, "unknown layer");
  if (z > 10 || x >= 2 ** z || y >= 2 ** z) throw httpError(400, "bad tile");
  owm.check();
  const key = `${layer}/${z}/${x}/${y}`;
  const hit = owm.tiles.get(key);
  if (hit && Date.now() - hit.t < 600000) { owm.tiles.delete(key); owm.tiles.set(key, hit); return hit.buf; }
  const r = await owm.call(`https://tile.openweathermap.org/map/${key}.png`);
  const buf = Buffer.from(await r.arrayBuffer());
  owm.tiles.set(key, { t: Date.now(), buf });
  while (owm.tiles.size > 2000) owm.tiles.delete(owm.tiles.keys().next().value);
  return buf;
}

// ------------------------------------------------------------------ routes
function statusPayload() {
  return {
    type: "status", now: Date.now(), counts: store.counts(), clients: clients.size, store: store.stats,
    // one entry per provider: {name, ok, state, lastOk, lastErr, mode, quota?, ...}
    sources: {
      fr24: fr24?.status || { name: "FlightRadar24", ok: false, health: "disabled", state: "disabled", lastOk: 0, lastErr: "disabled", mode: "disabled (FR24_ENABLED=false)" },
      ...adsb.statuses(), // adsbfi, airplaneslive, adsblol
      adsb: adsb.summary(), // legacy aggregate of the three above (alias: true) for older clients
      weather: owm.status,
    },
  };
}
// serialized status, shared for 1 s (reconnect storms don't recount the store per client)
let statusCache = { t: 0, json: "" };
function statusJson() {
  const now = Date.now();
  if (now - statusCache.t >= 1000) statusCache = { t: now, json: JSON.stringify(statusPayload()) };
  return statusCache.json;
}

// /api/flights: serialized (and gzipped, lazily) once per store version, reused for at least
// 1 s even while the version moves; `now` is the build time of that body
const FLIGHTS_TTL_MS = 1000;
let flightsCache = null;
function flightsBody() {
  const now = Date.now(), c = flightsCache;
  if (c && (now - c.t < FLIGHTS_TTL_MS || (c.v === store.version && c.n === store.map.size && now - c.t < 30000))) return c.body;
  flightsCache = { t: now, v: store.version, n: store.map.size, body: new RawJson(`{"now":${now},${store.snapshotJson()}}`) };
  return flightsCache.body;
}

const routes = [
  [/^\/api\/health$/, async () => statusPayload()],
  [/^\/api\/flights$/, async () => flightsBody()],
  [/^\/api\/history(\/stats)?$/, async ([, sub], url) => history.route(url, sub)],
  [/^\/api\/flight\/([\w-]{1,24})$/, async ([, id]) => {
    const a = store.get(id);
    const fr24Id = a?.fr24Id || (/^[0-9a-f]{8}$/.test(id) ? id : id.startsWith("fr") ? id.slice(2) : "");
    if (!a && !fr24Id) throw httpError(404, "unknown aircraft");
    let details = null;
    if (fr24 && fr24Id) {
      details = await cached(`fd:${fr24Id}`, 30000, () => withTimeout(fr24.details(fr24Id), 15000, "FlightRadar24 details"), 15000)
        .catch(e => ({ error: e.message }));
    }
    if ((!details || details.error || !details.origin) && adsb.lol && a?.cs) {
      const r = await withTimeout(adsb.route(a.cs, a.lat, a.lon), 8000, "route lookup").catch(() => null);
      if (r) details = { ...(details && !details.error ? details : {}), routeOnly: !(details && !details.error), origin: details?.origin || { iata: r.from }, destination: details?.destination || { iata: r.to } };
    }
    return { id, live: a ? AircraftStore.meta(a) : null, details };
  }],
  [/^\/api\/airport\/([A-Za-z0-9]{3,4})\/board$/, async ([, code]) => {
    if (!fr24) return { arrivals: [], departures: [], error: "FlightRadar24 disabled" };
    return cached(`board:${code.toUpperCase()}`, 90000, () => withTimeout(fr24.airportBoard(code), 20000, "airport board"), 30000);
  }],
  [/^\/api\/airport\/(\w{3,4})\/layout$/, async ([, code], url) => {
    const bbox = (url.searchParams.get("bbox") || "").split(",").map(Number);
    if (bbox.length !== 4 || bbox.some(v => !Number.isFinite(v))) throw httpError(400, "bbox=s,w,n,e required");
    return getLayoutJson(code, bbox);
  }],
  [/^\/api\/airport\/(\w{3,4})\/area$/, async ([, code], url) => {
    const bbox = (url.searchParams.get("bbox") || "").split(",").map(Number);
    if (bbox.length !== 4 || bbox.some(v => !Number.isFinite(v))) throw httpError(400, "bbox=s,w,n,e required");
    let getArea;
    // getAreaJson serves the disk-cached text as is (no parse + re-stringify per request)
    try { const mod = await import("./area.js"); getArea = mod.getAreaJson || mod.getArea; } catch { throw httpError(404, "area not available"); }
    if (typeof getArea !== "function") throw httpError(404, "area not available");
    return getArea(code.toUpperCase(), bbox);
  }],
  [/^\/api\/metar\/(\w{4})$/, async ([, icao]) => cached(`metar:${icao}`, 300000, async () => {
    const r = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`, { headers: { "user-agent": config.userAgent }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json().catch(() => []);
    const m = j[0];
    return m ? { icao: m.icaoId, raw: m.rawOb, wdir: m.wdir, wspd: m.wspd, wgst: m.wgst, visib: m.visib, temp: m.temp, dewp: m.dewp, altim: m.altim, cat: m.fltCat, clouds: m.clouds, time: m.reportTime } : null;
  }, 60000)],
  [/^\/api\/weather\/owm$/, async (m, url) => owmWeather(url)],
  [/^\/api\/airline\/([A-Za-z0-9]{3})\/logo$/, airlineLogo],
  [/^\/api\/weather\/tiles\/(\w+)\/(\d{1,2})\/(\d{1,4})\/(\d{1,4})\.png$/, async m => ({ png: await owmTile(m) })],
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/terrain/")) return (await import("./terrainProxy.js")).serveTerrain(req, res, url); // terrain tile cache (server/terrainProxy.js)
  if (url.pathname.startsWith("/api/")) {
    for (const [re, fn] of routes) {
      const m = url.pathname.match(re);
      if (!m) continue;
      try {
        const v = await fn(m, url);
        if (v?.png) return send(res, 200, v.png, "image/png", { "cache-control": "public, max-age=600" });
        // gzip large JSON (airport layout / diorama area payloads are several MB). Serialized and
        // gzipped once per result object (cached results, layouts, the flights snapshot), not per request.
        const body = toRawJson(v);
        if (body.json.length > 32768) {
          if (brotliEnabled && acceptsEnc(req, "br")) return send(res, 200, await body.brotli(), "application/json", { "content-encoding": "br", vary: "accept-encoding" });
          if (acceptsEnc(req, "gzip")) return send(res, 200, await body.gzip(), "application/json", { "content-encoding": "gzip", vary: "accept-encoding" });
        }
        return send(res, 200, body.json);
      } catch (e) {
        const code = Number.isInteger(e.code) && e.code >= 400 && e.code < 600 ? e.code : 502;
        return send(res, code, { error: e.message });
      }
    }
    return send(res, 404, { error: "not found" });
  }
  // static (production build)
  return serveStatic(req, res, url).catch(e => {
    if (!res.headersSent) send(res, 500, "static file error", "text/plain");
    else res.destroy(e);
  });
});

// ------------------------------------------------------------------ static files
// Async fs only. Precompressed <file>.br / <file>.gz siblings (written at build time by the
// precompress plugin in vite.config.js) are served by Accept-Encoding; compressible files without
// one are gzipped on the fly. Hashed /assets/* and the Cesium static folder are immutable for a
// year; index.html must revalidate; everything else gets a short max-age plus ETag / 304.
const COMPRESSIBLE_EXT = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".wasm", ".xml", ".txt", ".glb", ".gltf", ".ktx2", ".bin", ".csv", ".geojson"]);
const INDEX = path.join(DIST, "index.html");
const variants = new Map(); // file -> { key, br, gz } (sibling stats, keyed by the file's mtime/size)
const statOrNull = p => fs.promises.stat(p).then(s => (s.isFile() ? s : null), () => null);
async function precompressed(file, st) {
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = variants.get(file);
  if (hit && hit.key === key) return hit;
  const [br, gz] = await Promise.all([statOrNull(file + ".br"), statOrNull(file + ".gz")]);
  // ignore stale siblings (older than the file they claim to compress)
  const v = { key, br: br && br.mtimeMs >= st.mtimeMs - 2000 ? br.size : 0, gz: gz && gz.mtimeMs >= st.mtimeMs - 2000 ? gz.size : 0 };
  if (variants.size > 5000) variants.clear();
  variants.set(file, v);
  return v;
}
function acceptsEnc(req, enc) {
  const h = String(req.headers["accept-encoding"] || "").toLowerCase();
  const m = h.match(new RegExp(`(?:^|,)\\s*${enc}\\s*(?:;\\s*q=([0-9.]+))?\\s*(?:,|$)`));
  return !!m && (m[1] === undefined || Number(m[1]) > 0);
}
async function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed", "text/plain", { allow: "GET, HEAD" });
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, "bad path", "text/plain"); }
  let file = path.join(DIST, rel);
  if (file !== DIST && !file.startsWith(DIST + path.sep)) return send(res, 403, "forbidden", "text/plain");
  let st = await statOrNull(file);
  if (!st) {
    // hashed build output that does not exist (stale client after a deploy): a real 404, not the SPA page
    if (rel.startsWith("/assets/")) return send(res, 404, "not found", "text/plain");
    file = INDEX;
    st = await statOrNull(file);
    if (!st) return send(res, 404, "Build the client first: npm run build (or use npm run dev)", "text/plain");
  }
  const ext = path.extname(file).toLowerCase();
  const immutable = file !== INDEX && (rel.startsWith("/assets/") || rel.startsWith("/cesium/"));
  const headers = {
    "content-type": MIME[ext] || "application/octet-stream",
    "cache-control": file === INDEX ? "no-cache" : immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    "last-modified": st.mtime.toUTCString(),
  };
  const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  headers.etag = etag;
  const compressible = COMPRESSIBLE_EXT.has(ext) && st.size > 1024;
  if (compressible) headers.vary = "accept-encoding";
  const inm = req.headers["if-none-match"];
  if (inm ? inm.split(/\s*,\s*/).includes(etag) : req.headers["if-modified-since"] && Date.parse(req.headers["if-modified-since"]) >= Math.floor(st.mtimeMs / 1000) * 1000) {
    res.writeHead(304, headers);
    return res.end();
  }
  let src = file, size = st.size, gzipOnTheFly = false;
  if (compressible) {
    const v = await precompressed(file, st);
    if (v.br && acceptsEnc(req, "br")) { src = file + ".br"; size = v.br; headers["content-encoding"] = "br"; }
    else if (v.gz && acceptsEnc(req, "gzip")) { src = file + ".gz"; size = v.gz; headers["content-encoding"] = "gzip"; }
    else if (acceptsEnc(req, "gzip")) { gzipOnTheFly = true; headers["content-encoding"] = "gzip"; }
  }
  if (!gzipOnTheFly) headers["content-length"] = size;
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  const stream = fs.createReadStream(src);
  stream.on("error", e => res.destroy(e));
  if (gzipOnTheFly) stream.pipe(zlib.createGzip({ level: 6 })).pipe(res);
  else stream.pipe(res);
}

// ------------------------------------------------------------------ websocket
// Two protocols on /ws:
//  - JSON ({type:"snap"|"u"|"status"}): the default, for old cached bundles, test tools and
//    server/history.js testIngest. One delta per tick, serialized once, sent to every JSON client.
//  - compact binary (server/wire.js, src/feed/wire.js): clients that connect to /ws?v=2 (&z=1: the
//    snapshot may be gzipped). Per-client frames paced by what the client looks at (view message).
// permessage-deflate (level 3: ~same ratio as the default 6 on the JSON at about half the CPU) is
// offered, but Render's proxy strips it: on the deployed site only the binary format saves bytes.
const wss = new WebSocketServer({ server, path: "/ws", perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 3 } } });
const wire = new Wire(store);
wss.on("connection", (ws, req) => {
  ws.view = null;
  clients.add(ws);
  lastClientAt = Date.now();
  clientConnected();
  let q;
  try { q = new URL(req.url || "/", "http://x").searchParams; } catch { q = new URLSearchParams(); }
  if (q.get("v") === "2") {
    // snapshot (shared, gzipped once), then status; per-tick frames start once it is out
    wire.add(ws, { z: q.get("z") === "1" }, cl => wire.sendStatus(statusPayload(), Date.now(), cl));
  } else {
    // snapshot body is built from per-aircraft cached fragments and shared per store version
    ws.send(`{"type":"snap","now":${Date.now()},${store.snapshotJson()}}`);
    ws.send(statusJson());
  }
  let gone = false;
  const left = () => { if (gone) return; gone = true; clientDisconnected(); };
  ws.on("close", left);
  ws.on("error", left);
  ws.on("message", raw => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type !== "view") return;
      // a hidden tab (hid) only updates its pacing, it is no fetch focus (it used to send nothing)
      if (!msg.hid && Number.isFinite(msg.lat) && Number.isFinite(msg.lon)) {
        ws.view = { lat: msg.lat, lon: msg.lon, r: Math.min(2000, Math.max(5, Number(msg.r) || 200)), at: Date.now() };
      }
      ws.wire?.setView(msg);
    } catch { /* ignore */ }
  });
  const drop = () => { clients.delete(ws); wire.remove(ws); lastClientAt = Date.now(); };
  ws.on("close", drop);
  ws.on("error", drop);
});

// stale-aircraft sweep on its own slow timer (not part of every broadcast tick)
setInterval(() => store.prune(), 5000);

// JSON: one delta per tick, serialized once, the same string sent to every JSON client.
// binary: one shared sync of the store, then a (small) frame per client with what it is due.
let lastVersion = 0;
setInterval(() => {
  const now = Date.now();
  let json = 0;
  for (const c of clients) if (!c.wire) json++;
  if (!json) {
    // no JSON listener: don't build deltas (a new client starts from a fresh snapshot anyway)
    lastVersion = store.version; store.removed.length = 0;
  } else {
    const msg = store.deltaJson(lastVersion, now);
    lastVersion = store.version;
    if (msg) for (const c of clients) if (!c.wire && c.readyState === 1 && c.bufferedAmount < 8e6) c.send(msg);
  }
  wire.tick(now);
}, config.broadcastMs);
setInterval(() => {
  if (!clients.size) return;
  let msg = null;
  for (const c of clients) if (!c.wire && c.readyState === 1) c.send(msg ??= statusJson());
  // binary clients: trimmed status, only when a source changed state (or once a minute)
  if (wire.clients.size) wire.sendStatus(statusPayload());
}, 5000);

server.listen(config.port, config.host, () => {
  console.log(`radar3d server on http://localhost:${config.port}  (ws: /ws)`);
  fr24?.start();
  adsb.start();
  const on = [...adsb.sources.keys()];
  console.log(`[adsb] community sources: ${on.length ? on.join(", ") : "none"}`);
});
setInterval(() => {
  const c = store.counts(), f = fr24?.status, r = f?.requests || {};
  const per = Object.entries(c.bySrc).filter(([k]) => k !== "fr24").map(([k, n]) => `${k} ${n}`).join(", ");
  const modes = [...adsb.sources.values()].map(s => `${s.id}: ${s.status.mode}`).join(" | ") || "off";
  console.log(`[store] ${c.total} aircraft (fr24 ${c.fr24}, adsb ${c.adsb} [${per}], ground ${c.ground}, stale ${c.stale})  fr24 tiles=${f?.tiles ?? 0} cov=${f?.coverage ?? 0} gap=${r.gapMs ?? 0}ms ok/429=${r.okPerMin ?? 0}/${r.limitedPerMin ?? 0}/min  adsb: ${modes}  clients=${clients.size}`);
}, 30000);
