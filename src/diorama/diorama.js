// Diorama mode: turns the focused airport into a live miniature seen through a hole in the clouds.
// Owns: the painted map (imagery layers), extruded area buildings, airport recolouring, the
// post-processing (clouds / water / grade / tilt-shift) and the tabletop camera with its limits.
import * as Cesium from "cesium";
import { D2R, clamp, smoothstep, dist, sunElevation } from "../core/geo.js";
import { areaBox, areaFrame, fetchArea, prepareArea } from "./areaData.js";
import { DioramaImagery, registerArea, dropArea, waterMaskCanvas } from "./painter.js";
import { DioramaBuildings } from "./buildings.js";
import { DioramaPost } from "./post.js";
import { AirportRecolor } from "./recolor.js";
import { AIRPORT_PALETTE } from "../airport/palette.js";
import { dropStaleCommands } from "../airport/staleCommands.js";

const CACHE_N = 2; // prepared diorama bundles kept (current + previous airport)
const RELEASE_H = 150000; // camera height (m) above which the diorama off drops its cached bundles
const AIR_FOG = 0.15; // fog "optical depth" at the camera height while the diorama is on (see clearAir)
const FOV = 34; // narrow lens = miniature look
const PITCH = -57;

export class Diorama {
  constructor(radar, ui) {
    this.radar = radar;
    this.viewer = radar.viewer;
    this.ctx = radar.ctx;
    this.ui = ui;
    this.on = false;
    this.ap = null; // airport currently shown
    this.cur = null; // {ap, R, half, center, centerWC, enu, area, layers, buildings, mask}
    this.cache = new Map(); // icao -> prepared area bundle (kept for quick revisits)
    this.recolor = new AirportRecolor();
    this.post = null;
    this.strength = 0; // animated 0..1
    this.target = 0;
    this.holeK = 3; // hole radius multiplier (animated: clouds roll in)
    this.fovEase = 0;
    this.lastSlow = 0;
    this.t0 = performance.now();
    this.saved = null;
    this.flyPending = false;
    this._onPre = () => { try { this.frame(); } catch (e) { if (!this._warned) { this._warned = true; console.warn("[diorama] frame", e); } } };
    this.viewer.scene.preRender.addEventListener(this._onPre);
    // compile the post-process programs during idle time (core/prewarm.js); never fatal
    setTimeout(() => {
      try { window.__prewarm?.register?.("diorama-post", h => this.prewarmPost(h)); } catch (e) { console.warn("[diorama] prewarm", e); }
    }, 0);
  }

  // ------------------------------------------------------------------ public
  toggle() { return this.on ? this.exit() : this.enter(); }

  enter(apArg) {
    const ap = apArg || this.pickAirport();
    if (!ap) { this.ui.toast("Fly to an airport first — the diorama builds around it"); return false; }
    if (!this.post) this.post = new DioramaPost(this.viewer);
    this.prewarming = false; // entered while the post stages were pre-warming: take over now
    if (!this.on) {
      const scene = this.viewer.scene, sscc = scene.screenSpaceCameraController;
      this.saved = { maxZoom: sscc.maximumZoomDistance };
      this.clearAir(true);
    }
    this.weatherClouds(false);
    this.airportPalette(true);
    this.on = true;
    this.target = 1;
    this.post.setEnabled(true);
    this.ui.setOn(true);
    this.show(ap, true);
    this.fovEase = 1;
    return true;
  }

  exit() {
    if (!this.on) return false;
    this.on = false;
    this.target = 0;
    this.ui.setOn(false);
    this.ui.plate(null);
    this.airportPalette(false);
    const scene = this.viewer.scene;
    // the clear air stays until the painted layers are torn down (frame()): restoring it while the
    // diorama imagery is still attached would only compile a second set of (hazy) globe variants
    if (this.saved) scene.screenSpaceCameraController.maximumZoomDistance = this.saved.maxZoom;
    this.weatherClouds(true);
    this.fovEase = -1; // the lens widens back to 60° smoothly; the camera stays where it is
    return true;
  }

