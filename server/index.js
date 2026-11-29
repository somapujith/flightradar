// radar3d backend: aggregates FlightRadar24 + adsb.lol into one live picture,
// streams it to browsers over WebSocket and proxies details / airports / weather.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { config } from "./config.js";
import { AircraftStore } from "./store.js";
import { FR24Provider } from "./providers/fr24.js";
import { AdsbLolProvider } from "./providers/adsblol.js";
import { getLayout } from "./osm.js";

const store = new AircraftStore();
const clients = new Set();

// focus regions = where connected users are looking (most recent first)
const focus = () => [...clients].filter(c => c.view && Date.now() - c.view.at < 60000)
  .sort((a, b) => b.view.at - a.view.at).map(c => c.view);

const fr24 = config.fr24.enabled ? new FR24Provider(store, focus) : null;
const fr24Down = () => !fr24 || Date.now() - fr24.status.lastOk > 90000;
const adsb = config.adsb.enabled ? new AdsbLolProvider(store, focus, fr24Down) : null;

// ------------------------------------------------------------------ http
const DIST = path.resolve(process.env.DIST_DIR || "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".glb": "model/gltf-binary", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".xml": "text/xml", ".ktx2": "image/ktx2" };
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return v;
}
const send = (res, code, body, type = "application/json") => {
  res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*", "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

function statusPayload() {
  return {
    type: "status", now: Date.now(), counts: store.counts(), clients: clients.size,
    sources: { fr24: fr24?.status || { name: "FlightRadar24", ok: false, lastErr: "disabled" }, adsb: adsb?.status || { name: "adsb.lol", ok: false, lastErr: "disabled" } },
  };
}

const routes = [
  [/^\/api\/health$/, async () => statusPayload()],
  [/^\/api\/flights$/, async () => ({ now: Date.now(), ...store.snapshot() })],
  [/^\/api\/flight\/([\w-]+)$/, async ([, id]) => {
    const a = store.get(id);
    let details = null;
    if (fr24 && (a?.fr24Id || /^[0-9a-f]{8}$/.test(id))) {
      details = await cached(`fd:${a?.fr24Id || id}`, 30000, () => fr24.details(a?.fr24Id || id)).catch(e => ({ error: e.message }));
    }
    if ((!details || details.error || !details.origin) && adsb && a?.cs) {
      const r = await adsb.route(a.cs, a.lat, a.lon).catch(() => null);
      if (r) details = { ...(details && !details.error ? details : {}), routeOnly: true, origin: { iata: r.from }, destination: { iata: r.to } };
    }
    return { id, live: a ? AircraftStore.meta(a) : null, details };
  }],
  [/^\/api\/airport\/(\w{3,4})\/board$/, async ([, code]) => {
    if (!fr24) return { arrivals: [], departures: [] };
    return cached(`board:${code}`, 90000, () => fr24.airportBoard(code));
  }],
  [/^\/api\/airport\/(\w{3,4})\/layout$/, async ([, code], url) => {
    const bbox = (url.searchParams.get("bbox") || "").split(",").map(Number);
    if (bbox.length !== 4 || bbox.some(v => !Number.isFinite(v))) throw Object.assign(new Error("bbox=s,w,n,e required"), { code: 400 });
    return getLayout(code, bbox);
  }],
  [/^\/api\/metar\/(\w{4})$/, async ([, icao]) => cached(`metar:${icao}`, 300000, async () => {
    const r = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`, { headers: { "user-agent": config.userAgent }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json().catch(() => []);
    const m = j[0];
    return m ? { icao: m.icaoId, raw: m.rawOb, wdir: m.wdir, wspd: m.wspd, wgst: m.wgst, visib: m.visib, temp: m.temp, dewp: m.dewp, altim: m.altim, cat: m.fltCat, clouds: m.clouds, time: m.reportTime } : null;
  })],
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    for (const [re, fn] of routes) {
      const m = url.pathname.match(re);
      if (!m) continue;
      try { return send(res, 200, await fn(m, url)); }
      catch (e) { return send(res, e.code || 502, { error: e.message }); }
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
        ws.view = { lat: msg.lat, lon: msg.lon, r: Math.min(2000, Math.max(5, msg.r || 200)), at: Date.now() };
      }
    } catch { /* ignore */ }
  });
  ws.on("close", () => clients.delete(ws));
  ws.on("error", () => clients.delete(ws));
});

let lastVersion = 0;
setInterval(() => {
  store.prune();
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
  const c = store.counts();
  console.log(`[store] ${c.total} aircraft (fr24 ${c.fr24}, adsb ${c.adsb}, ground ${c.ground})  fr24 tiles=${fr24?.status.tiles ?? 0} sweep=${fr24?.status.sweepMs ?? 0}ms  clients=${clients.size}`);
}, 30000);
