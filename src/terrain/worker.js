// Terrain worker: streams AWS Terrain Tiles (Terrarium PNG, Web Mercator z0-15), decodes them,
// resamples them onto Cesium geographic tiles through the airport height field and meshes them
// (see mesh.js). One worker: fetch queue ordered by the globe's own load priority, decoded tiles
// in an LRU, a geographic tile usually needs one or two mercator tiles.
//
// in : {t:"init", airports, cache} | {t:"cfg", cache} | {t:"src", proxy} | {t:"tile", id, x, y, L, z, tol, rank}
//      {t:"rank", ids, ranks} | {t:"cancel", ids} | {t:"sample", id, pts, z}
// out: {t:"tile", id, ...mesh} | {t:"err", id, msg} | {t:"sample", id, h}
import { AirportField } from "./heightfield.js";
import { buildMesh, tileRect, NF } from "./mesh.js";

// Tile sources. Preferred: the terrain tile cache {t:"src", proxy} (provider.js), i.e. same-origin
// /terrain/{z}/{x}/{y}.png: Cloudflare Worker edge cache in production, server/terrainProxy.js on
// the Node server; browser-cached for 30 days. Fallback: the public AWS bucket directly (HOSTS).
// A proxy failure (network error, timeout, an answer that is not a PNG - e.g. an SPA index.html
// from a host without the route - or an HTTP error) refetches that tile direct at once; 3 in a row
// bypass the proxy for 1 min (doubling up to 10 min), after which it is tried again. A 404 carrying
// the proxy's x-terrain-cache header is the bucket's own answer, not a proxy failure.
let PROXY = null;
// concurrent proxy fetches: an https proxy is HTTP/2 or 3 (multiplexed) -> all of MAX_FETCH; plain
// http (localhost) is HTTP/1.1 with 6 connections per origin shared with the app's own requests ->
// 4. With those 4 busy, further tiles overflow to the S3 hosts while the proxy is slow (its own
// cache is cold: no faster than S3) and wait for a proxy slot while it answers fast (cache hits).
let proxyCap = 0, proxyActive = 0, proxyStreak = 0, proxyDowns = 0, proxyDownUntil = 0;
let proxyMs = 0; // moving average of a proxied tile's fetch time (ms), 0 = not measured yet
const PROXY_FAST_MS = 400;
const PROXY_TIMEOUT_MS = 10000;
const proxyUp = () => !!PROXY && performance.now() >= proxyDownUntil;
// public AWS Open Data bucket, three endpoint spellings = three HTTP/1.1 connection pools
const HOSTS = [
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium",
  "https://elevation-tiles-prod.s3.amazonaws.com/terrarium",
  "https://elevation-tiles-prod.s3.us-east-1.amazonaws.com/terrarium",
];
const MAX_FETCH = 18; // 6 per host
const MAX_LAT = 85.05112878;
const D2R = Math.PI / 180;

let field = null;
let cacheCap = 220;
const tiles = new Map(); // "z/x/y" -> Float32Array(65536) MSL heights (LRU by insertion order)
const pending = new Map(); // "z/x/y" -> fetch entry
const queue = []; // fetch entries not started
let active = 0;
const jobs = new Map(); // id -> job
const stats = { fetched: 0, bytes: 0, failed: 0, built: 0, buildMs: 0, decodeMs: 0, despiked: 0, viaProxy: 0, viaDirect: 0, proxyFails: 0 };

let canvas = null, ctx2d = null;
function decoder() {
  if (!ctx2d) {
    canvas = new OffscreenCanvas(256, 256);
    ctx2d = canvas.getContext("2d", { willReadFrequently: true });
  }
  return ctx2d;
}