  /** Crisp, haze-free tabletop air WITHOUT toggling scene.fog.enabled / globe.showGroundAtmosphere:
   *  each of those flips makes Cesium build new globe + model shader variants (~4 s of blocking
   *  shader links on enter and again on exit). Instead fog stays on but invisible
   *  (visualDensityScalar 0, no LOD penalty), and its density is raised just enough that every
   *  tile around the diorama counts as a "fog" tile - fog tiles skip the ground-atmosphere
   *  haze/exposure branch, so the painted map keeps its raw colours. Uniforms only: no recompiles. */
  clearAir(on) {
    const fog = this.viewer.scene.fog;
    if (on) {
      if (!this.air) this.air = { scalar: fog.visualDensityScalar, sse: fog.screenSpaceErrorFactor, density: fog.density, written: NaN };
      this.applyAir();
    } else if (this.air) {
      const a = this.air;
      if (fog.density === a.written) fog.density = a.density;
      fog.visualDensityScalar = a.scalar;
      fog.screenSpaceErrorFactor = a.sse;
      this.air = null;
    }
  }

  /** per frame (preRender, after the weather add-on's preUpdate fog writes) */
  applyAir() {
    const a = this.air;
    if (!a) return;
    const scene = this.viewer.scene, fog = scene.fog, cam = scene.camera;
    if (fog.density !== a.written) a.density = fog.density; // someone else (weather mood) set a new base
    // Cesium's effective density = density * heightScalar * (h / maxHeight)^-falloff * (1 - |view.up|);
    // a tile is a fog tile when (distance * effective)^2 > 1e-3. Aim for distance*effective ~ AIR_FOG
    // at the camera height (nearest tiles), i.e. comfortably above the threshold everywhere visible.
    const h = Math.max(cam.positionCartographic?.height ?? 20000, 150);
    const up = Cesium.Cartesian3.normalize(cam.positionWC, scratchA);
    const tilt = Math.max(1 - Math.abs(Cesium.Cartesian3.dot(cam.directionWC, up)), 0.01);
    const shape = fog.heightScalar * Math.pow(Math.max(h / fog.maxHeight, 1e-4), -Math.max(fog.heightFalloff, 0)) * tilt;
    a.written = fog.density = Math.max(a.density, AIR_FOG / (h * shape));
    fog.visualDensityScalar = 0;
    fog.screenSpaceErrorFactor = 0;
  }

  /** compiles the diorama post-process programs ahead of time (window.__prewarm, see core/prewarm.js):
   *  the stages run one invisible frame at strength 0, then are disabled; the programs stay cached */
  async prewarmPost(h) {
    if (this.on || this.post) return;
    this.post = new DioramaPost(this.viewer);
    this.post.state.strength = 0;
    this.prewarming = true;
    this.post.setEnabled(true);
    try {
      await h.frames(2);
      await h.whenWarm(8000);
      await h.frames(2);
    } finally {
      this.prewarming = false;
      if (!this.on) this.post.setEnabled(false);
    }
  }

  /** warm miniature palette for the airport scenes (airport palette API; appearance remap fallback) */
  airportPalette(on) {
    const mgr = this.ctx.apMgr;
    this.paletteApi = typeof mgr?.setPalette === "function";
    if (!this.paletteApi) { if (!on) this.recolor.restore(); return; }
    try { mgr.setPalette(on ? AIRPORT_PALETTE : null); } catch (e) { console.warn("[diorama] palette", e); }
  }

  /** the weather add-on's real-scale 3D clouds (volumetric stage / billboard decks) would sit between
   *  the tabletop camera and the model: hide them meanwhile. The diorama draws its own cloud ring and
   *  a miniature version of the live weather over the table instead (weather.js, driven by
   *  window.__weatherState) */
  weatherClouds(restore) {
    const sys = window.__weather?.sys;
    if (!sys?.clouds?.setEnabled) return;
    try {
      if (restore) sys.clouds.setEnabled(!!(sys.prefs?.fx && sys.prefs?.clouds));
      else sys.clouds.setEnabled(false);
    } catch { /* weather add-on changed: ignore */ }
  }

  /** 0..1 cloudiness from the weather add-on (if any) -> denser / thinner deck around the hole */
  weatherCover() {
    const wx = window.__weather?.sys?.wx;
    let c = 0.5;
    for (const l of wx?.layers || []) {
      let v = Number(l?.cover ?? l?.amount ?? l?.coverage);
      if (!Number.isFinite(v)) continue;
      if (v > 1) v /= 100;
      c = Math.max(c, 0.35 + v * 0.45);
    }
    return clamp(c, 0.35, 0.8);
  }

