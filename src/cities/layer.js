// Global 3D city layer: streams OpenFreeMap (OpenMapTiles schema) z14 vector tiles around the
// camera, builds building massing off the main thread (worker.js / build.js) and draws every tile as
// a handful of DrawCommands of one shared shader program (shaders.js) from a custom primitive.
//
//   selection   every ~300 ms: z14 tiles within range of the camera (range / count / memory scale
//               with the quality tier), in the view frustum or very close, nearest first; no new
//               requests while the camera is in a fast transition
//   streaming   1-2 module workers (fetch + decode + build, transferable buffers), bounded in flight,
//               failures back off (and the whole layer pauses if the service is unreachable)
//   GPU         one vertex + one index buffer per tile, 16-bit index chunks (one VertexArray each),
//               a small float texture per tile with per-building ground / sink / height / zone;
//               uploads stream at ~2 MB per frame (no hitch when a dense tile arrives)
//   LOD         buildings are stored largest first: a far tile draws only the index prefix of the
//               sizes that are still >= ~1 px, the shader fades sizes out before they are cut
//   fades       tiles dissolve in (staggered per building), out when dropped; the whole layer fades
//               with camera height; exclusion zones (zones.js) fade their buildings out
//   ground      ground.js (flat ellipsoid = 0, else per-tile terrain lattice), re-grounded on change
//   shadows     high / ultra: receive on every tile, cast on the tiles inside the shadow range
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";
import { D2R, R2D, clamp, smoothstep } from "../core/geo.js";
import { VS, FS, ATTR } from "./shaders.js";
import { SIZES, STRIDE, tileCenter } from "./tiles.js";
import { Ground, gridAt } from "./ground.js";
import { Zones } from "./zones.js";

const Z = 14;
const UPLOAD_BYTES = 2 * 1048576; // GPU upload budget per frame
const TILEJSON = "https://tiles.openfreemap.org/planet";

/** per quality tier: max camera height above ground, load range (m), resident tiles, GPU budget,
 *  workers, LOD (min size in px), shadows, fog */
const TIERS = [
  { maxH: 3500, range: 4000, tiles: 20, mb: 100, workers: 1, minPx: 2.3, shadows: false, fog: false, cast: 0 },
  { maxH: 6000, range: 6000, tiles: 36, mb: 200, workers: 1, minPx: 1.8, shadows: false, fog: true, cast: 0 },
  { maxH: 8000, range: 8500, tiles: 60, mb: 340, workers: 2, minPx: 1.4, shadows: true, fog: true, cast: 1200 },
  { maxH: 10000, range: 11000, tiles: 90, mb: 520, workers: 2, minPx: 1.05, shadows: true, fog: true, cast: 2000 },
];

/** phones: a smaller GPU budget for tiles kept beyond the wanted set (eviction only ever drops
 *  unwanted, faded-out tiles, so what is on screen is unchanged) */
const tierCfg = t => (quality.device === "phone" ? { ...TIERS[t], mb: Math.round(TIERS[t].mb * 0.6) } : TIERS[t]);

const sC3 = new Cesium.Cartesian3();
const sSphere = new Cesium.BoundingSphere();

export class CityLayer {
  constructor(radar) {
    this.R = radar;
    this.viewer = radar.viewer;
    this.scene = this.viewer.scene;
    this.ctx = radar.ctx;
    this.show = true;
    this.tiles = new Map(); // key -> tile
    this.pending = new Map(); // job id -> tile
    this.uploadQ = [];
    this.workers = [];
    this.jobSeq = 0;
    this.template = null;
    this.notFound = 0;
    this.tilejsonState = "idle";
    this.failStreak = 0;
    this.pauseUntil = 0;
    this.lastSelect = 0;
    this.camSpeed = 0;
    this.globalFade = 0;
    this.globalTarget = 0;
    this.tier = quality.tier;
    this.cfg = tierCfg(this.tier);
    this.ground = new Ground(this.viewer, this.ctx);
    this.groundVersion = this.ground.version;
    this.zones = new Zones(radar);
    this.zoneVersion = -1;
    this.gpuBytes = 0;
    this.stats = { built: 0, empty: 0, failed: 0, buildMs: 0, netMs: 0, uploadMs: 0, maxUploadMs: 0, frameMs: 0, drawn: 0, drawnTiles: 0, tris: 0 };
    this.night = 0;
    this.lod = new Cesium.Cartesian4(900, 1.2, 8000, 9000);
    this.skyZ = new Cesium.Cartesian3(0.3, 0.5, 0.82);
    this.skyH = new Cesium.Cartesian3(0.72, 0.8, 0.88);
    this.amb = new Cesium.Cartesian3(0.4, 0.44, 0.5);
    this.sunTint = new Cesium.Cartesian3(0.42, 0.42, 0.42);
    this.fogOn = 1;
    this.sp = null;
    this.rs = null;
    this.credit = new Cesium.Credit('Buildings: <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">© OpenMapTiles</a> <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>', false);
    this.lastT = performance.now();
    this.offQ = quality.on(t => this.setTier(t));
    this.loadTileJson();
  }

