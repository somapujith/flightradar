// Cesium TerrainProvider for AWS Terrain Tiles (Terrarium), meshed in a worker (worker.js).
//
// - Geographic tiling scheme (like Cesium World Terrain); levels <= FLAT_LEVEL are synthesised flat
//   on the main thread (relief is sub-pixel from that far), so startup needs no network round trip.
// - Quantized-mesh tiles with oct-encoded normals (relief shading, see shading.js). hasVertexNormals
//   stays false on purpose: Cesium would otherwise swap the globe's day/night shading (which the
//   night look relies on) for plain vertex lighting.
// - Scheduling: Cesium issues requests in its own priority order without cancelling them; we follow
//   the globe's load queues every few frames to re-rank queued fetches and to drop requests for tiles
//   it no longer wants (resolved as "throttled" -> Cesium simply asks again if it needs them; a tile
//   finished after its request was dropped is parked and handed out instantly next time).
// - Every built tile's height grid is kept (LRU) for synchronous CPU height queries.
import * as Cesium from "cesium";
import { API_BASE } from "../core/apiBase.js";
import { buildMesh, tileRect, levelError, interpolateGrid, NF, LEVEL0_ERR } from "./mesh.js";

/** base URL of the terrain tile cache (/terrain/{z}/{x}/{y}.png: Cloudflare Worker edge cache or
 *  server/terrainProxy.js), on the API origin when the deploy is split (VITE_API_URL); null = fetch
 *  the S3 bucket directly. The worker falls back to S3 on its own whenever the proxy fails.
 *  localStorage.terrainProxy = "off" forces direct S3 (A/B measurements); a URL ending in /terrain
 *  uses that tile cache instead (e.g. the deployed Worker from a local build). */
function terrainProxyBase() {
  try {
    const o = localStorage.getItem("terrainProxy");
    if (o === "off") return null;
    if (/^https?:\/\/[^\s]+\/terrain\/?$/.test(o || "")) return o.replace(/\/+$/, "");
  } catch { /* no storage */ }
  return `${API_BASE || location.origin}/terrain`;
}

export const FLAT_LEVEL = 4;
const MAX_JOBS = 72; // Cesium requests in flight (built or queued in the worker)
const STALE_MS = 2500; // a request whose tile left the globe's load queues this long ago is dropped
const R2D = 180 / Math.PI;

const tileKey = (L, x, y) => (L * 131072 + x) * 65536 + y;
const tileXY = (L, lat, lon) => {
  const d = 180 / 2 ** L;
  return [Math.max(0, Math.min(2 ** (L + 1) - 1, Math.floor((lon + 180) / d))), Math.max(0, Math.min(2 ** L - 1, Math.floor((90 - lat) / d)))];
};

export class AeroTerrainProvider {
  constructor({ worker, credit }) {
    this._tilingScheme = new Cesium.GeographicTilingScheme({ numberOfLevelZeroTilesX: 2, numberOfLevelZeroTilesY: 1, ellipsoid: Cesium.Ellipsoid.WGS84 });
    this._errorEvent = new Cesium.Event();
    // a listener keeps Cesium from logging every failed tile (it upsamples the parent instead)
    this._errorEvent.addEventListener(e => { if (e) e.retry = false; });
    this._credit = credit;
    this.worker = worker;
    this.maxLevel = 14; // deepest level with own data (beyond: Cesium upsamples)
    this.zCap = 13; // deepest Terrarium zoom used
    this.jobs = new Map(); // id -> job (Cesium requests and prefetches in flight)
    this.dropped = new Map(); // id -> job whose request was given up (result parked if it arrives)
    this.cesiumJobs = 0;
    this.nextId = 1;
    this.done = new Map(); // finished but unclaimed tiles: key -> mesh message
    this.grids = new Map(); // key -> {N, h, west, south, d, L}
    this.gridCap = 1200;
    this.topLevel = 0; // deepest level present in grids
    this.edgeCache = new Map();
    this.flatCache = new Map();
    this.waiters = new Map(); // key -> [resolve] (sampleHeights waiting for a tile)
    this.listeners = new Set(); // fn(L, x, y) when a tile grid is stored
    this.stats = { requested: 0, built: 0, dropped: 0, throttled: 0, failed: 0, flat: 0, reused: 0, n17: 0, n33: 0, n65: 0 };
    worker.addEventListener("message", e => this.onMessage(e.data));
    worker.postMessage({ t: "src", proxy: terrainProxyBase() });
  }

  // ------------------------------------------------------------------ TerrainProvider interface
  get errorEvent() { return this._errorEvent; }
  get credit() { return this._credit; }
  get tilingScheme() { return this._tilingScheme; }
  get hasWaterMask() { return false; }
  get hasVertexNormals() { return false; }
  get availability() { return undefined; }
  getLevelMaximumGeometricError(level) { return LEVEL0_ERR / 2 ** level; }
  getTileDataAvailable(x, y, level) { return level <= this.maxLevel; }
  loadTileDataAvailability() { return undefined; }

