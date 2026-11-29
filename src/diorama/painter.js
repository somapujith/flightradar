// Hand-painted map tiles: a Cesium imagery provider whose tiles are painted from the prepared OSM
// area by a worker (see paintCore.js). Being globe imagery it gets LOD for free and never z-fights
// with the airport layers above it. style "day" = the miniature map; "night" = translucent overlay
// (dark wash + glowing streets and windows) blended in by night factor.
import * as Cesium from "cesium";

const TILE = 256;
const R2D = 180 / Math.PI;
const MAX_INFLIGHT = 24;

// ------------------------------------------------------------------ shared worker client
let worker = null, reqSeq = 0, areaSeq = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./paintWorker.js", import.meta.url), { type: "module" });
  worker.onmessage = e => {
    const { req, bmp, err, ms } = e.data;
    const p = pending.get(req);
    if (!p) { bmp?.close?.(); return; }
    pending.delete(req);
    if (err) p.reject(new Error(err)); else p.resolve({ bmp, ms });
  };
  worker.onerror = e => console.warn("[diorama] paint worker", e.message);
  return worker;
}
function call(msg) {
  return new Promise((resolve, reject) => {
    const req = ++reqSeq;
    pending.set(req, { resolve, reject });
    getWorker().postMessage({ ...msg, req });
  });
}

/** registers a prepared area with the worker; returns its id */
export function registerArea(area) {
  const id = ++areaSeq;
  const slim = {
    half: area.half, stripeAngle: area.stripeAngle,
    landuse: area.landuse.map(f => ({ kind: f.kind, sub: f.sub || "", islet: !!f.islet, rings: f.rings, bb: f.bb })),
    shoreline: (area.shoreline || []).map(f => ({ kind: f.kind, w: f.w, rings: f.rings, bb: f.bb })),
    water: area.water.map(f => ({ kind: f.kind, inSea: !!f.inSea, rings: f.rings, bb: f.bb })),
    lines: area.lines.map(f => ({ kind: f.kind, w: f.w, tunnel: f.tunnel, rings: f.rings, bb: f.bb })),
    roads: area.roads.map(f => ({ cls: f.cls, lanes: f.lanes, oneway: f.oneway, bridge: f.bridge, w: f.w, rank: f.rank, len: f.len, rings: f.rings, bb: f.bb })),
    rails: area.rails.map(f => ({ kind: f.kind, bridge: f.bridge, service: f.service, rings: f.rings, bb: f.bb })),
    buildings: area.buildings.map(b => ({ kind: b.kind, h: b.h, seed: b.seed, rings: b.rings, bb: b.bb })),
  };
  getWorker().postMessage({ t: "area", id, area: slim });
  return id;
}
export function dropArea(id) { if (worker && id) worker.postMessage({ t: "drop", id }); }

/** blurred water mask as a canvas (post-process uniforms take canvases) */
export async function waterMaskCanvas(id, size = 2048) {
  const { bmp } = await call({ t: "mask", id, size });
  const c = document.createElement("canvas");
  c.width = c.height = size;
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close?.();
  return c;
}

// ------------------------------------------------------------------ imagery provider
export class DioramaImagery {
  constructor(area, areaId, opts = {}) {
    this.area = area;
    this.areaId = areaId;
    this.style = opts.style || "day";
    this.shadow = opts.shadow || [0.55, -0.35];
    this._tilingScheme = new Cesium.GeographicTilingScheme();
    const A = area.half;
    const dLat = A / area.ky, dLon = A / area.kx;
    this._rectangle = Cesium.Rectangle.fromDegrees(area.lon0 - dLon, area.lat0 - dLat, area.lon0 + dLon, area.lat0 + dLat);
    this._errorEvent = new Cesium.Event();
    this._credit = new Cesium.Credit("Diorama map data © OpenStreetMap contributors");
    this.inflight = 0;
    this.destroyed = false;
    this.stats = { n: 0, ms: 0, max: 0 };
  }

  get tileWidth() { return TILE; }
  get tileHeight() { return TILE; }
  get maximumLevel() { return 20; }
  get minimumLevel() { return 0; }
  get tilingScheme() { return this._tilingScheme; }
  get rectangle() { return this._rectangle; }
  get tileDiscardPolicy() { return undefined; }
  get errorEvent() { return this._errorEvent; }
  get credit() { return this._credit; }
  get proxy() { return undefined; }
  get hasAlphaChannel() { return this.style !== "day"; }
  get ready() { return true; }
  getTileCredits() { return undefined; }
  pickFeatures() { return undefined; }

  requestImage(x, y, level) {
    if (this.destroyed || this.inflight >= MAX_INFLIGHT) return undefined; // Cesium retries later
    const A = this.area;
    const r = this._tilingScheme.tileXYToRectangle(x, y, level);
    const msg = {
      t: "tile", id: this.areaId, style: this.style, shadow: this.shadow,
      x0: (r.west * R2D - A.lon0) * A.kx, x1: (r.east * R2D - A.lon0) * A.kx,
      y0: (r.south * R2D - A.lat0) * A.ky, y1: (r.north * R2D - A.lat0) * A.ky,
    };
    this.inflight++;
    return call(msg).then(({ bmp, ms }) => {
      this.inflight--;
      const s = this.stats;
      s.n++; s.ms += Math.round(ms); s.max = Math.max(s.max, Math.round(ms));
      return toCanvas(bmp);
    }, e => { this.inflight--; throw e; });
  }

  destroy() { this.destroyed = true; }
}

/** ImageBitmap -> canvas: WebGL ignores UNPACK_FLIP_Y for ImageBitmaps, so Cesium (which uploads
 *  imagery with flipY) would show bitmap tiles mirrored north-south; a canvas is flipped correctly */
function toCanvas(bmp) {
  const c = document.createElement("canvas");
  c.width = bmp.width; c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close?.();
  return c;
}
