// Global live weather imagery, visible from space and mid altitude:
//  * clouds: NASA GIBS geostationary "Clean IR" (10.3 µm, ABI band 13) from GOES-East, GOES-West
//    and Himawari, ~10-min cadence. The colour-enhanced IR tiles are converted per pixel into
//    white, alpha-graded cloud (cold tops opaque, warm surface transparent) and the three disks
//    are composited into one seamless layer.
//  * precipitation: RainViewer radar mosaic (latest frame, zoom <= 7).
//  * fallback for either: OpenWeatherMap clouds_new / precipitation_new tiles via our server.
// Layers cross-fade on refresh and fade with camera height.
import * as Cesium from "cesium";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

const GIBS = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best";
// sub-satellite longitude -> usable disk (deg of longitude either side)
const SATS = [
  { id: "GOES-East_ABI_Band13_Clean_Infrared", lon: -75.2, reach: 78 },
  { id: "GOES-West_ABI_Band13_Clean_Infrared", lon: -137.2, reach: 78 },
  { id: "Himawari_AHI_Band13_Clean_Infrared", lon: 140.7, reach: 80 },
];

// GIBS "Clean_Longwave_Infrared_Window_Band" palette: greys map linearly to brightness
// temperature (T = 57.4 - 0.387 * grey, °C); any coloured pixel is <= -19 °C (deep cloud).
const ALPHA_LUT = (() => {
  const lut = new Uint8ClampedArray(256);
  for (let g = 0; g < 256; g++) {
    const T = 57.4 - 0.3867 * g;
    lut[g] = Math.round(255 * Math.pow(smooth(10, -32, T), 0.85));
  }
  return lut;
})();

async function latestTime(layer) {
  const now = Date.now();
  const iso = t => new Date(t).toISOString().slice(0, 19) + "Z";
  const url = `${GIBS}/1.0.0/${layer}/default/GoogleMapsCompatible_Level6/all/${iso(now - 6 * 3600e3)}--${iso(now + 3600e3)}.xml`;
  const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`GIBS domains HTTP ${r.status}`);
  const txt = await r.text();
  const dom = txt.match(/<Domain>([^<]+)<\/Domain>/)?.[1];
  if (!dom) throw new Error("no time domain");
  const last = dom.split(",").pop().split("/");
  const end = Date.parse(last[1] || last[0]);
  if (!Number.isFinite(end)) throw new Error("bad domain");
  // the newest steps are often still being generated (404s) -> stay four steps (40 min) behind
  return iso(end - 40 * 60e3);
}

/** Imagery provider compositing several geostationary IR disks into white alpha clouds. */
class GeoIRProvider {
  constructor(times) {
    this.times = times; // {layerId: isoTime}
    this.tilingScheme = new Cesium.WebMercatorTilingScheme();
    this.rectangle = this.tilingScheme.rectangle;
    this.tileWidth = 256; this.tileHeight = 256;
    this.minimumLevel = 2; this.maximumLevel = 5;
    this.tileDiscardPolicy = undefined;
    this.errorEvent = new Cesium.Event();
    this.credit = new Cesium.Credit('Clouds: <a href="https://earthdata.nasa.gov/gibs" target="_blank">NASA GIBS</a> (GOES-East/West ABI, Himawari AHI IR)', false);
    this.proxy = undefined;
    this.hasAlphaChannel = true;
    this.inflight = 0;
    this.failures = 0;
    this.ok = 0;
  }
  get ready() { return true; }
  getTileCredits() { return undefined; }
  pickFeatures() { return undefined; }

  requestImage(x, y, level) {
    if (this.inflight >= 8) return undefined; // Cesium retries later
    const n = 1 << level;
    const w = -180 + (x / n) * 360, e = w + 360 / n;
    const sats = SATS.filter(s => this.times[s.id] && tileSeen(x, y, level, s.lon));
    if (!sats.length) return Promise.resolve(emptyTile());
    this.inflight++;
    const loads = sats.map(s =>
      Cesium.Resource.fetchImage({ url: `${GIBS}/${s.id}/default/${this.times[s.id]}/GoogleMapsCompatible_Level6/${level}/${y}/${x}.png`, preferImageBitmap: false })
        .then(img => ({ img, s }), () => null));
    return Promise.all(loads).then(res => {
      this.inflight--;
      const imgs = res.filter(Boolean);
      if (!imgs.length) { this.failures++; return emptyTile(); }
      this.ok++;
      return composite(imgs, x, y, level);
    }, err => { this.inflight--; throw err; });
  }
}

