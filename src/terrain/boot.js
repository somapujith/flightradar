// AeroScope add-on: real 3D terrain worldwide from AWS Terrain Tiles (Mapzen Terrarium, z0-15:
// SRTM, EU-DEM, national lidar/DEMs, ETOPO1 bathymetry), shaped by the airport-relative height model
// (src/terrain/heightfield.js) so airports stay flat at 0 and aircraft keep their true height above
// the ground. Fully automatic: streams progressively, scales with the graphics quality tier.
//
// window.__terrain = {
//   ready                 Promise, resolved once the terrain provider is installed
//   active                true while 3D terrain is on
//   sampleHeight(lat, lon)        scene height (m) from the loaded tiles, synchronous; undefined if unknown
//   sampleHeights(cartos, level?) Promise: fills Cartographic[].height from the most detailed level
//   onTile(fn)            fn(level, x, y) whenever new tile heights are available; returns unsubscribe
//   info()                Promise of diagnostics (tiles, cache, worker)
// }
// localStorage.terrain = "off" disables it (A/B measurements).
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";
import { AeroTerrainProvider } from "./provider.js";
import { installRelief } from "./shading.js";

// per quality tier (0 low .. 3 ultra)
// sse: globe screen-space error (terrain + imagery detail); maxLevel / zCap: deepest geographic
// level / Terrarium zoom with own data; tiles: globe tile cache; src: decoded Terrarium tiles kept
// in the worker (256 KB each); grids: CPU height grids kept for sampleHeight (<= 17 KB each)
const TIERS = [
  { sse: 3.0, maxLevel: 11, zCap: 10, tiles: 260, src: 60, grids: 500 },
  { sse: 2.2, maxLevel: 13, zCap: 12, tiles: 420, src: 100, grids: 800 },
  { sse: 1.6, maxLevel: 14, zCap: 13, tiles: 600, src: 160, grids: 1200 },
  { sse: 1.5, maxLevel: 15, zCap: 14, tiles: 800, src: 240, grids: 1600 },
];
const PHONE_CACHE = 0.6; // phones: globe tile / decoded source tile caches (see applyTier)
const RELIEF_K = 1.0; // overall relief-shading strength (the shader scales it by sun height)
const CAM_CLEARANCE = 2.0; // m: programmatic cameras are never left below the terrain surface

const CREDIT =
  'Terrain: <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noopener">AWS Terrain Tiles</a> ' +
  "(Mapzen; SRTM, EU-DEM, GMTED, ETOPO1 &amp; national DEMs)";

class TerrainSystem {
  constructor(radar) {
    this.radar = radar;
    this.viewer = radar.viewer;
    this.scene = this.viewer.scene;
    this.globe = this.scene.globe;
    this.heights = radar.ctx.heights;
    this.frameN = 0;
    this.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    this.worker.onerror = e => console.warn("[terrain] worker", e.message);
    this.worker.postMessage({ t: "init", airports: this.heights.field.A.slice(), cache: TIERS[quality.tier].src });
    this.provider = new AeroTerrainProvider({ worker: this.worker, credit: new Cesium.Credit(CREDIT, false) });
    this.relief = installRelief(this.globe, RELIEF_K);
    this.applyTier(quality.tier);
    // Swapping the terrain provider frees every globe tile and, with them, every imagery tile:
    // the whole globe would reload from the network (seconds at startup, behind the splash).
    // Hold the loaded imagery across the swap: the new tiles use the same geographic grid, so they
    // re-attach the already decoded / uploaded textures, and the startup view's terrain levels are
    // synthesised locally -> the globe is back within a few frames.
    holdImagery(this.viewer, 8000);
    this.scene.terrainProvider = this.provider;
    // aircraft ground / floor: conservative where only coarse tiles are loaded (see sampleFloor)
    this.heights.sampler = (lat, lon) => this.provider.sampleFloor(lat, lon);
    this.offQuality = quality.on(t => this.applyTier(t));
    this.scene.preRender.addEventListener(() => this.frame());
    this.statsWait = new Map();
    this.worker.addEventListener("message", e => {
      if (e.data?.t === "stats") { const fn = this.statsWait.get(e.data.id); this.statsWait.delete(e.data.id); fn?.(e.data.stats); }
    });
  }

  applyTier(t) {
    let c = TIERS[Math.max(0, Math.min(3, t))];
    // phones (iOS Safari kills tabs early): smaller caches of tiles that are NOT on screen. Rendered
    // globe tiles are never evicted (Cesium only frees beyond-the-cache, unneeded tiles), so the view
    // is identical; moving back to an area just reloads more of it
    if (quality.device === "phone") c = { ...c, tiles: Math.round(c.tiles * PHONE_CACHE), src: Math.round(c.src * PHONE_CACHE), grids: Math.round(c.grids * 0.75) };
    this.tier = c;
    const g = this.globe, p = this.provider;
    g.maximumScreenSpaceError = c.sse;
    g.tileCacheSize = c.tiles;
    p.maxLevel = c.maxLevel;
    p.zCap = c.zCap;
    p.gridCap = c.grids;
    this.worker.postMessage({ t: "cfg", cache: c.src });
  }

