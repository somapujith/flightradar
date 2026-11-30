// Snow on the ground: an imagery overlay (just above the satellite base map) that paints the land
// white where snow lies - fields and open ground fully, forest partly, roads mostly cleared, water
// never - broken up by world-anchored noise. Shown when the model reports snow depth, while it
// snows, or below freezing after recent snow. Airport surfaces / buildings are their owners' job
// (they read window.__weatherState.snowCover).
import * as Cesium from "cesium";
import { paintSnow } from "./snowTile.js";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile";
// The globe-wide overlay is opt-in (localStorage.snowCover = "on"): its tiles re-fetch and repaint
// the base imagery a few at a time, so while they stream in the ground shows hard-edged tile
// patches, and the partial-alpha paint reads as a beige wash. The snow amount is still computed
// (window.__weatherState.snowCover) for the airport surfaces, which draw their own snow.
const OVERLAY_ON = (() => { try { return localStorage.getItem("snowCover") === "on"; } catch { return false; } })();

const painter = {
  worker: null, seq: 0, jobs: new Map(), broken: false,
  start() {
    if (this.worker || this.broken) return !!this.worker;
    try {
      this.worker = new Worker(new URL("./snowWorker.js", import.meta.url), { type: "module", name: "aeroscope-snow" });
      this.worker.onmessage = ev => { const j = this.jobs.get(ev.data.id); if (!j) return; this.jobs.delete(ev.data.id); if (ev.data.err) j.no(new Error(ev.data.err)); else j.ok(ev.data.bmp); };
      this.worker.onerror = ev => { ev.preventDefault?.(); this.broken = true; this.worker?.terminate(); this.worker = null; for (const j of this.jobs.values()) j.no(new Error("snow worker failed")); this.jobs.clear(); };
    } catch { this.broken = true; this.worker = null; }
    return !!this.worker;
  },
  run(msg) {
    if (this.start()) return new Promise((ok, no) => { const id = ++this.seq; this.jobs.set(id, { ok, no }); this.worker.postMessage({ ...msg, id }); });
    // main-thread fallback: no ground classification (cross-origin pixels), noise only
    const c = document.createElement("canvas"); c.width = c.height = 256;
    const g = c.getContext("2d"), img = g.createImageData(256, 256);
    paintSnow(img.data, null, msg.x, msg.y, msg.level, msg.cover);
    g.putImageData(img, 0, 0);
    return Promise.resolve(c);
  },
};

class SnowProvider {
  constructor(cover) {
    this.cover = cover;
    this.tilingScheme = new Cesium.WebMercatorTilingScheme();
    this.rectangle = this.tilingScheme.rectangle;
    this.tileWidth = 256; this.tileHeight = 256;
    this.minimumLevel = 3; this.maximumLevel = 17;
    this.tileDiscardPolicy = undefined;
    this.errorEvent = new Cesium.Event();
    this.credit = undefined;
    this.proxy = undefined;
    this.hasAlphaChannel = true;
    this.inflight = 0;
  }
  get ready() { return true; }
  getTileCredits() { return undefined; }
  pickFeatures() { return undefined; }
  requestImage(x, y, level) {
    if (this.inflight >= 6) return undefined; // Cesium retries
    this.inflight++;
    return painter.run({ url: `${ESRI}/${level}/${y}/${x}`, x, y, level, cover: this.cover })
      .then(img => { this.inflight--; return img; }, err => { this.inflight--; throw err; });
  }
}

export class SnowCover {
  constructor(viewer) {
    this.viewer = viewer;
    this.layers = viewer.imageryLayers;
    this.layer = null;
    this.cover = 0;
    this.target = 0;
    this.hidden = false;
    this.level = 0; // quantised cover baked into the tiles
  }

  /** snow lying on the ground at the weather location (0..1) */
  setWeather(wx) {
    if (!wx) { this.target = 0; return; }
    const temp = fin(wx.tempC, 5);
    let t = clamp(fin(wx.snowDepthM, 0) / 0.05, 0, 1);
    if (wx.precipType === "snow") t = Math.max(t, clamp(0.55 + fin(wx.precipRate, 0) * 0.15, 0, 1) * (temp <= 1.5 ? 1 : 0.45));
    if (/\bRE(?:SH)?SN\b/.test(wx.metar?.raw || "") && temp <= 1) t = Math.max(t, 0.6);
    if (wx.forced && wx.precipType === "snow") t = Math.max(t, 0.9);
    if (temp > 5) t *= 0.35; // thawing: only patches
    this.target = t;
  }

  update({ dt, camH }) {
    const d = clamp(fin(dt, 0), 0, 1);
    this.cover += (this.target - this.cover) * Math.min(1, d / 6);
    if (this.cover < 0.004) this.cover = 0;
    const show = OVERLAY_ON && !this.hidden && this.cover > 0.03 && camH < 600000;
    // tiles bake a quantised patchiness: rebuild the overlay only when it changes a whole step
    const lvl = this.cover > 0.75 ? 1 : this.cover > 0.45 ? 0.7 : 0.45;
    if (show && (!this.layer || Math.abs(lvl - this.level) > 0.01)) this.swap(lvl);
    if (this.layer) {
      const L = this.layer;
      L.alpha = clamp(this.cover * 1.15, 0, 1) * (1 - smooth(250000, 600000, camH)) * (show ? 1 : 0);
      L.show = L.alpha > 0.003;
      // follow the base map's night dimming (environment.js sets base.nightAlpha every frame)
      const base = this.layers.get(0);
      if (base && base !== L) { L.nightAlpha = base.nightAlpha; L.dayAlpha = base.dayAlpha; }
      if (!show && this.cover <= 0.03) this.remove();
    }
  }

  swap(level) {
    this.remove();
    this.level = level;
    this.layer = new Cesium.ImageryLayer(new SnowProvider(level));
    this.layer.alpha = 0;
    // directly above the satellite base map (below satellite clouds / radar / night lights)
    this.layers.add(this.layer, Math.min(1, this.layers.length));
  }
  remove() {
    if (this.layer && this.layers.contains(this.layer)) this.layers.remove(this.layer, true);
    this.layer = null;
  }
  setHidden(v) { this.hidden = !!v; }
  owns() { return false; }
  info() { return { cover: +this.cover.toFixed(2), target: +this.target.toFixed(2), layer: !!this.layer, level: this.level }; }
  destroy() { this.remove(); }
}