// does any part of the tile lie within ~70° (great-circle) of the sub-satellite point?
function tileSeen(x, y, level, satLon) {
  const n = 1 << level;
  const w = -180 + (x / n) * 360, e = w + 360 / n;
  const lat = t => Math.atan(Math.sinh(Math.PI * (1 - (2 * t) / n))) * 180 / Math.PI;
  const latN = lat(y), latS = lat(y + 1);
  const cl = latS > 0 ? latS : latN < 0 ? latN : 0;
  let best = 0;
  for (const k of [-360, 0, 360]) {
    const sl = satLon + k;
    const dl = sl < w ? w - sl : sl > e ? sl - e : 0;
    best = Math.max(best, Math.cos(cl * Math.PI / 180) * Math.cos(Math.min(180, dl) * Math.PI / 180));
  }
  return best > 0.34;
}

let _empty;
function emptyTile() {
  if (!_empty) { _empty = document.createElement("canvas"); _empty.width = _empty.height = 1; }
  return _empty;
}

const work = document.createElement("canvas");
work.width = work.height = 256;
const wctx = work.getContext("2d", { willReadFrequently: true });

// per-row latitude of a WebMercator tile (deg)
function rowLats(y, level) {
  const n = 1 << level, out = new Float32Array(256);
  for (let r = 0; r < 256; r++) {
    const m = Math.PI * (1 - (2 * (y + (r + 0.5) / 256)) / n);
    out[r] = Math.atan(Math.sinh(m)) * 180 / Math.PI;
  }
  return out;
}

function composite(list, x, y, level) {
  const n = 1 << level;
  const lats = rowLats(y, level);
  const lon0 = -180 + (x / n) * 360, dLon = 360 / n / 256;
  const out = document.createElement("canvas");
  out.width = out.height = 256;
  const octx = out.getContext("2d");
  const dst = octx.createImageData(256, 256);
  const D = dst.data;
  for (const { img, s } of list) {
    wctx.clearRect(0, 0, 256, 256);
    wctx.drawImage(img, 0, 0, 256, 256);
    const src = wctx.getImageData(0, 0, 256, 256).data;
    // view-angle weight per pixel: fade the oblique limb of each disk (too cold-looking, smeared)
    const cosLat = new Float32Array(256);
    for (let r = 0; r < 256; r++) cosLat[r] = Math.cos(lats[r] * Math.PI / 180);
    const cosDl = new Float32Array(256);
    for (let c = 0; c < 256; c++) cosDl[c] = Math.cos((lon0 + (c + 0.5) * dLon - s.lon) * Math.PI / 180);
    for (let i = 0, p = 0; i < 65536; i++, p += 4) {
      if (src[p + 3] < 8) continue;
      const cg = cosLat[i >> 8] * cosDl[i & 255]; // cos of great-circle angle from the sub-satellite point
      if (cg < 0.34) continue; // > ~70°
      const wv = cg >= 0.57 ? 1 : (cg - 0.34) / 0.23; // fade between ~55° and ~70°
      const r = src[p], g = src[p + 1], b = src[p + 2];
      let a;
      if (Math.abs(r - g) < 7 && Math.abs(g - b) < 7) a = ALPHA_LUT[g];
      else a = 255; // colour-enhanced = very cold cloud tops
      a = Math.round(a * wv);
      if (a > D[p + 3]) {
        const v = 200 + (a >> 3) + (a > 230 ? 16 : 0);
        D[p] = v; D[p + 1] = v + 3; D[p + 2] = Math.min(255, v + 10); D[p + 3] = a;
      }
    }
  }
  octx.putImageData(dst, 0, 0);
  return out;
}

export class GlobalLayers {
  constructor(viewer) {
    this.viewer = viewer;
    this.layers = viewer.imageryLayers;
    this.cloud = null; this.cloudOld = null;
    this.radar = null; this.radarOld = null;
    this.status = { clouds: "loading…", radar: "loading…", cloudTime: null, radarTime: null };
    this.showClouds = true; this.showRadar = true; this.enabled = true;
    this.fadeT = 0;
    this.refreshClouds();
    this.refreshRadar();
    this.timers = [setInterval(() => this.refreshClouds(), 10 * 60e3), setInterval(() => this.refreshRadar(), 5 * 60e3)];
  }

  async refreshClouds() {
    try {
      const res = await Promise.allSettled(SATS.map(s => latestTime(s.id)));
      const times = {};
      SATS.forEach((s, i) => { if (res[i].status === "fulfilled") times[s.id] = res[i].value; });
      if (!Object.keys(times).length) throw new Error("GIBS unavailable");
      const key = JSON.stringify(times);
      if (key === this.cloudKey) return;
      this.cloudKey = key;
      this.swapCloud(new Cesium.ImageryLayer(new GeoIRProvider(times)), "NASA GIBS geostationary IR");
      const newest = Math.max(...Object.values(times).map(t => Date.parse(t)));
      this.status.cloudTime = newest;
    } catch (e) {
      console.debug("[weather] GIBS clouds failed:", e.message);
      if (!this.cloud) await this.owmFallback("clouds_new", "cloud");
    }
  }