  frame() {
    if ((++this.frameN & 7) === 0) this.provider.reprioritise(this.globe._surface);
    this.clampCamera();
  }

  /** keeps app-driven cameras (follow / chase / orbit / transitions) out of the mountains */
  clampCamera() {
    const cam = this.scene.camera;
    const c = cam.positionCartographic;
    if (!c || c.height > 9000) return;
    const lat = c.latitude * 57.29577951308232, lon = c.longitude * 57.29577951308232;
    const g = this.provider.sample(lat, lon);
    if (g === undefined) return;
    const dh = g + CAM_CLEARANCE - c.height;
    if (dh <= 0) return;
    const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, scratchUp);
    const local = Cesium.Matrix4.multiplyByPointAsVector(cam.inverseTransform, up, scratchLocal);
    Cesium.Cartesian3.normalize(local, local);
    Cesium.Cartesian3.add(cam.position, Cesium.Cartesian3.multiplyByScalar(local, dh, local), cam.position);
  }

  info() {
    const id = Math.random();
    const p = new Promise(res => { this.statsWait.set(id, res); setTimeout(() => res(null), 2000); });
    this.worker.postMessage({ t: "stats", id });
    return p.then(w => {
      const s = this.globe._surface;
      let tiles = 0, verts = 0, bytes = 0;
      for (let t = s?._tileReplacementQueue?.head; t; t = t.replacementNext) {
        const m = t.data?.mesh;
        if (!m) continue;
        tiles++;
        verts += m.vertices.length / (m.encoding?.stride || 1);
        bytes += m.vertices.byteLength + m.indices.byteLength;
      }
      return {
        tier: quality.level, sse: this.globe.maximumScreenSpaceError, provider: this.provider.info(), worker: w,
        globeTiles: tiles, globeVerts: Math.round(verts), meshMB: +(bytes / 1048576).toFixed(1),
        rendered: s?._tilesToRender?.length ?? null, reliefOk: this.relief.ok,
      };
    });
  }
}

const scratchUp = new Cesium.Cartesian3(), scratchLocal = new Cesium.Cartesian3();

/** adds a reference to every cached imagery tile of every layer for `ms` (see the provider swap) */
function holdImagery(viewer, ms) {
  const held = [];
  try {
    const layers = viewer.imageryLayers;
    for (let i = 0; i < layers.length; i++) {
      const cache = layers.get(i)?._imageryCache;
      if (!cache) continue;
      for (const k in cache) {
        const im = cache[k];
        if (im?.addReference && im.referenceCount > 0) { im.addReference(); held.push(im); }
      }
    }
  } catch (e) { console.warn("[terrain] imagery hold", e); }
  setTimeout(() => { for (const im of held) { try { im.releaseReference(); } catch { /* layer gone */ } } }, ms);
}

let resolveReady;
const ready = new Promise(res => { resolveReady = res; });
let sys = null;

function makeApi() {
  return {
    ready,
    get active() { return !!sys; },
    sampleHeight(lat, lon) { return sys ? sys.provider.sample(lat, lon) : undefined; },
    sampleHeights(cartos, level) {
      if (!sys) return Promise.resolve(cartos.map(c => { c.height = 0; return c; }));
      return sys.provider.sampleHeights(cartos, level);
    },
    onTile(fn) {
      if (!sys) return () => {};
      sys.provider.listeners.add(fn);
      return () => sys.provider.listeners.delete(fn);
    },
    info() { return sys ? sys.info() : Promise.resolve({ active: false }); },
    get provider() { return sys?.provider; },
    get relief() { return sys?.relief; },
  };
}

let tries = 0;
function install() {
  if (window.__terrain) return; // HMR / double import guard
  const r = window.__radar;
  if (!r?.viewer || !r.ctx?.heights?.field) {
    if (++tries < 2000) setTimeout(install, 100);
    return;
  }
  let off = false;
  try { off = localStorage.getItem("terrain") === "off"; } catch { /* storage blocked */ }
  window.__terrain = makeApi();
  if (off) { resolveReady(false); return; }
  try {
    sys = new TerrainSystem(r);
    resolveReady(true);
  } catch (e) {
    console.error("[terrain] install failed", e);
    sys = null;
    resolveReady(false);
  }
}
if (typeof window !== "undefined") install();