  requestTileGeometry(x, y, level, request) {
    this.stats.requested++;
    if (level <= FLAT_LEVEL) return Promise.resolve(this.flatTile(x, y, level));
    const key = tileKey(level, x, y);
    const ready = this.done.get(key);
    if (ready) { this.done.delete(key); this.stats.reused++; return Promise.resolve(this.toTerrainData(ready, x, y, level)); }
    if (request && this.cesiumJobs >= MAX_JOBS) { this.stats.throttled++; return undefined; }
    const job = this.startJob(x, y, level, key, 1e6 + this.nextId, true);
    return job.promise;
  }

  startJob(x, y, L, key, rank, cesium) {
    const id = this.nextId++;
    const job = { id, x, y, L, key, seen: performance.now(), rank, cesium };
    job.promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
    this.jobs.set(id, job);
    if (cesium) this.cesiumJobs++;
    const z = Math.max(0, Math.min(L - 1, this.zCap));
    // decimation tolerance: half the level's geometric error (never below 0.5 m)
    const tol = Math.max(0.5, levelError(L) * 0.5);
    this.worker.postMessage({ t: "tile", id, x, y, L, z, tol, rank });
    return job;
  }

  finish(job) {
    if (this.jobs.delete(job.id) && job.cesium) this.cesiumJobs--;
    this.dropped.delete(job.id);
  }

  onMessage(m) {
    if (m.t !== "tile" && m.t !== "err") return;
    const job = this.jobs.get(m.id) || this.dropped.get(m.id);
    if (!job) return;
    const live = this.jobs.has(m.id);
    this.finish(job);
    if (m.t === "err") {
      if (m.msg !== "cancelled") this.stats.failed++;
      // a real failure (after the worker's retries and coarser-zoom fallbacks) rejects: Cesium marks
      // the tile FAILED and upsamples its parent instead of asking again every frame
      if (live && job.cesium && m.msg !== "cancelled") job.reject(new Error(m.msg));
      else job.resolve(undefined);
      const w = this.waiters.get(job.key);
      if (w) { this.waiters.delete(job.key); for (const fn of w) fn(); }
      return;
    }
    this.stats.built++;
    this.stats[`n${m.N}`]++;
    this.storeGrid(job.L, job.x, job.y, m);
    if (live && job.cesium) job.resolve(this.toTerrainData(m, job.x, job.y, job.L));
    else { this.keepDone(job.key, m); job.resolve(undefined); }
  }

  keepDone(key, m) {
    this.done.delete(key);
    this.done.set(key, m);
    if (this.done.size > 96) this.done.delete(this.done.keys().next().value);
  }

  edges(N) {
    let e = this.edgeCache.get(N);
    if (!e) {
      const w = new Uint16Array(N), s = new Uint16Array(N), ea = new Uint16Array(N), n = new Uint16Array(N);
      for (let k = 0; k < N; k++) { w[k] = k * N; s[k] = k; ea[k] = k * N + N - 1; n[k] = (N - 1) * N + k; }
      this.edgeCache.set(N, (e = { w, s, e: ea, n }));
    }
    return e;
  }

  toTerrainData(m, x, y, L) {
    const rect = this._tilingScheme.tileXYToRectangle(x, y, L);
    const E = this.edges(m.N);
    const skirt = levelError(L) * 5;
    const C = Cesium.Cartesian3;
    const data = new Cesium.QuantizedMeshTerrainData({
      quantizedVertices: m.verts, indices: m.idx, encodedNormals: m.nrm,
      minimumHeight: m.minH, maximumHeight: m.maxH,
      boundingSphere: new Cesium.BoundingSphere(new C(m.bs[0], m.bs[1], m.bs[2]), m.bs[3]),
      orientedBoundingBox: Cesium.OrientedBoundingBox.fromRectangle(rect, m.minH, m.maxH, Cesium.Ellipsoid.WGS84),
      horizonOcclusionPoint: m.hop ? new C(m.hop[0], m.hop[1], m.hop[2]) : new C(),
      westIndices: E.w, southIndices: E.s, eastIndices: E.e, northIndices: E.n,
      westSkirtHeight: skirt, southSkirtHeight: skirt, eastSkirtHeight: skirt, northSkirtHeight: skirt,
      childTileMask: 15,
    });
    // tiles spanning > 90 degrees have no horizon point: undefined = never horizon-culled (what
    // Cesium's own heightmap tiles use); a placeholder (0,0,0) would mean "always behind the earth"
    if (!m.hop) data._horizonOcclusionPoint = undefined;
    return data;
  }

  flatTile(x, y, L) {
    this.stats.flat++;
    const key = tileKey(L, x, y);
    let m = this.flatCache.get(key);
    if (!m) {
      m = buildMesh(new Float32Array((NF + 2) * (NF + 2)), tileRect(x, y, L), 0, 4);
      this.flatCache.set(key, m);
    }
    return this.toTerrainData(m, x, y, L);
  }