async function decode(blob, z, ty) {
  const t0 = performance.now();
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const c = decoder();
  c.clearRect(0, 0, 256, 256);
  c.drawImage(bmp, 0, 0);
  bmp.close?.();
  const d = c.getImageData(0, 0, 256, 256).data;
  const h = new Float32Array(65536);
  for (let i = 0, p = 0; i < 65536; i++, p += 4) h[i] = d[p] * 256 + d[p + 1] + d[p + 2] / 256 - 32768;
  stats.despiked += despike(h, z, ty);
  stats.decodeMs += performance.now() - t0;
  return h;
}

// Terrarium's overview zooms carry resampling "ringing" along some coastlines: isolated or
// clustered pixels thousands of metres above / below their surroundings (e.g. +4109 m next to
// -3606 m off Rio's Vidigal). A pixel is a spike when it lies beyond ALL of its neighbours by more
// than a physically implausible slope (2.5 x the pixel size, >= 60 m): first the 8 neighbours,
// then (for clusters) the 5x5 outer ring at twice the distance. Spikes become the neighbourhood
// median. Calibrated on Everest, Eiger, Yosemite, Norwegian fjords, Lukla, Gibraltar, Hong Kong:
// no real relief is touched.
const NB = new Float32Array(16);
function despike(h, z, ty) {
  const rows = 2 ** z * 256;
  let fixed = 0;
  const D1 = new Float32Array(256);
  for (let y = 0; y < 256; y++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty * 256 + y + 0.5)) / rows)));
    D1[y] = Math.max(60, 2.5 * (40075016.7 / rows) * Math.cos(lat));
  }
  for (let pass = 0; pass < 8; pass++) {
    let changed = 0;
    for (let y = 0; y < 256; y++) {
      const D = D1[y], y0 = y > 0 ? y - 1 : 0, y1 = y < 255 ? y + 1 : 255;
      for (let x = 0; x < 256; x++) {
        const i = (y << 8) | x, v = h[i];
        const x0 = x > 0 ? x - 1 : 0, x1 = x < 255 ? x + 1 : 255;
        // 8 neighbours (edge pixels reuse themselves on the missing side: harmless for min/max
        // only when v itself is excluded, so the clamped indices skip i)
        let lo = Infinity, hi = -Infinity, m = 0;
        for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) {
          const j = (yy << 8) | xx;
          if (j === i) continue;
          const w = h[j];
          NB[m++] = w;
          if (w < lo) lo = w;
          if (w > hi) hi = w;
        }
        if (v < hi && v > lo) continue; // not a (possibly shared) local extremum: never a spike
        if (v > hi + D || v < lo - D) {
          // stage 1: isolated spike
          h[i] = NB.subarray(0, m).sort()[m >> 1];
          changed++;
          continue;
        }
        // stage 2: extremum of a cluster: test against the 5x5 outer ring at twice the distance
        // (at tile edges: the part of the ring inside the tile)
        m = 0; lo = Infinity; hi = -Infinity;
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy > 255) continue;
          for (let dx = -2; dx <= 2; dx++) {
            if (dx > -2 && dx < 2 && dy > -2 && dy < 2) continue;
            const xx = x + dx;
            if (xx < 0 || xx > 255) continue;
            const w = h[(yy << 8) | xx];
            NB[m++] = w;
            if (w < lo) lo = w;
            if (w > hi) hi = w;
          }
        }
        if (m >= 5 && (v > hi + 2 * D || v < lo - 2 * D)) {
          h[i] = NB.subarray(0, m).sort()[m >> 1];
          changed++;
        }
      }
    }
    fixed += changed;
    if (!changed) break;
  }
  return fixed;
}

function touch(key, h) {
  tiles.delete(key);
  tiles.set(key, h);
  while (tiles.size > cacheCap) tiles.delete(tiles.keys().next().value);
}

