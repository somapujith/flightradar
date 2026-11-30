// Cesium imagery providers for the night side:
//   LightsProvider       procedural city lights painted from OpenFreeMap vector tiles (workers),
//                        modulated by a smooth Black Marble radiance field
//   BlackMarbleProvider  NASA Black Marble, either the full image (orbit) or soft-keyed so only the
//                        lights remain (regional)
// Painted / keyed tiles are ImageData (straight alpha; WebGL flips it on upload), the full Black
// Marble a pre-flipped ImageBitmap (as Cesium loads imagery itself). Painted tiles reach Cesium at a
// bounded rate per frame (pump()), so a burst of finished tiles never turns into an upload hitch.
// Black Marble tiles are fetched + decoded once (blackmarble.js; GIBS sends no-cache) and shared.
import * as Cesium from "cesium";

import { bmTile, bmWindow, bmStats, decode } from "./blackmarble.js";

export const BM_CREDIT = "Night lights: NASA Earth Observatory / GIBS (VIIRS Black Marble 2016)";
const OSM_CREDIT = "Night lights: © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap";

export const stats = { tiles: 0, empty: 0, paintMs: 0, paintMax: 0, fetchMs: 0, fieldMs: 0, errors: 0, inflight: 0, bm: bmStats };

// ------------------------------------------------------------------ worker pool
const pool = [];
const pending = new Map();
let seq = 0;
const ready = []; // finished replies waiting to be handed to Cesium

function workers() {
  if (pool.length) return pool;
  // two painters at most: tiles are rasterised on the CPU (never competing with the GPU frame), and
  // the main thread / Cesium's own workers keep their cores
  const n = Math.max(1, Math.min(2, Math.floor((navigator.hardwareConcurrency || 4) / 4)));
  for (let i = 0; i < n; i++) {
    const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    w.onmessage = e => ready.push(e.data);
    w.onerror = e => console.warn("[nightlights] worker", e.message);
    pool.push(w);
  }
  return pool;
}

function call(msg, affinity, transfer) {
  const ws = workers();
  return new Promise((resolve, reject) => {
    const req = ++seq;
    pending.set(req, { resolve, reject, key: msg.L !== undefined ? `${msg.L}/${msg.x}/${msg.y}` : "" });
    stats.inflight++;
    ws[affinity % ws.length].postMessage({ ...msg, req }, transfer || []);
  });
}

// a 1x1 transparent tile for "nothing lit here". Deliberately NOT discarded: a discarded tile makes
// Cesium stretch its parent's imagery over it (magnified = blurry), and walks up loading ancestors.
const EMPTY = (() => { try { return new ImageData(1, 1); } catch { return null; } })();

/** finished tiles waiting for pump() */
export const backlog = () => ready.length;

/** hands up to `budget` finished tiles to Cesium; call once per frame */
export function pump(budget) {
  let n = 0;
  while (ready.length && n < budget) {
    const d = ready.shift();
    const p = pending.get(d.req);
    if (!p) continue;
    pending.delete(d.req);
    stats.inflight--;
    if (d.err) { stats.errors++; p.reject(new Error(d.err)); continue; }
    if (d.paintMs !== undefined) {
      stats.paintMs += d.paintMs; stats.paintMax = Math.max(stats.paintMax, d.paintMs);
      stats.fetchMs += d.fetchMs || 0; stats.fieldMs += d.fieldMs || 0;
    }
    if (d.empty) {
      stats.empty++;
      (stats.emptyKeys ||= []).push(p.key);
      if (stats.emptyKeys.length > 24) stats.emptyKeys.shift();
      p.resolve(EMPTY);
      continue;
    }
    stats.tiles++;
    p.resolve(new ImageData(new Uint8ClampedArray(d.buf), d.w, d.h));
    n++;
  }
  return ready.length;
}

