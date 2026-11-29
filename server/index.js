// radar3d backend: aggregates FlightRadar24 + adsb.lol into one live picture,
// streams it to browsers over WebSocket and proxies details / airports / weather.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import { config } from "./config.js";
import { AircraftStore } from "./store.js";
import { FR24Provider } from "./providers/fr24.js";
import { AdsbLolProvider } from "./providers/adsblol.js";
import { getLayout } from "./osm.js";
import { airlineLogo } from "./logos.js";

const store = new AircraftStore();
const clients = new Set();

// focus regions = where connected users are looking (most recent first)
const focus = () => [...clients].filter(c => c.view && Date.now() - c.view.at < 60000)
  .sort((a, b) => b.view.at - a.view.at).map(c => c.view);

const fr24 = config.fr24.enabled ? new FR24Provider(store, focus) : null;
// adsb.lol sweeps wherever FR24 data is stale (everywhere, when FR24 is off or down)
const fr24CoverAge = (lat, lon) => (fr24 ? fr24.coverAge(lat, lon) : Infinity);
const adsb = config.adsb.enabled ? new AdsbLolProvider(store, focus, fr24CoverAge) : null;

// ------------------------------------------------------------------ helpers
const DIST = path.resolve(process.env.DIST_DIR || "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".glb": "model/gltf-binary", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".xml": "text/xml", ".ktx2": "image/ktx2" };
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
    sources: {
      fr24: fr24?.status || { name: "FlightRadar24", ok: false, lastErr: "disabled" },
      adsb: adsb?.status || { name: "adsb.lol", ok: false, lastErr: "disabled" },
      weather: owm.status,
    },
  };
}

const routes = [
  [/^\/api\/health$/, async () => statusPayload()],
  [/^\/api\/flights$/, async () => ({ now: Date.now(), ...store.snapshot() })],
  [/^\/api\/flight\/([\w-]{1,24})$/, async ([, id]) => {
    const a = store.get(id);
    const fr24Id = a?.fr24Id || (/^[0-9a-f]{8}$/.test(id) ? id : id.startsWith("fr") ? id.slice(2) : "");
    if (!a && !fr24Id) throw httpError(404, "unknown aircraft");
    let details = null;
    if (fr24 && fr24Id) {
      details = await cached(`fd:${fr24Id}`, 30000, () => withTimeout(fr24.details(fr24Id), 15000, "FlightRadar24 details"), 15000)
        .catch(e => ({ error: e.message }));
    }
    if ((!details || details.error || !details.origin) && adsb && a?.cs) {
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
    return getLayout(code, bbox);
  }],
  [/^\/api\/airport\/(\w{3,4})\/area$/, async ([, code], url) => {
    const bbox = (url.searchParams.get("bbox") || "").split(",").map(Number);
    if (bbox.length !== 4 || bbox.some(v => !Number.isFinite(v))) throw httpError(400, "bbox=s,w,n,e required");
    let getArea;
    try { ({ getArea } = await import("./area.js")); } catch { throw httpError(404, "area not available"); }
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
  if (url.pathname.startsWith("/api/")) {
    for (const [re, fn] of routes) {
      const m = url.pathname.match(re);
      if (!m) continue;
      try {
        const v = await fn(m, url);
        if (v?.png) return send(res, 200, v.png, "image/png", { "cache-control": "public, max-age=600" });
        // gzip large JSON (airport layout / diorama area payloads are several MB)
        const json = JSON.stringify(v);
        if (json.length > 32768 && (req.headers["accept-encoding"] || "").includes("gzip")) {
          const gz = await new Promise((ok, fail) => zlib.gzip(json, { level: 6 }, (e, b) => (e ? fail(e) : ok(b))));
          return send(res, 200, gz, "application/json", { "content-encoding": "gzip", vary: "accept-encoding" });
        }
        return send(res, 200, json);
      } catch (e) {
        const code = Number.isInteger(e.code) && e.code >= 400 && e.code < 600 ? e.code : 502;
        return send(res, code, { error: e.message });
      }
    }
    return send(res, 404, { error: "not found" });
  }
  // static (production build)
  let file = path.join(DIST, decodeURIComponent(url.pathname));
  if (!file.startsWith(DIST)) return send(res, 403, "forbidden", "text/plain");
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, "index.html");
  if (!fs.existsSync(file)) return send(res, 404, "Build the client first: npm run build (or use npm run dev)", "text/plain");
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=86400" });
  fs.createReadStream(file).pipe(res);
});

// ------------------------------------------------------------------ websocket
const wss = new WebSocketServer({ server, path: "/ws", perMessageDeflate: { threshold: 1024 } });
wss.on("connection", ws => {
  ws.view = null;
  clients.add(ws);
  ws.send(JSON.stringify({ type: "snap", now: Date.now(), ...store.snapshot() }));
  ws.send(JSON.stringify(statusPayload()));
  ws.on("message", raw => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === "view" && Number.isFinite(msg.lat) && Number.isFinite(msg.lon)) {
        ws.view = { lat: msg.lat, lon: msg.lon, r: Math.min(2000, Math.max(5, Number(msg.r) || 200)), at: Date.now() };
      }
    } catch { /* ignore */ }
  });
  ws.on("close", () => clients.delete(ws));
  ws.on("error", () => clients.delete(ws));
});

let lastVersion = 0, lastPrune = 0;
setInterval(() => {
  if (Date.now() - lastPrune > 3000) { lastPrune = Date.now(); store.prune(); }
  const d = store.delta(lastVersion);
  lastVersion = store.version;
  if (!d.p.length && !d.m.length && !d.r.length) return;
  const msg = JSON.stringify({ type: "u", now: Date.now(), ...d });
  for (const c of clients) if (c.readyState === 1 && c.bufferedAmount < 8e6) c.send(msg);
}, config.broadcastMs);
setInterval(() => {
  const msg = JSON.stringify(statusPayload());
  for (const c of clients) if (c.readyState === 1) c.send(msg);
}, 5000);

server.listen(config.port, config.host, () => {
  console.log(`radar3d server on http://localhost:${config.port}  (ws: /ws)`);
  fr24?.start();
  adsb?.start();
});
setInterval(() => {
  const c = store.counts(), f = fr24?.status, r = f?.requests || {};
  console.log(`[store] ${c.total} aircraft (fr24 ${c.fr24}, adsb ${c.adsb}, ground ${c.ground}, stale ${c.stale})  fr24 tiles=${f?.tiles ?? 0} cov=${f?.coverage ?? 0} gap=${r.gapMs ?? 0}ms ok/429=${r.okPerMin ?? 0}/${r.limitedPerMin ?? 0}/min  adsb: ${adsb?.status.mode ?? "off"}  clients=${clients.size}`);
}, 30000);