  // ------------------------------------------------------------------ airport switching
  pickAirport() {
    const st = this.radar.state;
    if (st.focusAirport) return st.focusAirport;
    const fp = this.ctx.apMgr?.focusPoint;
    if (!fp || !this.ctx.airports) return null;
    return this.ctx.airports.nearest(fp.lat, fp.lon, 120000, 2)?.ap || this.ctx.airports.nearest(fp.lat, fp.lon, 60000, 1)?.ap || null;
  }

  show(ap, fly) {
    if (this.ap !== ap || !this.cur) {
      this.teardownCurrent();
      this.ap = ap;
      this.holeK = 2.6;
      this.cur = this.bundleFor(ap);
      this.attach(this.cur);
    }
    if (fly) this.tabletop(3.0);
  }

  bundleFor(ap) {
    const hit = this.cache.get(ap.icao);
    if (hit) return hit;
    const { R, half, center } = areaFrame(ap);
    const centerWC = Cesium.Cartesian3.fromDegrees(center.lon, center.lat, 0);
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(centerWC);
    const b = { ap, R, half, center, centerWC, enu, area: null, areaId: 0, layers: [], buildings: null, mask: null, status: "loading" };
    // placeholder map right away (base land + airfield grass), real OSM area when it arrives
    this.setArea(b, prepareArea(null, ap, center, half));
    this.cache.set(ap.icao, b);
    // the current airport + the previous one stay warm (prepared area + paint-worker copy); older
    // ones are rebuilt from the server's cached area on a revisit
    while (this.cache.size > CACHE_N) {
      const [k, old] = this.cache.entries().next().value;
      if (old === this.cur) break;
      this.disposeBundle(old);
      this.cache.delete(k);
    }
    fetchArea(ap.icao, areaBox(center.lat, center.lon, half)).then(raw => {
      if (this.cache.get(ap.icao) !== b) return; // evicted meanwhile: never re-register it with the worker
      if (!raw) { b.status = "nodata"; this.ui.plateStatus(b, this.on && this.cur === b); return; }
      const t = performance.now();
      this.setArea(b, prepareArea(raw, ap, center, half));
      b.timing = { prepare: Math.round(performance.now() - t) };
      b.status = "ready";
      if (this.cur === b) { this.detach(b); this.attach(b); }
    });
    return b;
  }

  /** installs a prepared area; the paint worker gets a copy (Path2D caches, ~10 MB at a hub) only
   *  while the bundle is shown (see attach / teardownCurrent) */
  setArea(b, area) {
    if (b.areaId) dropArea(b.areaId);
    b.area = area;
    b.areaId = 0;
    b.mask = null;
    if (this.cur === b) { b.areaId = registerArea(area); this.ensureMask(b); }
  }

  /** the blurred water mask (a 2048² canvas, ~16 MB): painted by the worker for the shown bundle
   *  only; a cached bundle drops it when it is torn down and repaints it when it is shown again */
  ensureMask(b) {
    const area = b.area;
    if (b.mask || !b.areaId || (!area.water.length && !area.lines.length)) return;
    const id = b.areaId;
    if (b.maskReq === id) return;
    b.maskReq = id;
    waterMaskCanvas(id).then(c => {
      if (b.maskReq === id) b.maskReq = 0;
      if (b.areaId !== id || (this.cur !== b && b.maskDropped)) return;
      b.mask = c;
      if (this.cur === b && this.post) this.post.setMask(c, b.half);
    }).catch(e => { if (b.maskReq === id) b.maskReq = 0; console.warn("[diorama] water mask", e.message); });
  }

  attach(b) {
    if (!b.areaId) b.areaId = registerArea(b.area);
    const layers = this.viewer.imageryLayers;
    const sun = this.shadowDir(b);
    const day = new Cesium.ImageryLayer(new DioramaImagery(b.area, b.areaId, { style: "day", shadow: sun }), {});
    const night = new Cesium.ImageryLayer(new DioramaImagery(b.area, b.areaId, { style: "night" }), {});
    night.alpha = 0; night.show = false;
    layers.add(day);
    layers.add(night);
    b.layers = [day, night];
    b.maskDropped = false;
    this.ensureMask(b);
    if (this.post) this.post.setMask(b.mask, b.half);
    const t = performance.now();
    if (b.area.hasData && b.area.buildings.length) this.buildBuildings(b);
    if (b.timing) b.timing.buildings = Math.round(performance.now() - t);
    this.ui.plate(b);
  }