/** Promise of a decoded mercator tile; rank orders the fetch queue (lower = sooner). */
function getTile(z, x, y, rank, jobId) {
  const key = `${z}/${x}/${y}`;
  const hit = tiles.get(key);
  if (hit) { touch(key, hit); return Promise.resolve(hit); }
  let e = pending.get(key);
  if (!e) {
    e = { key, z, x, y, rank, jobs: new Set(), started: false, tries: 0 };
    e.promise = new Promise((res, rej) => { e.resolve = res; e.reject = rej; });
    pending.set(key, e);
    queue.push(e);
  } else if (rank < e.rank) e.rank = rank;
  e.jobs.add(jobId);
  pump();
  return e.promise;
}

function pump() {
  while (active < MAX_FETCH && queue.length) {
    if (proxyUp() && proxyActive >= proxyCap && proxyMs && proxyMs < PROXY_FAST_MS) break; // see proxyCap
    let bi = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].rank < queue[bi].rank) bi = i;
    const e = queue[bi];
    queue[bi] = queue[queue.length - 1];
    queue.pop();
    start(e);
  }
}

/** PNG blob of a Terrarium tile: through the terrain proxy when it is usable and has a free slot,
 *  else (or when the proxy fails) straight from S3 */
async function fetchTile(e) {
  const path = `/${e.z}/${e.x}/${e.y}.png`;
  if (proxyUp() && proxyActive < proxyCap) {
    proxyActive++;
    let missingTile = false;
    const t0 = performance.now();
    try {
      const r = await fetch(PROXY + path, { credentials: "omit", signal: AbortSignal.timeout(PROXY_TIMEOUT_MS) });
      if (r.ok && (r.headers.get("content-type") || "").startsWith("image/png")) {
        const blob = await r.blob();
        const dt = performance.now() - t0;
        proxyMs = proxyMs ? proxyMs * 0.7 + dt * 0.3 : dt;
        proxyStreak = proxyDowns = 0;
        stats.viaProxy++;
        return blob;
      }
      missingTile = r.status === 404 && r.headers.has("x-terrain-cache");
      r.body?.cancel().catch(() => {});
    } catch { /* network error / timeout: fall back below */ }
    finally { proxyActive--; pump(); }
    if (missingTile) { proxyStreak = 0; throw new Error("HTTP 404"); }
    stats.proxyFails++;
    if (++proxyStreak >= 3) { proxyStreak = 0; proxyDownUntil = performance.now() + 60000 * Math.min(10, 2 ** proxyDowns++); }
  }
  const r = await fetch(`${HOSTS[(e.x + e.y) % HOSTS.length]}${path}`, { mode: "cors", credentials: "omit" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const blob = await r.blob();
  stats.viaDirect++;
  return blob;
}

async function start(e) {
  e.started = true;
  active++;
  try {
    const blob = await fetchTile(e);
    stats.bytes += blob.size;
    const h = await decode(blob, e.z, e.y);
    stats.fetched++;
    touch(e.key, h);
    pending.delete(e.key);
    e.resolve(h);
  } catch (err) {
    if (++e.tries < 3) {
      // transient network trouble: back off and requeue
      setTimeout(() => { e.started = false; queue.push(e); pump(); }, 800 * e.tries * e.tries);
    } else {
      stats.failed++;
      pending.delete(e.key);
      e.reject(err);
    }
  } finally {
    active--;
    pump();
  }
}

/** drops queued (not started) fetches that no live job needs any more */
function dropJob(id) {
  for (let i = queue.length - 1; i >= 0; i--) {
    const e = queue[i];
    if (!e.jobs.delete(id) || e.jobs.size) continue;
    queue[i] = queue[queue.length - 1];
    queue.pop();
    pending.delete(e.key);
    e.reject(new Error("cancelled"));
  }
}

// --------------------------------------------------------------- sampling
const mercY = lat => {
  const p = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * D2R;
  return (1 - Math.log(Math.tan(p) + 1 / Math.cos(p)) / Math.PI) / 2;
};

/** fetches the mercator tiles covering the given sample coordinates; returns a bilinear sampler */
async function mosaic(z, lats, lons, rank, jobId) {
  const n = 2 ** z, P = n * 256;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  const sx = new Float64Array(lons.length), sy = new Float64Array(lats.length);
  for (let i = 0; i < lons.length; i++) {
    const v = ((lons[i] + 180) / 360) * P - 0.5;
    sx[i] = v;
    if (v < x0) x0 = v; if (v > x1) x1 = v;
  }
  for (let j = 0; j < lats.length; j++) {
    const v = Math.max(0, Math.min(P - 1, mercY(lats[j]) * P - 0.5));
    sy[j] = v;
    if (v < y0) y0 = v; if (v > y1) y1 = v;
  }
  const tx0 = Math.floor(Math.floor(x0) / 256), tx1 = Math.floor((Math.floor(x1) + 1) / 256);
  const ty0 = Math.max(0, Math.floor(Math.floor(y0) / 256)), ty1 = Math.min(n - 1, Math.floor((Math.floor(y1) + 1) / 256));
  const ntx = tx1 - tx0 + 1, nty = ty1 - ty0 + 1;
  const parts = new Array(ntx * nty);
  const loads = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    const wx = ((tx % n) + n) % n, slot = (ty - ty0) * ntx + (tx - tx0);
    loads.push(getTile(z, wx, ty, rank, jobId).then(h => { parts[slot] = h; }));
  }
  await Promise.all(loads);
  const bx = tx0 * 256, by = ty0 * 256, W = ntx * 256, H = nty * 256;
  const px = (gx, gy) => {
    let rx = gx - bx, ry = gy - by;
    rx = rx < 0 ? 0 : rx >= W ? W - 1 : rx;
    ry = ry < 0 ? 0 : ry >= H ? H - 1 : ry;
    return parts[(ry >> 8) * ntx + (rx >> 8)][((ry & 255) << 8) | (rx & 255)];
  };
  return (i, j) => {
    const fx = sx[i], fy = sy[j];
    const ix = Math.floor(fx), iy = Math.floor(fy), u = fx - ix, v = fy - iy;
    const a = px(ix, iy), b = px(ix + 1, iy), c = px(ix, iy + 1), d = px(ix + 1, iy + 1);
    return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
  };
}

async function sampleGrid(x, y, L, z, rank, jobId) {
  const rect = tileRect(x, y, L);
  const W = NF + 2, step = rect.d / (NF - 1);
  const lons = new Float64Array(W), lats = new Float64Array(W);
  for (let i = 0; i < W; i++) { lons[i] = rect.west + (i - 1) * step; lats[i] = rect.south + (i - 1) * step; }
  let at;
  for (let zz = z; ; zz--) {
    try { at = await mosaic(zz, lats, lons, rank, jobId); break; }
    catch (e) {
      if (e?.message === "cancelled") throw e;
      if (zz <= Math.max(0, z - 3)) throw e; // give up: the tile stays a coarser ancestor
    }
  }
  const hb = new Float32Array(W * W);
  for (let j = 0; j < W; j++) {
    const lat = lats[j];
    for (let i = 0; i < W; i++) {
      const lon = lons[i];
      field.evalAt(lat, lon > 180 ? lon - 360 : lon < -180 ? lon + 360 : lon);
      hb[j * W + i] = field.sceneFromMsl(at(i, j));
    }
  }
  return { hb, rect };
}

// every job is answered exactly once (tile or err): a cancelled job whose data is already cached
// is still built (cheap) so the main thread can park it for the next request of that tile
async function buildTile(m) {
  jobs.set(m.id, m);
  try {
    const { hb, rect } = await sampleGrid(m.x, m.y, m.L, m.z, m.rank, m.id);
    const t0 = performance.now();
    const r = buildMesh(hb, rect, m.tol);
    stats.buildMs += performance.now() - t0;
    stats.built++;
    postMessage({ t: "tile", id: m.id, ...r }, [r.heights.buffer, r.verts.buffer, r.idx.buffer, r.nrm.buffer]);
  } catch (e) {
    postMessage({ t: "err", id: m.id, msg: String(e?.message || e) });
  } finally {
    jobs.delete(m.id);
  }
}

/** exact (bilinear source, full height model) scene heights for scattered points at zoom z */
async function samplePoints(m) {
  const pts = m.pts, n = pts.length / 2, out = new Float64Array(n);
  // group by mercator tile so each group needs a single tile
  const P = 2 ** m.z * 256;
  const groups = new Map();
  for (let k = 0; k < n; k++) {
    const lat = pts[2 * k], lon = pts[2 * k + 1];
    const gx = Math.floor((((lon + 180) / 360) * P) / 256), gy = Math.floor((mercY(lat) * P) / 256);
    const key = gx * 65536 + gy;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(k);
  }
  await Promise.all([...groups.values()].map(async ks => {
    const lats = Float64Array.from(ks, k => pts[2 * k]), lons = Float64Array.from(ks, k => pts[2 * k + 1]);
    let at = null;
    for (let zz = m.z; zz >= Math.max(0, m.z - 3) && !at; zz--) {
      try { at = await mosaic(zz, lats, lons, -1, -1); } catch { /* try coarser */ }
    }
    ks.forEach((k, q) => {
      field.evalAt(lats[q], lons[q]);
      out[k] = at ? field.sceneFromMsl(at(q, q)) : NaN;
    });
  }));
  postMessage({ t: "sample", id: m.id, h: out }, [out.buffer]);
}

self.onmessage = ev => {
  const m = ev.data;
  switch (m.t) {
    case "init":
      field = new AirportField(m.airports);
      if (m.cache) cacheCap = m.cache;
      break;
    case "cfg":
      if (m.cache) { cacheCap = m.cache; while (tiles.size > cacheCap) tiles.delete(tiles.keys().next().value); }
      break;
    case "src":
      PROXY = typeof m.proxy === "string" && /^https?:\/\//.test(m.proxy) ? m.proxy.replace(/\/+$/, "") : null;
      proxyCap = !PROXY ? 0 : PROXY.startsWith("https:") ? MAX_FETCH : 4;
      proxyStreak = proxyDowns = proxyDownUntil = proxyMs = 0;
      break;
    case "tile":
      buildTile(m);
      break;
    case "rank":
      for (let i = 0; i < m.ids.length; i++) {
        const r = m.ranks[i];
        for (const e of queue) if (e.jobs.has(m.ids[i]) && r < e.rank) e.rank = r;
      }
      break;
    case "cancel":
      for (const id of m.ids) dropJob(id);
      break;
    case "sample":
      samplePoints(m);
      break;
    case "stats": {
      // tile source: proxy state, plus this worker's resource timeline (proxy / direct entries and
      // the proxy's HTTP version; the browser keeps the first 250 entries)
      let rtProxy = 0, rtDirect = 0, msProxy = 0, msDirect = 0, proto = "";
      for (const r of performance.getEntriesByType?.("resource") || []) {
        if (PROXY && r.name.startsWith(PROXY)) { rtProxy++; msProxy += r.duration; proto ||= r.nextHopProtocol; }
        else if (r.name.includes("elevation-tiles-prod")) { rtDirect++; msDirect += r.duration; }
      }
      const avg = (ms, n) => (n ? Math.round(ms / n) : 0);
      const src = { proxy: PROXY, state: !PROXY ? "off" : proxyUp() ? "on" : "bypassed", cap: proxyCap, active: proxyActive, ms: Math.round(proxyMs), rtProxy, rtDirect, rtProxyMs: avg(msProxy, rtProxy), rtDirectMs: avg(msDirect, rtDirect), proto };
      postMessage({ t: "stats", id: m.id, stats: { ...stats, src, cached: tiles.size, cacheCap, queued: queue.length, active, jobs: jobs.size, cacheMB: +(tiles.size * 0.25).toFixed(1) } });
      break;
    }
  }
};