// ------------------------------------------------------------------ providers
class BaseProvider {
  constructor(opts) {
    this._tilingScheme = new Cesium.WebMercatorTilingScheme();
    this._rectangle = this._tilingScheme.rectangle;
    this._errorEvent = new Cesium.Event();
    this._credit = new Cesium.Credit(opts.credit, false);
    this._min = opts.minimumLevel;
    this._max = opts.maximumLevel;
    this.maxInflight = opts.maxInflight || 12;
    this.inflight = 0;
    this.fails = new Map();
  }
  get tileWidth() { return 256; }
  get tileHeight() { return 256; }
  get maximumLevel() { return this._max; }
  get minimumLevel() { return this._min; }
  get tilingScheme() { return this._tilingScheme; }
  get rectangle() { return this._rectangle; }
  get tileDiscardPolicy() { return undefined; }
  get errorEvent() { return this._errorEvent; }
  get credit() { return this._credit; }
  get proxy() { return undefined; }
  get hasAlphaChannel() { return true; }
  get ready() { return true; }
  getTileCredits() { return undefined; }
  pickFeatures() { return undefined; }
  /** runs job() with an in-flight cap; transient failures are retried by Cesium (twice) */
  _run(key, request, job) {
    if (this.inflight >= this.maxInflight) return undefined; // Cesium asks again next frame
    this.inflight++;
    return job().then(
      img => { this.inflight--; return img; },
      e => {
        this.inflight--;
        const n = (this.fails.get(key) || 0) + 1;
        this.fails.set(key, n);
        if (n <= 2 && request) { request.state = Cesium.RequestState.CANCELLED; throw e; }
        return EMPTY;
      },
    );
  }
}

/** procedural night lights from OpenFreeMap / OpenMapTiles vector tiles */
export class LightsProvider extends BaseProvider {
  constructor(opts = {}) {
    super({ credit: OSM_CREDIT, minimumLevel: 5, maximumLevel: opts.maximumLevel ?? 18, maxInflight: opts.maxInflight ?? 16 });
    this.tileSize = opts.tileSize || 512; // painted texels per 256-px tile slot (crisper lines)
    this.q = opts.q ?? 2;
  }
  requestImage(x, y, level, request) {
    if (level < this._min) return Promise.resolve(EMPTY); // ancestors only
    const vz = level === 12 ? 12 : Math.min(14, Math.max(0, level - 1)); // = paint.js vzFor
    const k = level - vz;
    // tiles sharing a vector tile go to the same worker (decoded-tile cache hits)
    const aff = ((x >> k) * 31 + (y >> k)) >>> 0;
    const S = this.tileSize, q = this.q;
    return this._run(`${level}/${x}/${y}`, request, async () => {
      const bm = await bmWindow(level, x, y, S).catch(() => null);
      return call({ t: "tile", x, y, L: level, S, q, bm }, aff, bm ? [bm.win.buffer] : undefined);
    });
  }
}

/** NASA GIBS VIIRS Black Marble 2016 (max level 8): full image, or soft-keyed lights only */
export class BlackMarbleProvider extends BaseProvider {
  constructor(keyed) {
    super({ credit: BM_CREDIT, minimumLevel: 0, maximumLevel: 8, maxInflight: 24 });
    this.keyed = keyed;
  }
  get hasAlphaChannel() { return this.keyed; }
  requestImage(x, y, level, request) {
    return this._run(`${level}/${x}/${y}`, request, async () => {
      const t = await bmTile(level, x, y);
      if (!t) throw new Error("Black Marble tile unavailable");
      // full image: decoded off-thread straight into a (pre-flipped) bitmap, as Cesium does itself
      if (!this.keyed) return createImageBitmap(t.blob, { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
      const out = new ImageData(256, 256);
      const d = out.data;
      d.set(await decode(t.blob));
      // soft luminance key: navy land and oceans vanish, lights keep their colour with a smooth
      // alpha ramp (no hard keyed fringes)
      for (let i = 3; i < d.length; i += 4) {
        const l = (0.3 * d[i - 3] + 0.59 * d[i - 2] + 0.11 * d[i - 1]) / 255;
        const a = Math.min(1, Math.max(0, (l - 0.115) / 0.385));
        d[i] = 255 * a * a * (3 - 2 * a);
      }
      return out;
    });
  }
}