  // ---------------------------------------------------------------- setup
  async loadTileJson() {
    if (this.tilejsonState === "loading") return;
    this.tilejsonState = "loading";
    const KEY = "cities.tilejson";
    try {
      const c = JSON.parse(localStorage.getItem(KEY) || "null");
      if (c && c.url && Date.now() - c.t < 12 * 3600e3) { this.template = c.url; this.tilejsonState = "ok"; return; }
    } catch { /* storage blocked */ }
    try {
      const r = await fetch(TILEJSON, { mode: "cors", credentials: "omit" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const url = j?.tiles?.[0];
      if (!url || !/\{z\}/.test(url)) throw new Error("no tile url");
      this.template = url;
      this.tilejsonState = "ok";
      try { localStorage.setItem(KEY, JSON.stringify({ url, t: Date.now() })); } catch { /* ignore */ }
    } catch (e) {
      this.tilejsonState = "failed";
      console.warn("[cities] OpenFreeMap unavailable, retrying later:", e.message);
      setTimeout(() => { this.tilejsonState = "idle"; this.loadTileJson(); }, 60000);
    }
  }

  setTier(t) {
    this.tier = t;
    this.cfg = tierCfg(t);
    // shadow flags / LOD / range follow on the next frames; extra workers simply stay idle
  }

  worker(k) {
    while (this.workers.length <= k) this.workers.push(null);
    if (!this.workers[k]) {
      const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      w.onmessage = e => this.onWorker(e.data);
      // a crashed / unloadable worker: fail its jobs (they retry with back-off) and start afresh
      w.onerror = e => { console.warn("[cities] worker error", e.message); this.resetWorker(k); };
      w.inflight = 0;
      this.workers[k] = w;
    }
    return this.workers[k];
  }

  resetWorker(k) {
    const w = this.workers[k];
    if (!w) return;
    try { w.terminate(); } catch { /* */ }
    this.workers[k] = null;
    for (const [id, t] of this.pending) {
      if (t.worker !== k) continue;
      this.pending.delete(id);
      this.onFail(t, "worker reset", false);
    }
  }

  onFail(t, msg, net) {
    t.state = "failed";
    t.jobId = 0;
    t.tries++;
    t.retryAt = performance.now() + Math.min(120000, 4000 * 2 ** t.tries);
    this.stats.failed++;
    if (net && ++this.failStreak >= 6) { this.pauseUntil = performance.now() + 60000; this.failStreak = 0; console.warn("[cities] tile service unreachable, pausing 60 s:", msg); }
  }

  ensureGL(context) {
    if (this.sp) return;
    // two variants: with the dithered-fade discard (tiles fading in / out, at the far edge, in an
    // animating exclusion zone) and without it (steady tiles keep the GPU's early depth test)
    this.sp = Cesium.ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: `#define CY_FADE
${FS}`, attributeLocations: ATTR });
    this.spSolid = Cesium.ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: FS, attributeLocations: ATTR });
    this.rs = Cesium.RenderState.fromCache({ depthTest: { enabled: true }, depthMask: true, cull: { enabled: true, face: Cesium.CullFace.BACK } });
  }

  // ---------------------------------------------------------------- per frame (Cesium primitive)
  update(frameState) {
    if (this._destroyed || !frameState.passes.render) return;
    const t0 = performance.now();
    try {
      // once per frame: streaming, fades, zones; every render call (other add-ons may render extra
      // views): LOD + commands for that call's camera
      if (frameState.frameNumber !== this.frameNo) { this.frameNo = frameState.frameNumber; this.tick(frameState, t0); }
      this.draw(frameState);
    } catch (e) {
      this.lastError = String(e?.message || e).slice(0, 200);
      if (!this._warned) { this._warned = true; console.warn("[cities] frame", e); }
    }
    const ms = performance.now() - t0;
    this.stats.frameMs = this.stats.frameMs * 0.95 + ms * 0.05;
  }

  tick(frameState, now) {
    const dt = Math.min(0.1, Math.max(1e-3, (now - this.lastT) / 1000));
    this.lastT = now;
    const context = frameState.context;
    this.ensureGL(context);
    const cam = this.scene.camera;
    const carto = cam.positionCartographic;
    const camH = carto.height - (this.groundUnderCam ?? 0);
    this.camH = camH;
    const cfg = this.cfg;

    // camera speed over 250 ms windows (transit = two fast windows in a row; a single jump is a
    // teleport / setView and must not hold the loading back)
    if (!this.spd) this.spd = { t: now, p: Cesium.Cartesian3.clone(cam.positionWC), v: 0 };
    else if (now - this.spd.t > 250) {
      const v = Cesium.Cartesian3.distance(cam.positionWC, this.spd.p) / ((now - this.spd.t) / 1000);
      this.camSpeed = Math.min(v, this.spd.v);
      this.spd.v = v; this.spd.t = now;
      Cesium.Cartesian3.clone(cam.positionWC, this.spd.p);
    }
    this.globalTarget = this.show && camH < cfg.maxH ? 1 : 0;
    this.globalFade = clamp(this.globalFade + Math.sign(this.globalTarget - this.globalFade) * dt / 0.9, 0, 1);
    if (now - this.lastSelect > 300) {
      this.lastSelect = now;
      this.groundUnderCam = this.ground.flat ? 0 : this.ground.heightAt(carto.latitude * R2D, carto.longitude * R2D, this.groundUnderCam);
      if (this.ground.poll() !== this.groundVersion) { this.groundVersion = this.ground.version; this.regroundAll(); }
      try { this.select(frameState, carto, camH, now); } catch (e) { this.lastError = `select: ${String(e?.message || e).slice(0, 160)}`; }
    }
    // exclusion zones
    this.zones.scan(now);
    this.zones.animate(dt);
    if (this.zones.version !== this.zoneVersion) { this.zoneVersion = this.zones.version; for (const t of this.tiles.values()) t.zonesDirty = true; }

    // GPU uploads: ~2 MB per frame (a dense tile streams in over a few frames, no hitch)
    let budget = UPLOAD_BYTES;
    while (budget > 0 && this.uploadQ.length) {
      const tile = this.uploadQ[0];
      if (tile.state !== "built" || !this.tiles.has(tile.key)) { this.uploadQ.shift(); continue; }
      try {
        budget -= this.uploadStep(tile, context, budget);
      } catch (e) {
        // never let one bad tile stall the queue (or the rest of the frame)
        this.uploadQ.shift();
        this.freeGPU(tile);
        tile.state = "empty"; tile.res = null; tile.up = null;
        this.lastError = `upload ${tile.key}: ${String(e?.message || e).slice(0, 160)}`;
        continue;
      }
      if (tile.state === "ready") this.uploadQ.shift();
    }
    // re-zone at most one tile per frame (point-in-polygon tests over its buildings)
    for (const t of this.tiles.values()) {
      if (!t.zonesDirty || t.state !== "ready") continue;
      try { this.applyZones(t); } catch (e) { t.zonesDirty = false; this.lastError = `zones: ${String(e?.message || e).slice(0, 160)}`; }
      break;
    }

    // per-tile fades (once per frame)
    for (const tile of this.tiles.values()) {
      const want = tile.want && tile.state === "ready" && tile.groundReady;
      tile.fade = clamp(tile.fade + (want ? dt / 1.1 : -dt / 0.6), 0, 1);
    }
    this.dtLast = dt;
    this.updateGlobals(frameState, camH);
    this.evict(now);
  }

  draw(frameState) {
    const cfg = this.cfg;
    const cam = frameState.camera;
    const env = this.ctx.env;
    const sm = this.scene.shadowMap;
    const shadowsOn = !!(cfg.shadows && sm?.enabled && sm.maximumDistance > 10);
    const smMax = shadowsOn ? sm.maximumDistance : 0;
    const darkness = sm?.enabled ? sm.darkness : 1 - 0.55 * (1 - (env?.night || 0));

    // draw
    let drawn = 0, tris = 0, drawnTiles = 0;
    const pxPerRad = this.lod.x, minPx = this.lod.y;
    if (frameState.creditDisplay && this.globalFade > 0 && this.anyVisible) frameState.creditDisplay.addCreditToNextFrame(this.credit);
    this.anyVisible = false;
    for (const tile of this.tiles.values()) {
      if (tile.state !== "ready" || tile.fade <= 0 || this.globalFade <= 0) continue;
      // zone visibility per slot
      const zv = tile.zoneVis;
      zv.x = 1; zv.y = 1; zv.z = 1; zv.w = 1;
      let steady = true;
      if (tile.slots) for (let s = 0; s < tile.slots.length; s++) {
        const zz = this.zones.list.get(tile.slots[s]);
        const v = 1 - (zz ? zz.alpha : 0);
        if (v > 0.001 && v < 0.999) steady = false;
        if (s === 0) zv.y = v; else if (s === 1) zv.z = v; else zv.w = v;
      }
      Cesium.Matrix4.multiplyByPoint(tile.inv, cam.positionWC, tile.camL);
      // LOD: the smallest size that can still be >= minPx anywhere on this tile
      const cl = tile.camL, h = tile.half;
      const dx = Math.max(Math.abs(cl.x) - h, 0), dy = Math.max(Math.abs(cl.y) - h, 0), dz = Math.max(cl.z - tile.ground0 - tile.maxH, 0);
      const dmin = Math.max(1, Math.hypot(dx, dy, dz));
      if (dmin > this.lod.w) continue;
      const sMin = (dmin * minPx) / pxPerRad;
      let k = 0;
      while (k < SIZES.length - 1 && SIZES[k] > sMin) k++;
      const P = tile.prefix[k];
      if (!P) continue;
      tile.fadeU = tile.fade * this.globalFade;
      // farthest point of the tile still before the far fade: no fragment of it needs the dither
      const dmax = Math.hypot(Math.abs(cl.x) + h, Math.abs(cl.y) + h, Math.max(Math.abs(cl.z - tile.ground0), tile.maxH));
      const program = steady && tile.fadeU >= 1 && dmax < this.lod.z ? this.spSolid : this.sp;
      // shadows: receive within range, cast only close in (cheap toggles)
      const receive = shadowsOn;
      const cast = !this.noCast && shadowsOn && dmin < Math.min(cfg.cast, smMax || 0);
      // Cesium only applies its normal-shading self shadow (back faces at the shadow darkness) to
      // commands that also cast: the shader compensates exactly there
      tile.shade.x = cast ? smMax : 0; tile.shade.y = darkness;
      for (const c of tile.cmds) {
        const n = Math.min(c.ic, P - c.i0);
        if (n <= 0) continue;
        const cmd = c.cmd;
        cmd.count = n - (n % 3);
        if (cmd.shaderProgram !== program) cmd.shaderProgram = program;
        if (cmd.castShadows !== cast) cmd.castShadows = cast;
        if (cmd.receiveShadows !== receive) cmd.receiveShadows = receive;
        frameState.commandList.push(cmd);
        drawn++; tris += cmd.count / 3;
      }
      drawnTiles++;
      this.anyVisible = true;
    }
    this.stats.drawn = drawn; this.stats.tris = tris; this.stats.drawnTiles = drawnTiles;
  }

  updateGlobals(frameState, camH) {
    const env = this.ctx.env;
    const cfg = this.cfg;
    const n = env ? env.night || 0 : 0;
    this.night = n;
    const fy = frameState.camera.frustum.fovy || 0.66;
    this.lod.x = (frameState.context.drawingBufferHeight || 900) / fy;
    this.lod.y = cfg.minPx;
    // the draw range eases (tier changes, climbs) so the far edge never jumps
    const Rt = this.range(camH);
    this.Rcur = this.Rcur ? this.Rcur + (Rt - this.Rcur) * Math.min(1, (this.dtLast || 0.016) * 1.2) : Rt;
    const R = this.Rcur;
    this.lod.z = R * 0.8; this.lod.w = R;
    this.fogOn = cfg.fog && frameState.fog?.enabled ? 1 : 0;
    // sky / ambient tones from the sun elevation (cheap stand-in for the sky dome)
    const el = env ? env.sunElev : 30;
    const day = smoothstep(-7, 14, el), gold = smoothstep(-5, 2, el) * (1 - smoothstep(4, 16, el));
    const mix3 = (out, a, b, t) => { out.x = a[0] + (b[0] - a[0]) * t; out.y = a[1] + (b[1] - a[1]) * t; out.z = a[2] + (b[2] - a[2]) * t; };
    mix3(this.skyZ, [0.018, 0.026, 0.05], [0.28, 0.48, 0.8], day);
    mix3(this.skyH, [0.05, 0.06, 0.1], [0.7, 0.78, 0.86], day);
    this.skyH.x += 0.32 * gold; this.skyH.y += 0.1 * gold; this.skyH.z -= 0.1 * gold;
    mix3(this.amb, [0.05, 0.058, 0.085], [0.52, 0.55, 0.6], day);
    this.amb.x += 0.06 * gold; this.amb.z -= 0.05 * gold;
    // low sun: warmer, slightly weaker direct light
    const low = 1 - smoothstep(2, 22, el);
    mix3(this.sunTint, [0.42, 0.42, 0.42], [0.44, 0.36, 0.27], low);
    // overcast (weather add-on): flatter, greyer sky light
    const ws = window.__weatherState;
    const G = ws ? clamp((ws.cloudCover || 0) / 100, 0, 1) * (1 - n) : 0;
    if (G > 0) {
      const grey = (v, k) => { const g = (v.x + v.y + v.z) / 3; v.x += (g - v.x) * k; v.y += (g - v.y) * k; v.z += (g - v.z) * k; };
      grey(this.amb, 0.6 * G); grey(this.skyZ, 0.75 * G); grey(this.skyH, 0.6 * G);
      const k = 1 - 0.18 * G;
      this.amb.x *= k; this.amb.y *= k; this.amb.z *= k;
    }
    // moonlight: keep roofs dark at night
    const mk = 1 - 0.55 * n;
    this.sunTint.x *= mk; this.sunTint.y *= mk; this.sunTint.z *= mk;
  }

  range(camH) { return Math.min(this.cfg.range, 4500 + Math.max(0, camH) * 2.6); }

  // ---------------------------------------------------------------- selection / streaming
  select(frameState, carto, camH, now) {
    const cfg = this.cfg;
    for (const t of this.tiles.values()) t.want = false;
    if (!this.show || camH > cfg.maxH * 1.05) { this.cancelUnwanted(now); return; }
    const lat = carto.latitude * R2D, lon = carto.longitude * R2D;
    const R = this.range(camH);
    const n = 2 ** Z;
    const fx = ((lon + 180) / 360) * n, fy = ((1 - Math.log(Math.tan(carto.latitude) + 1 / Math.cos(carto.latitude)) / Math.PI) / 2) * n;
    const tileM = (40075016.7 * Math.cos(carto.latitude)) / n;
    const rt = Math.ceil(R / tileM) + 1;
    const cam = this.scene.camera;
    const cv = cam.frustum.computeCullingVolume(cam.positionWC, cam.directionWC, cam.upWC);
    const kx = 111320 * Math.cos(carto.latitude), ky = 110574;
    const cands = [];
    const cx0 = Math.floor(fx), cy0 = Math.floor(fy);
    for (let j = cy0 - rt; j <= cy0 + rt; j++) {
      if (j < 0 || j >= n) continue;
      for (let i0 = cx0 - rt; i0 <= cx0 + rt; i0++) {
        const i = ((i0 % n) + n) % n;
        const c = tileCenter(Z, i, j);
        const half = tileM / 2;
        const ex = (lon - c.lon) * kx, ey = (lat - c.lat) * ky;
        const hd = Math.hypot(Math.max(Math.abs(ex) - half, 0), Math.max(Math.abs(ey) - half, 0));
        const d = Math.hypot(hd, Math.max(camH - 60, 0));
        if (d > R) continue;
        // frustum test on a sphere around the tile (buildings up to ~400 m)
        const ctr = Cesium.Cartesian3.fromDegrees(c.lon, c.lat, (this.groundUnderCam || 0) + 80, undefined, sC3);
        sSphere.center = ctr; sSphere.radius = half * 1.42 + 220;
        const vis = cv.computeVisibility(sSphere) !== Cesium.Intersect.OUTSIDE;
        if (!vis && hd > 900) continue;
        cands.push({ key: `${i}/${j}`, i, j, c, d, score: vis ? d : d * 2 + 1500 });
      }
    }
    cands.sort((a, b) => a.score - b.score);
    const keep = cands.slice(0, cfg.tiles);
    const transit = this.camSpeed > Math.max(2500, camH * 1.3);
    let inflight = this.pending.size;
    const maxInflight = cfg.workers * 3;
    for (const cd of keep) {
      let t = this.tiles.get(cd.key);
      if (!t) {
        t = this.newTile(cd.i, cd.j, cd.c);
        this.tiles.set(cd.key, t);
      }
      t.want = true;
      t.lastWanted = now;
      t.dist = cd.d;
      if ((t.state === "new" || (t.state === "failed" && now > t.retryAt)) && !transit && inflight < maxInflight && now > this.pauseUntil && this.template) {
        this.request(t);
        inflight++;
      }
    }
    this.cancelUnwanted(now);
  }

  newTile(i, j, c) {
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(c.lon, c.lat, 0));
    return {
      key: `${i}/${j}`, x: i, y: j, lat: c.lat, lon: c.lon, enu, inv: Cesium.Matrix4.inverseTransformation(enu, new Cesium.Matrix4()),
      state: "new", want: false, fade: 0, fadeU: 0, dist: 0, lastWanted: 0, retryAt: 0, tries: 0, jobId: 0, worker: -1,
      res: null, gpu: null, cmds: [], prefix: null, half: 1200, maxH: 0, ground0: 0, bytes: 0,
      camL: new Cesium.Cartesian3(), zoneVis: new Cesium.Cartesian4(1, 1, 1, 1), shade: new Cesium.Cartesian4(0, 0.45, 0.42, 0),
      slots: null, zonesDirty: true, groundReady: false, grid: null, groundVer: -1, data: null, tex: null,
    };
  }

  request(t) {
    const url = this.template.replace("{z}", Z).replace("{x}", t.x).replace("{y}", t.y);
    const id = ++this.jobSeq;
    // least-loaded worker among the tier's worker count
    let k = 0;
    for (let w = 1; w < this.cfg.workers; w++) if ((this.workers[w]?.inflight || 0) < (this.workers[k]?.inflight || 0)) k = w;
    const w = this.worker(k);
    w.inflight++;
    t.worker = k;
    t.jobId = id;
    t.state = "loading";
    t.reqT = performance.now();
    this.pending.set(id, t);
    w.postMessage({ t: "tile", id, url, z: Z, x: t.x, y: t.y });
  }

  cancelUnwanted(now) {
    for (const [id, t] of this.pending) {
      // watchdog: a job that never answers (stalled fetch) is cancelled and retried later
      if (now - t.reqT > 45000) {
        this.workers[t.worker]?.postMessage({ t: "cancel", id });
        if (this.workers[t.worker]) this.workers[t.worker].inflight--;
        this.pending.delete(id);
        this.onFail(t, "timeout", true);
        continue;
      }
      if (t.want || now - t.lastWanted < 1500) continue;
      this.workers[t.worker]?.postMessage({ t: "cancel", id });
      if (this.workers[t.worker]) this.workers[t.worker].inflight--;
      this.pending.delete(id);
      t.state = "new";
      t.jobId = 0;
    }
  }

  onWorker(m) {
    const t = this.pending.get(m.id);
    if (!t) return;
    this.pending.delete(m.id);
    if (this.workers[t.worker]) this.workers[t.worker].inflight--;
    if (t.jobId !== m.id || !this.tiles.has(t.key)) return;
    if (m.error) { this.onFail(t, m.error, !!m.net); return; }
    this.failStreak = 0;
    if (m.empty) {
      t.state = "empty"; this.stats.empty++;
      // the cached tile URL names a planet build that may since have been retired: many 404s in a
      // row -> fetch the TileJSON again and retry those tiles
      if (m.notFound && ++this.notFound >= 6) {
        this.notFound = 0;
        try { localStorage.removeItem("cities.tilejson"); } catch { /* */ }
        this.template = null; this.tilejsonState = "idle"; this.loadTileJson();
        for (const q of this.tiles.values()) if (q.state === "empty") q.state = "new";
      }
      return;
    }
    this.notFound = 0;
    const r = m.res;
    if (!r || !r.nv || !r.ni || !r.nb) { t.state = "empty"; this.stats.empty++; return; } // nothing drawable
    t.res = r;
    t.state = "built";
    t.half = r.half;
    t.maxH = r.maxH;
    t.prefix = r.prefix;
    t.meta = r.meta;
    t.nb = r.nb;
    t.stats = r.stats;
    this.stats.built++;
    this.stats.buildMs += r.stats.cpu || 0;
    this.stats.netMs += r.stats.net || 0;
    this.uploadQ.push(t);
    this.uploadQ.sort((a, b) => a.dist - b.dist);
    this.groundTile(t);
  }

  // ---------------------------------------------------------------- ground
  async groundTile(t) {
    const ver = this.ground.version;
    t.groundVer = ver;
    if (this.ground.flat) { t.grid = null; t.groundReady = true; if (t.data) this.fillData(t); return; }
    try {
      const g = await this.ground.sampleTile(t);
      if (t.groundVer !== ver || !this.tiles.has(t.key)) return;
      t.grid = g;
    } catch (e) {
      console.warn("[cities] ground sampling failed:", e?.message || e);
      t.grid = null;
    }
    t.groundReady = true;
    if (t.data) this.fillData(t);
  }

  regroundAll() {
    for (const t of this.tiles.values()) if (t.state === "ready" || t.state === "built") this.groundTile(t);
  }

  // ---------------------------------------------------------------- GPU
  /** upload up to `budget` bytes of a built tile; finalises it (texture, vertex arrays, commands) when complete */
  uploadStep(t, context, budget) {
    const tu = performance.now();
    const r = t.res;
    if (!t.up) {
      const vb = Cesium.Buffer.createVertexBuffer({ context, sizeInBytes: r.verts.byteLength, usage: Cesium.BufferUsage.STATIC_DRAW });
      const ib = Cesium.Buffer.createIndexBuffer({ context, sizeInBytes: Math.max(2, r.idx.byteLength), usage: Cesium.BufferUsage.STATIC_DRAW, indexDatatype: Cesium.IndexDatatype.UNSIGNED_SHORT });
      vb.vertexArrayDestroyable = false; ib.vertexArrayDestroyable = false;
      t.up = { vb, ib, v: 0, i: 0, ms: 0 };
      t.gpu = { vb, ib, vas: [] }; // freed with the tile even if it never finishes
    }
    const up = t.up;
    let used = 0;
    const vTot = r.verts.byteLength, iTot = r.idx.byteLength;
    if (up.v < vTot) {
      const n = Math.min(vTot - up.v, budget);
      up.vb.copyFromArrayView(new Uint8Array(r.verts, up.v, n), up.v);
      up.v += n; used += n;
    }
    if (up.v >= vTot && up.i < iTot && used < budget) {
      const n = Math.min(iTot - up.i, Math.max(2, budget - used)) & ~1;
      up.ib.copyFromArrayView(new Uint8Array(r.idx.buffer, r.idx.byteOffset + up.i, n), up.i);
      up.i += n; used += n;
    }
    up.ms += performance.now() - tu;
    if (up.v < vTot || up.i < iTot) { this.stats.maxStepMs = Math.max(this.stats.maxStepMs || 0, performance.now() - tu); return Math.max(used, 1); }
    this.finalizeUpload(t, context);
    this.stats.maxStepMs = Math.max(this.stats.maxStepMs || 0, performance.now() - tu);
    return used + 4096 * (r.nb >> 8);
  }

  finalizeUpload(t, context) {
    const tu = performance.now();
    const r = t.res;
    const { vb, ib } = t.up;
    const rows = Math.max(1, Math.ceil(r.nb / 256));
    t.data = new Float32Array(512 * rows * 4);
    t.rows = rows;
    t.tex = new Cesium.Texture({
      context, width: 512, height: rows, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.FLOAT,
      source: { width: 512, height: rows, arrayBufferView: t.data }, sampler: Cesium.Sampler.NEAREST, flipY: false,
    });
    const S = Cesium.ComponentDatatype;
    const vas = [], cmds = [];
    // bounding sphere: tile square x building heights (ground from the lattice when known)
    const g0 = t.grid ? mean(t.grid) : 0;
    t.ground0 = g0;
    const ctrL = Cesium.Cartesian3.fromElements(0, 0, g0 + t.maxH / 2, sC3);
    const ctr = Cesium.Matrix4.multiplyByPoint(t.enu, ctrL, new Cesium.Cartesian3());
    t.sphere = new Cesium.BoundingSphere(ctr, Math.hypot(t.half * 1.42, t.maxH / 2 + 20));
    const uniforms = this.uniformMap(t);
    for (const [v0, vc, i0, ic] of r.chunks) {
      const off = v0 * STRIDE;
      const va = new Cesium.VertexArray({
        context,
        attributes: [
          { index: ATTR.a_pos, vertexBuffer: vb, componentsPerAttribute: 4, componentDatatype: S.SHORT, normalize: false, offsetInBytes: off, strideInBytes: STRIDE },
          { index: ATTR.a_nrm, vertexBuffer: vb, componentsPerAttribute: 4, componentDatatype: S.BYTE, normalize: true, offsetInBytes: off + 8, strideInBytes: STRIDE },
          { index: ATTR.a_col, vertexBuffer: vb, componentsPerAttribute: 4, componentDatatype: S.UNSIGNED_BYTE, normalize: true, offsetInBytes: off + 12, strideInBytes: STRIDE },
          { index: ATTR.a_bi, vertexBuffer: vb, componentsPerAttribute: 1, componentDatatype: S.UNSIGNED_SHORT, normalize: false, offsetInBytes: off + 16, strideInBytes: STRIDE },
          { index: ATTR.a_sf, vertexBuffer: vb, componentsPerAttribute: 2, componentDatatype: S.UNSIGNED_BYTE, normalize: false, offsetInBytes: off + 18, strideInBytes: STRIDE },
        ],
        indexBuffer: ib,
      });
      vas.push(va);
      const cmd = new Cesium.DrawCommand({
        vertexArray: va, shaderProgram: this.sp, renderState: this.rs, uniformMap: uniforms, owner: this,
        primitiveType: Cesium.PrimitiveType.TRIANGLES, pass: Cesium.Pass.OPAQUE, modelMatrix: t.enu,
        boundingVolume: t.sphere, cull: true, offset: i0, count: ic, castShadows: false, receiveShadows: false,
      });
      cmds.push({ cmd, i0, ic });
    }
    t.gpu = { vb, ib, vas };
    t.cmds = cmds;
    const upMs = t.up.ms;
    t.up = null;
    t.bytes = r.verts.byteLength + r.idx.byteLength + t.data.byteLength;
    this.gpuBytes += t.bytes;
    t.res = null; // geometry now lives on the GPU only
    t.state = "ready";
    t.zonesDirty = true;
    this.fillData(t);
    const ms = performance.now() - tu + upMs;
    this.stats.uploadMs += ms;
  }

  uniformMap(t) {
    const self = this;
    return {
      u_data: () => t.tex,
      u_zoneVis: () => t.zoneVis,
      u_fade: () => t.fadeU,
      u_camL: () => t.camL,
      u_lod: () => self.lod,
      u_night: () => self.night,
      u_skyZ: () => self.skyZ,
      u_skyH: () => self.skyH,
      u_amb: () => self.amb,
      u_sunTint: () => self.sunTint,
      u_shade: () => t.shade,
      u_fogOn: () => self.fogOn,
    };
  }

  /** per-building texels: [ground, sink, height, radius + 256 * zone slot] [label x, label y, 0, 0] */
  fillData(t) {
    if (!t.data || !t.meta) return;
    const d = t.data, m = t.meta, nb = t.nb, g = t.grid, zs = t.zoneOf;
    for (let i = 0; i < nb; i++) {
      const k = i * 8, q = i * 8;
      let ground = 0, sink = 0.5;
      if (g) {
        const lx = m[q], ly = m[q + 1];
        ground = gridAt(g, t.half, lx, ly);
        const lo = Math.min(gridAt(g, t.half, m[q + 2], m[q + 3]), gridAt(g, t.half, m[q + 4], m[q + 3]), gridAt(g, t.half, m[q + 2], m[q + 5]), gridAt(g, t.half, m[q + 4], m[q + 5]), ground);
        sink = ground - lo + 0.6;
      }
      d[k] = ground; d[k + 1] = sink; d[k + 2] = m[q + 6]; d[k + 3] = Math.min(255, m[q + 7]) + 256 * (zs ? zs[i] : 0);
      d[k + 4] = m[q]; d[k + 5] = m[q + 1]; d[k + 6] = 0; d[k + 7] = 0;
    }
    if (g) {
      // re-centre the culling sphere on the real ground (terrain arrived after the upload)
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < g.length; i++) { if (g[i] < lo) lo = g[i]; if (g[i] > hi) hi = g[i]; }
      t.ground0 = mean(g);
      if (t.sphere) {
        Cesium.Matrix4.multiplyByPoint(t.enu, Cesium.Cartesian3.fromElements(0, 0, (lo + hi) / 2 + t.maxH / 2, sC3), t.sphere.center);
        t.sphere.radius = Math.hypot(t.half * 1.42, (hi - lo) / 2 + t.maxH / 2 + 20);
      }
    }
    t.tex?.copyFrom({ source: { width: 512, height: t.rows, arrayBufferView: d } });
  }

  /** assign each building to (at most) one exclusion zone slot overlapping this tile */
  applyZones(t) {
    t.zonesDirty = false;
    const half = t.half;
    const dLat = half / 110574, dLon = half / (111320 * Math.cos(t.lat * D2R));
    const bb = [t.lat - dLat, t.lon - dLon, t.lat + dLat, t.lon + dLon];
    const zs = this.zones.overlapping(bb).slice(0, 3);
    const slots = zs.map(z => z.id);
    const same = t.slots && t.slots.length === slots.length && t.slots.every((s, i) => s === slots[i]);
    if (same && t.zoneOf) return;
    t.slots = slots.length ? slots : null;
    if (!slots.length) { if (t.zoneOf) { t.zoneOf = null; this.fillData(t); } return; }
    const m = t.meta, nb = t.nb;
    const zo = new Uint8Array(nb);
    const ky = 110574, kx = 111320 * Math.cos(t.lat * D2R);
    for (let i = 0; i < nb; i++) {
      const lat = t.lat + m[i * 8 + 1] / ky, lon = t.lon + m[i * 8] / kx;
      for (let s = 0; s < zs.length; s++) {
        const q = zs[s].bbox;
        if (lat < q[0] || lat > q[2] || lon < q[1] || lon > q[3]) continue;
        if (zs[s].test(lat, lon)) { zo[i] = s + 1; break; }
      }
    }
    t.zoneOf = zo;
    this.fillData(t);
  }

  // ---------------------------------------------------------------- eviction
  evict(now) {
    if (now - (this.lastEvict || 0) < 500) return;
    this.lastEvict = now;
    const cfg = this.cfg;
    const budget = cfg.mb * 1048576;
    const resident = [...this.tiles.values()];
    const old = resident.filter(t => !t.want && t.fade <= 0 && t.state !== "loading");
    // drop long-unwanted tiles (and records of empty / failed ones far away)
    for (const t of old) if (now - t.lastWanted > 30000) this.drop(t);
    if (this.gpuBytes <= budget && this.tiles.size <= cfg.tiles * 1.6) return;
    old.sort((a, b) => a.lastWanted - b.lastWanted || b.dist - a.dist);
    for (const t of old) {
      if (this.gpuBytes <= budget * 0.9 && this.tiles.size <= cfg.tiles * 1.3) break;
      this.drop(t);
    }
  }

  drop(t) {
    if (t.jobId && this.pending.has(t.jobId)) {
      this.workers[t.worker]?.postMessage({ t: "cancel", id: t.jobId });
      if (this.workers[t.worker]) this.workers[t.worker].inflight--;
      this.pending.delete(t.jobId);
    }
    this.freeGPU(t);
    this.tiles.delete(t.key);
  }

  freeGPU(t) {
    if (t.gpu) {
      for (const va of t.gpu.vas) { try { va.destroy(); } catch { /* */ } }
      try { t.gpu.vb.destroy(); } catch { /* */ }
      try { t.gpu.ib.destroy(); } catch { /* */ }
      t.gpu = null;
    }
    if (t.tex) { try { t.tex.destroy(); } catch { /* */ } t.tex = null; }
    this.gpuBytes -= t.bytes || 0;
    t.bytes = 0;
    t.cmds = [];
    t.data = null;
  }

  // ---------------------------------------------------------------- diagnostics
  get info() {
    const by = {};
    for (const t of this.tiles.values()) by[t.state] = (by[t.state] || 0) + 1;
    const n = this.stats.built || 1;
    return {
      tier: this.tier, tiles: this.tiles.size, states: by, pending: this.pending.size, uploadQ: this.uploadQ.length,
      gpuMB: +(this.gpuBytes / 1048576).toFixed(1), drawnTiles: this.stats.drawnTiles, cmds: this.stats.drawn, tris: Math.round(this.stats.tris),
      avgBuildMs: Math.round(this.stats.buildMs / n), avgNetMs: Math.round(this.stats.netMs / n), avgUploadMs: +(this.stats.uploadMs / n).toFixed(2), maxUploadFrameMs: +(this.stats.maxStepMs || 0).toFixed(2),
      frameMs: +this.stats.frameMs.toFixed(3), fade: +this.globalFade.toFixed(2), zones: [...this.zones.list.values()].map(z => `${z.id}@${z.alpha.toFixed(2)}`),
      lastError: this.lastError || null, template: this.tilejsonState, camSpeed: Math.round(this.camSpeed), ground: this.ground.sig, camH: Math.round(this.camH), gUnder: Math.round(this.groundUnderCam || 0), cam: (c => [+(c.latitude * R2D).toFixed(4), +(c.longitude * R2D).toFixed(4), Math.round(c.height)])(this.scene.camera.positionCartographic),
    };
  }

  isDestroyed() { return !!this._destroyed; }
  destroy() {
    this._destroyed = true;
    this.offQ?.();
    for (const t of this.tiles.values()) this.freeGPU(t);
    this.tiles.clear();
    for (const w of this.workers) w?.terminate();
    this.workers = [];
    return Cesium.destroyObject(this);
  }
}

function mean(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