  buildBuildings(b) {
    if (b.buildings) { b.buildings.destroy(); b.buildings = null; }
    const lay = this.ctx.layoutStore?.get(b.ap.icao) || this.ctx.apMgr?.sceneFor(b.ap.icao)?.layout || null;
    b.layoutUsed = lay && !lay.synthetic ? lay : null;
    b.buildings = new DioramaBuildings(this.viewer, b.area, b.ap, b.layoutUsed);
  }

  detach(b) {
    if (!b) return;
    for (const l of b.layers) { l.imageryProvider?.destroy?.(); this.viewer.imageryLayers.remove(l, true); }
    b.layers = [];
    if (b.buildings) { b.buildings.destroy(); b.buildings = null; }
  }

  teardownCurrent() {
    const b = this.cur;
    if (b) {
      this.detach(b);
      b.mask = null; b.maskDropped = true;
      if (b.areaId) { dropArea(b.areaId); b.areaId = 0; } // re-registered when shown again
    }
    this.cur = null;
    this.post?.releaseMask?.();
    dropStaleCommands(this.viewer.scene);
  }
  disposeBundle(b) {
    this.detach(b);
    if (b.areaId) dropArea(b.areaId);
    this.post?.wx?.forget?.(b); // the miniature weather keeps the last shown bundle's area
    b.areaId = 0; b.area = null; b.mask = null;
  }