  async refreshRadar() {
    try {
      const r = await fetch("https://api.rainviewer.com/public/weather-maps.json", { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const frame = j.radar?.past?.at(-1);
      if (!frame) throw new Error("no radar frames");
      if (frame.path === this.radarKey) return;
      this.radarKey = frame.path;
      const provider = new Cesium.UrlTemplateImageryProvider({
        url: `${j.host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`, maximumLevel: 7, minimumLevel: 0, hasAlphaChannel: true,
        credit: new Cesium.Credit('Radar: <a href="https://www.rainviewer.com/" target="_blank">RainViewer</a>', false),
      });
      this.swapRadar(new Cesium.ImageryLayer(provider), "RainViewer radar");
      this.status.radarTime = frame.time * 1000;
    } catch (e) {
      console.debug("[weather] RainViewer failed:", e.message);
      if (!this.radar) await this.owmFallback("precipitation_new", "radar");
    }
  }

  async owmFallback(kind, slot) {
    try {
      const r = await fetch(`/api/weather/tiles/${kind}/0/0/0.png`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const provider = new Cesium.UrlTemplateImageryProvider({
        url: `/api/weather/tiles/${kind}/{z}/{x}/{y}.png`, maximumLevel: 6, hasAlphaChannel: true,
        credit: new Cesium.Credit("Weather data © OpenWeatherMap", false),
      });
      const layer = new Cesium.ImageryLayer(provider);
      if (slot === "cloud") this.swapCloud(layer, "OpenWeatherMap clouds"); else this.swapRadar(layer, "OpenWeatherMap precipitation");
    } catch (e) {
      this.status[slot === "cloud" ? "clouds" : "radar"] = "unavailable";
    }
  }

  swapCloud(layer, label) {
    if (this.cloudOld) { this.layers.remove(this.cloudOld, true); }
    this.cloudOld = this.cloud;
    this.cloud = layer;
    layer.alpha = 0; layer._fade = 0;
    this.layers.add(layer);
    this.status.clouds = label;
    this.raiseRadar();
  }
  swapRadar(layer, label) {
    if (this.radarOld) { this.layers.remove(this.radarOld, true); }
    this.radarOld = this.radar;
    this.radar = layer;
    layer.alpha = 0; layer._fade = 0;
    this.layers.add(layer);
    this.status.radar = label;
  }
  raiseRadar() { // radar draws above the clouds
    for (const l of [this.radarOld, this.radar]) if (l && this.layers.contains(l)) this.layers.raiseToTop(l);
  }

  /** camH: camera height (m); night: 0..1 at the focus; dt seconds */
  update(camH, dt) {
    // new layers fade in over ~6 s once their first tiles had a chance to load; old ones fade out
    const step = dt / 6;
    const cloudA = this.enabled && this.showClouds ? 0.92 * smooth(9000, 120000, camH) : 0;
    const radarA = this.enabled && this.showRadar ? (0.62 * smooth(4000, 250000, camH)) * (1 - 0.6 * smooth(4e6, 1.4e7, camH)) : 0;
    for (const [cur, old, A, isCloud] of [[this.cloud, this.cloudOld, cloudA, true], [this.radar, this.radarOld, radarA, false]]) {
      if (cur) {
        cur._age = (cur._age || 0) + dt;
        if (cur._age > 2.5) cur._fade = Math.min(1, cur._fade + step);
        cur.alpha = A * cur._fade;
        cur.show = cur.alpha > 0.003;
        if (isCloud) { cur.nightAlpha = 0.75; cur.dayAlpha = 1; }
      }
      if (old) {
        old._fade = Math.max(0, old._fade - step * (cur?._fade >= 0.5 ? 1.5 : 0.3));
        old.alpha = A * old._fade;
        if (isCloud) { old.nightAlpha = 0.75; old.dayAlpha = 1; }
        if (old._fade <= 0) { this.layers.remove(old, true); if (isCloud) this.cloudOld = null; else this.radarOld = null; }
      }
    }
  }

  destroy() {
    this.timers.forEach(clearInterval);
    for (const l of [this.cloud, this.cloudOld, this.radar, this.radarOld]) if (l && this.layers.contains(l)) this.layers.remove(l, true);
  }
}