  // ------------------------------------------------------------------ CPU heights
  storeGrid(L, x, y, m) {
    const r = tileRect(x, y, L);
    const key = tileKey(L, x, y);
    this.grids.delete(key);
    this.grids.set(key, { N: m.N, h: m.heights, west: r.west, south: r.south, d: r.d, L });
    if (L > this.topLevel) this.topLevel = L;
    while (this.grids.size > this.gridCap) this.grids.delete(this.grids.keys().next().value);
    const w = this.waiters.get(key);
    if (w) { this.waiters.delete(key); for (const fn of w) fn(); }
    for (const fn of this.listeners) { try { fn(L, x, y); } catch (e) { console.warn("[terrain] listener", e); } }
  }

  /** scene height from the deepest built tile containing the point, or undefined; the tile's level
   *  is left in this.lastLevel */
  sample(lat, lon) {
    if (!(lat >= -90 && lat <= 90) || !Number.isFinite(lon)) return undefined;
    for (let L = this.topLevel; L > FLAT_LEVEL; L--) {
      const d = 180 / 2 ** L;
      const x = Math.max(0, Math.min(2 ** (L + 1) - 1, Math.floor((lon + 180) / d))), y = Math.max(0, Math.min(2 ** L - 1, Math.floor((90 - lat) / d)));
      const g = this.grids.get(tileKey(L, x, y));
      if (g) { this.lastLevel = L; return interpolateGrid(g, lat, lon); }
    }
    this.lastLevel = 0;
    return undefined;
  }

  /** sample() minus half the tile's geometric error: a floor that coarse tiles (which fill narrow
   *  valleys) never push above the real ground - used for aircraft */
  sampleFloor(lat, lon) {
    const g = this.sample(lat, lon);
    if (g === undefined) return undefined;
    const e = levelError(this.lastLevel); // < 20 m from level 12 on: exact surface
    return e > 20 ? g - 0.5 * e : g;
  }

  /** heights at `level` (default maxLevel) for Cartographic[] (radians); fills .height, resolves the array */
  async sampleHeights(cartos, level = this.maxLevel) {
    const L = Math.max(FLAT_LEVEL + 1, Math.min(level, this.maxLevel));
    const need = new Map();
    for (const c of cartos) {
      const [x, y] = tileXY(L, c.latitude * R2D, c.longitude * R2D);
      need.set(tileKey(L, x, y), [x, y]);
    }
    await Promise.all([...need].map(([key, [x, y]]) => {
      if (this.grids.has(key)) return null;
      return new Promise(res => {
        const w = this.waiters.get(key);
        if (w) { w.push(res); return; }
        this.waiters.set(key, [res]);
        this.startJob(x, y, L, key, -1, false); // built tile is parked for the globe (prefetch)
      });
    }));
    for (const c of cartos) {
      const lat = c.latitude * R2D, lon = c.longitude * R2D;
      const [x, y] = tileXY(L, lat, lon);
      const g = this.grids.get(tileKey(L, x, y));
      c.height = g ? interpolateGrid(g, lat, lon) : this.sample(lat, lon) ?? 0;
    }
    return cartos;
  }

  // ------------------------------------------------------------------ scheduling
  /** called every few frames with the globe's surface (QuadtreePrimitive) */
  reprioritise(surface) {
    if (!this.cesiumJobs) return;
    const now = performance.now();
    const ranks = new Map();
    const qs = [surface?._tileLoadQueueHigh, surface?._tileLoadQueueMedium, surface?._tileLoadQueueLow];
    for (let q = 0; q < 3; q++) {
      const a = qs[q];
      if (!a) continue;
      for (let i = 0; i < a.length; i++) {
        const t = a[i];
        const k = tileKey(t.level, t.x, t.y);
        if (!ranks.has(k)) ranks.set(k, q * 1e5 + i);
      }
    }
    const ids = [], rk = [], drop = [];
    for (const j of this.jobs.values()) {
      if (!j.cesium) continue; // sampleHeights prefetch: never dropped
      const r = ranks.get(j.key);
      if (r !== undefined) {
        j.seen = now;
        if (r !== j.rank) { j.rank = r; ids.push(j.id); rk.push(r); }
      } else if (now - j.seen > STALE_MS) drop.push(j);
    }
    if (ids.length) this.worker.postMessage({ t: "rank", ids, ranks: rk });
    if (drop.length) {
      for (const j of drop) {
        this.jobs.delete(j.id);
        this.cesiumJobs--;
        this.dropped.set(j.id, j);
        j.resolve(undefined);
        this.stats.dropped++;
      }
      // the worker dequeues fetches nobody needs; a tile whose data is already there still gets
      // built and parked in `done`; every job is answered (tile or err) so `dropped` drains
      this.worker.postMessage({ t: "cancel", ids: drop.map(j => j.id) });
    }
  }

  info() {
    return { ...this.stats, inflight: this.jobs.size, cesiumJobs: this.cesiumJobs, dropped: this.dropped.size, parked: this.done.size, grids: this.grids.size, topLevel: this.topLevel, maxLevel: this.maxLevel, zCap: this.zCap };
  }
}