  /** shadow direction for painted building shadows: real sun azimuth by day, soft NW light at night */
  shadowDir(b) {
    const now = Date.now() + (this.ctx.env?.offsetHours || 0) * 3600e3;
    const el = sunElevation(now, b.center.lat, b.center.lon);
    // sample the sun position a few minutes apart to get its azimuth from the elevation gradient is
    // overkill here: use the solar hour angle (shadow points away from the sun)
    const d = new Date(now);
    const hours = d.getUTCHours() + d.getUTCMinutes() / 60 + b.center.lon / 15; // local solar time
    const H = (hours - 12) * 15 * D2R; // hour angle
    const lat = b.center.lat * D2R;
    const decl = 23.44 * D2R * Math.sin(((284 + dayOfYear(d)) / 365) * 2 * Math.PI);
    const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat)); // from south, west positive
    const sunAz = az + Math.PI; // from north, clockwise
    if (el < 4) return [0.45, -0.45]; // night / twilight: soft light from the north-west
    const k = clamp(1 / Math.tan(Math.max(el, 12) * D2R), 0.35, 1.6) * 0.75;
    return [-Math.sin(sunAz) * k, -Math.cos(sunAz) * k];
  }

  // ------------------------------------------------------------------ camera
  flying() { return !!this.viewer.scene.camera._currentFlight; }

  tabletop(duration = 2.8) {
    const b = this.cur;
    if (!b) return;
    this.ctx.camCtl?.setMode?.("free");
    const cam = this.viewer.scene.camera, canvas = this.viewer.scene.canvas;
    const aspect = (canvas.clientWidth || 1440) / (canvas.clientHeight || 860);
    const vf = aspect > 1 ? 2 * Math.atan(Math.tan((FOV / 2) * D2R) / aspect) : FOV * D2R;
    const p = PITCH * D2R;
    const range = (b.R * 1.12 * Math.sin(-p)) / Math.tan(vf / 2) + b.R * 0.35;
    b.range = range;
    const rw = b.ap.mainRunway;
    // look mostly north-up, rotated a little so the main runway reads diagonally (more dynamic)
    let hdg = 0;
    if (rw) {
      const a = ((rw.hdg % 180) + 180) % 180; // runway axis 0..180
      hdg = a < 90 ? -(45 - a) * 0.35 : (a - 135) * 0.35;
    }
    this.viewer.scene.screenSpaceCameraController.maximumZoomDistance = range * 1.6;
    cam.flyToBoundingSphere(new Cesium.BoundingSphere(b.centerWC, 1), {
      offset: new Cesium.HeadingPitchRange(hdg * D2R, p, range), duration,
    });
    this.fovEase = 1;
  }

  /** keeps the free camera framed on the diorama (soft pan + zoom limits) */
  constrain(b) {
    const cc = this.ctx.camCtl;
    if ((cc && cc.mode !== "free") || this.flying()) return;
    const scene = this.viewer.scene, cam = scene.camera;
    const inv = Cesium.Matrix4.inverseTransformation(b.enu, scratchM);
    const camL = Cesium.Matrix4.multiplyByPoint(inv, cam.positionWC, scratchA);
    // zoom limit: distance from the diorama centre
    const maxD = (b.range || b.R * 5) * 1.7;
    const d = Cesium.Cartesian3.magnitude(camL);
    if (d > maxD) {
      const s = (maxD + (d - maxD) * 0.85) / d;
      const rel = Cesium.Cartesian3.subtract(cam.positionWC, b.centerWC, scratchB);
      const np = Cesium.Cartesian3.add(b.centerWC, Cesium.Cartesian3.multiplyByScalar(rel, s, rel), scratchB);
      cam.setView({ destination: np, orientation: { direction: Cesium.Cartesian3.clone(cam.direction), up: Cesium.Cartesian3.clone(cam.up) } });
    }
    // pan limit: the look-at ground point stays inside the hole
    const c = new Cesium.Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2);
    const g = cam.pickEllipsoid(c, scene.globe.ellipsoid, scratchC);
    if (!g) return;
    const gL = Cesium.Matrix4.multiplyByPoint(inv, g, scratchD);
    const off = Math.hypot(gL.x, gL.y), lim = b.R * 0.8;
    if (off > lim) {
      const k = ((off - lim) / off) * 0.18;
      const shift = new Cesium.Cartesian3(-gL.x * k, -gL.y * k, 0);
      const sWC = Cesium.Matrix4.multiplyByPointAsVector(b.enu, shift, scratchB);
      cam.move(Cesium.Cartesian3.normalize(sWC, scratchA), Cesium.Cartesian3.magnitude(shift));
    }
  }

  // ------------------------------------------------------------------ per frame
  frame() {
    const now = performance.now();
    const dt = clamp((now - (this.lastT || now)) / 1000, 0, 0.2);
    this.lastT = now;
    const cam = this.viewer.scene.camera;
    // lens: ease the FOV in (and back to 60° after leaving)
    if (this.fovEase && (!this.ctx.camCtl || this.ctx.camCtl.mode === "free")) {
      const want = (this.fovEase > 0 ? FOV : 60) * D2R;
      const f = cam.frustum.fov;
      const nf = f + (want - f) * (1 - Math.exp(-dt / 0.45));
      cam.frustum.fov = Math.abs(nf - want) < 0.002 ? want : nf;
      if (cam.frustum.fov === want && this.fovEase < 0) this.fovEase = 0;
    }
    if (this.air) this.applyAir();
    // post stages: swap in the miniature-weather variant once its shaders link, rebuild after a failure
    if (this.post) { try { this.post.tick(); } catch (e) { if (!this._tickWarned) { this._tickWarned = true; console.warn("[diorama] post tick", e); } } }
    if (!this.post || this.prewarming) return;
    // strength / hole animation
    const away = this.cur && this.on ? this.awayFactor(this.cur) : 1;
    const goal = this.target * away;
    this.strength += (goal - this.strength) * (1 - Math.exp(-dt / (goal > this.strength ? 0.55 : 0.35)));
    if (Math.abs(goal - this.strength) < 0.002) this.strength = goal;
    const holeGoal = this.on ? 1 : 2.4;
    this.holeK += (holeGoal - this.holeK) * (1 - Math.exp(-dt / 0.9));
    if (!this.on && this.strength <= 0.002) {
      if (this.post.main.enabled) {
        this.post.setEnabled(false);
        this.teardownCurrent(); // free the painted layers / buildings while off (bundle data stays cached)
        this.clearAir(false);
        this.ap = null;
      }
      // camera gone to the globe view: the cached bundles of the last airports are not coming back
      // soon, release them (a revisit prepares the area again from the server's cached copy)
      if (this.cache.size && now - (this.lastIdle || 0) > 2000) {
        this.lastIdle = now;
        if ((cam.positionCartographic?.height ?? 0) > RELEASE_H) {
          for (const old of this.cache.values()) if (old !== this.cur) this.disposeBundle(old);
          this.cache.clear();
          if (this.cur) this.cache.set(this.cur.ap.icao, this.cur);
        }
      }
      return;
    }
    const b = this.cur;
    if (!b) return;
    const env = this.ctx.env;
    const S = this.post.state;
    S.time = (now - this.t0) / 1000;
    S.strength = this.strength;
    S.R = b.R * this.holeK;
    S.night = env ? env.night : 0;
    const el = env ? env.sunElev : 30;
    S.dusk = smoothstep(-7, 0, el) * (1 - smoothstep(5, 16, el));
    S.cloudH = clamp(b.R * 0.3, 700, 1600);
    if (now - (this.lastCover || 0) > 5000) { this.lastCover = now; S.cover = this.weatherCover(); }
    this.post.updateFrame(b.centerWC, b.enu);
    // miniature weather over the table (weather.js): clouds, shafts, mist, lightning
    if (this.post.variant === "wx") try { this.post.wx.update({ b, env, dusk: S.dusk, now, dt, radar: this.radar, strength: this.strength }); }
    catch (e) { if (!this._wxWarned) { this._wxWarned = true; console.warn("[diorama] weather", e); } }
    if (b.buildings) b.buildings.update(S.c, S.u, S.night);
    // night overlay layer
    const nl = b.layers[1];
    if (nl) { nl.alpha = clamp(S.night * 1.1, 0, 1); nl.show = S.night > 0.04; }
    const dl = b.layers[0];
    if (dl) { dl.brightness = 1 - 0.25 * S.night; dl.saturation = 1 - 0.3 * S.night; }
    if (this.on) this.constrain(b);
    // slow tasks
    if (now - this.lastSlow > 900 && this.on) {
      this.lastSlow = now;
      if (!this.paletteApi) this.recolor.apply(this.ctx.apMgr);
      this.follow();
      // the OSM airport layout arrived after the buildings were made: rebuild once (avoids doubles)
      const lay = this.ctx.layoutStore?.get(b.ap.icao);
      if (b.area.hasData && lay && !lay.synthetic && b.layoutUsed !== lay && b.buildings) this.buildBuildings(b);
      this.ui.plateStatus(b, true);
    }
  }

  /** 0 when the camera has wandered far from the diorama (e.g. following a departing flight) */
  awayFactor(b) {
    const inv = Cesium.Matrix4.inverseTransformation(b.enu, scratchM);
    const camL = Cesium.Matrix4.multiplyByPoint(inv, this.viewer.scene.camera.positionWC, scratchA);
    const horiz = Math.hypot(camL.x, camL.y), d = Cesium.Cartesian3.magnitude(camL);
    const maxD = (b.range || b.R * 5) * 1.7;
    const far = smoothstep(maxD * 1.2, maxD * 2.2, d); // flown away (search / fly-to elsewhere)
    const low = smoothstep(b.R * 1.6, b.R * 2.6, horiz) * (1 - smoothstep(b.R * 0.5, b.R * 1.2, camL.z)); // left the hole at low level
    return 1 - Math.max(far, low);
  }

  /** auto-follow: another airport became the focus (search / fly-to) -> rebuild the diorama there */
  follow() {
    const f = this.radar.state.focusAirport;
    if (!f || f === this.ap || this.flying()) return;
    const c = this.cur?.center;
    if (c && dist(c.lat, c.lon, f.lat, f.lon) < (this.cur.R || 4000) * 1.3) return; // a neighbour inside the hole
    this.show(f, true);
  }

  get info() {
    const b = this.cur;
    return b ? { icao: b.ap.icao, R: b.R, half: b.half, status: b.status, timing: b.timing, tiles: b.layers[0]?.imageryProvider?.stats, buildings: b.buildings?.count || 0, roads: b.area.roads.length, landuse: b.area.landuse.length, water: b.area.water.length, strength: +this.strength.toFixed(3), cam: (c => ({ fov: +(c.frustum.fov / D2R).toFixed(1), pitch: +(c.pitch / D2R).toFixed(1), hdg: +(c.heading / D2R).toFixed(1), h: Math.round(c.positionCartographic.height), flying: this.flying() }))(this.viewer.scene.camera) } : null;
  }
}

const scratchM = new Cesium.Matrix4(), scratchA = new Cesium.Cartesian3(), scratchB = new Cesium.Cartesian3();
const scratchC = new Cesium.Cartesian3(), scratchD = new Cesium.Cartesian3();

function dayOfYear(d) { return Math.floor((d - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000); }

