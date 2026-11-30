// CityLife: road traffic + trains around the focused airport (any airport worldwide), fed by
// GET /api/airport/:icao/area. One instanced draw call for all vehicle / train geometry, a pooled
// BillboardCollection for head/tail/window glows at night. Inactive (and hidden) unless the camera
// is within ~25 km of the focused airport.
import * as Cesium from "cesium";
import { LocalFrame, buildRoads, buildRails } from "./graph.js";
import { RoadTraffic, trafficProfile } from "./traffic.js";
import { Trains } from "./trains.js";
import { BoxMesh } from "./mesh.js";
import { glowTexture } from "../render/textures.js";
import { streamKeeper } from "../airport/bbStream.js";
import { dropStaleCommands } from "../airport/staleCommands.js";

const { Cartesian3, Matrix4, Color, NearFarScalar } = Cesium;
const D2R = Math.PI / 180;
const RELEASE_H = 150000; // camera height (m) above which an inactive world is released

export const CFG = {
  halfKm: 6, activeDist: 25000, activeCamH: 25000, maxVehicles: 800, boxCap: 6144,
  drawDist: 16000, lightDist: 11000, trainLightCap: 700,
  // LOD: camera height above the airport plane (m) -> simulate/draw every Nth frame (dt accumulates)
  lod: [[1500, 1], [4000, 2], [Infinity, 3]],
  // glows farther than this from the camera only follow their vehicle every 3rd frame (sub-pixel lag)
  lightNear: 3000,
};

// countries driving on the left
const LHT = new Set("GB IE IM JE GG JP AU NZ IN PK BD LK NP BT TH MY SG ID BN TL HK MO ZA NA BW ZW ZM MW MZ TZ KE UG LS SZ MU SC CY MT JM BS BB TT GY SR FK KY VG VI AG DM GD KN LC VC MV PG FJ SB TO WS KI TV NR CK NU BM AI MS SH TC PN".split(" "));
// countries whose railways run on the left (mostly historical British/French practice)
const LEFT_RAIL = new Set([...LHT, "FR", "BE", "IT", "CH", "SE", "PT", "MC", "LU", "EG", "DZ", "TN", "MA", "AR", "CL", "IL"]);
const TAXI = { US: [246, 196, 52], CA: [246, 196, 52], MX: [240, 240, 236], GB: [32, 32, 36], HK: [210, 52, 48], SG: [70, 130, 210], IN: [246, 206, 60], AE: [236, 226, 210], DE: [238, 232, 200], NL: [44, 48, 56], FR: [44, 48, 56], ES: [244, 244, 240], IT: [244, 244, 240], JP: [70, 120, 70] };

export class CityLife {
  constructor(R) {
    this.R = R;
    this.viewer = R.viewer;
    this.scene = R.viewer.scene;
    this.root = this.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.enabled = true;
    try { this.enabled = localStorage.getItem("citylife") !== "off"; } catch { /* storage unavailable */ }
    this.world = null;        // current airport world
    this.loading = null;      // icao being fetched/built
    this.failed = new Map();  // icao -> retry-after time
    this.last = 0;
    this.lastTarget = 0;
    this.stats = { icao: null, active: false, vehicles: 0, target: 0, trains: 0, boxes: 0, ms: 0, roads: 0, routes: 0, lights: 0 };
    this._cam = new Cartesian3();
    this._p = new Cartesian3();
    this._c = new Cartesian3();
    this._k = new Color();
    this.trainLights = new Float32Array(CFG.trainLightCap * 4);
    this.frameN = 0;
    this.acc = 0;
    this.glow = glowTexture();
    this.root.show = this.enabled;
    this.scene.preUpdate.addEventListener(() => {
      try { this.tick(); } catch (e) { if (!this._err) { this._err = true; console.error("[citylife]", e); } }
    });
  }

  setEnabled(on) {
    this.enabled = on;
    this.root.show = on;
    try { localStorage.setItem("citylife", on ? "on" : "off"); } catch { /* storage unavailable */ }
  }

  focusAirport() {
    const R = this.R;
    const ap = R.state?.focusAirport || R.api?.focusAirport;
    if (ap) return ap;
    const f = R.ctx?.apMgr?.focus;
    return f || null;
  }

  tick() {
    const now = performance.now();
    const dt = this.last ? Math.min(1.2, (now - this.last) / 1000) : 0;
    this.last = now;
    const cam = this.scene.camera.positionCartographic;
    if (!this.enabled) { this.releaseFar(now, cam); return; } // the dock turns city life off when leaving
    const ap = this.focusAirport();
    let active = false;
    if (ap && cam.height < CFG.activeCamH) {
      const dy = (cam.latitude / D2R - ap.lat) * 111320, dx = (cam.longitude / D2R - ap.lon) * 111320 * Math.cos(ap.lat * D2R);
      active = Math.hypot(dx, dy) < CFG.activeDist;
    }
    if (active && (!this.world || this.world.icao !== ap.icao)) this.ensure(ap);
    const w = this.world;
    const on = active && w && w.icao === ap?.icao;
    this.stats.active = !!on;
    if (w) { w.mesh.show = !!on; w.lights.show = !!on && w.lightsOn; }
    if (!on) { this.releaseFar(now, cam); return; }
    this.farSince = 0;
    // every frame the glows are drawn (update() itself may skip frames): steady buffer usage
    if (w.lightsOn) w.keep?.();
    const t0 = performance.now();
    this.update(w, dt);
    this.stats.ms = this.stats.ms * 0.9 + (performance.now() - t0) * 0.1;
  }

  /** camera gone to the globe view: release the inactive world (road graph, vehicles, ~10-20 MB at
   *  a hub) after 10 s up there; coming back rebuilds it from the server's cached area */
  releaseFar(now, cam) {
    const w = this.world;
    if (!w || !(cam.height > RELEASE_H)) { this.farSince = 0; return; }
    if (!this.farSince) { this.farSince = now; return; }
    if (now - this.farSince < 10000) return;
    this.dispose(w);
    this.world = null;
    this.farSince = 0;
  }

  // ---------------------------------------------------------------- loading
  ensure(ap) {
    const icao = ap.icao;
    if (this.loading === icao) return;
    const retry = this.failed.get(icao);
    if (retry && performance.now() < retry) return;
    this.loading = icao;
    const dLat = CFG.halfKm / 111.32, dLon = CFG.halfKm / (111.32 * Math.cos(ap.lat * D2R));
    const bbox = [ap.lat - dLat, ap.lon - dLon, ap.lat + dLat, ap.lon + dLon];
    const url = `/api/airport/${encodeURIComponent(icao)}/area?bbox=${bbox.map(v => v.toFixed(5)).join(",")}`;
    fetch(url)
      .then(r => {
        if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
        return r.json();
      })
      .then(data => new Promise(res => setTimeout(() => res(data), 0)))
      .then(data => {
        if (this.loading !== icao) return;
        // the server caches one area per airport: clip to the box it actually covers
        const box = Array.isArray(data?.bbox) && data.bbox.length === 4 && data.bbox.every(Number.isFinite) ? data.bbox : bbox;
        return this.build(ap, data, box);
      })
      .then(w => {
        if (!w) return;
        if (this.loading !== icao) { this.dispose(w); return; }
        if (this.world) this.dispose(this.world);
        this.world = w;
        this.loading = null;
      })
      .catch(e => {
        if (this.loading === icao) this.loading = null;
        // 404 (no endpoint / no data): stay off quietly; retry much later
        this.failed.set(icao, performance.now() + (e.status === 404 ? 600000 : 90000));
        if (e.status !== 404) console.warn(`[citylife] area ${icao}: ${e.message}`);
      });
  }

  async build(ap, data, bbox) {
    const yieldFrame = () => new Promise(r => setTimeout(r, 0));
    let busy = 0, t0 = performance.now();
    const frame = new LocalFrame(ap.lat, ap.lon);
    const country = (ap.country || "").toUpperCase();
    const roads = buildRoads(data.roads || [], frame, bbox);
    busy += performance.now() - t0;
    await yieldFrame();
    t0 = performance.now();
    const rails = buildRails(data.rails || [], frame, bbox);
    const seed = [...ap.icao].reduce((a, c) => a * 31 + c.charCodeAt(0), 7);
    const traffic = new RoadTraffic(roads, { leftHand: LHT.has(country), max: CFG.maxVehicles, seed, taxi: TAXI[country] });
    const trains = new Trains(rails, { leftRail: LEFT_RAIL.has(country) });
    const mesh = this.root.add(new BoxMesh(CFG.boxCap, frame.enuToFixed, CFG.halfKm * 1500));
    const lights = this.root.add(new Cesium.BillboardCollection({ scene: this.scene }));
    const nb = CFG.maxVehicles * 2 + CFG.trainLightCap;
    const bbs = [];
    for (let i = 0; i < nb; i++) {
      bbs.push(lights.add({
        position: frame.origin, image: this.glow, show: false, scale: 0.3, color: Color.WHITE,
        scaleByDistance: new NearFarScalar(300, 1.0, 12000, 0.4), eyeOffset: new Cartesian3(0, 0, -3),
      }));
    }
    const w = {
      icao: ap.icao, ap, frame, roads, rails, traffic, trains, mesh, lights, bbs, used: 0, lightsOn: false,
      guide: trains.guideway(), hourAt: 0,
      // after the slots (slot indices stay 2*vehicle / trains after them)
      keep: streamKeeper(lights, this.glow, frame.origin),
    };
    traffic.setTargetFraction(trafficProfile(this.localHour(ap)));
    traffic.fill();
    this.stats.icao = ap.icao;
    this.stats.roads = roads.edges.length;
    this.stats.routes = rails.routes.length;
    this.stats.buildMs = Math.round(busy + performance.now() - t0);
    return w;
  }

  /** debug/tour helper: point the camera at a moving vehicle (road class) or a train ("train:<kind>") */
  lookAt(what = "motorway", range = 140, pitchDeg = -32) {
    const w = this.world;
    if (!w) return false;
    let p = null;
    if (what.startsWith("train")) {
      const kind = what.split(":")[1];
      const q = w.trains.seen || [];
      for (let i = 0; i < w.trains.nSeen; i++) if (!kind || q[i].kind === kind) { p = q[i]; break; }
    } else {
      for (const o of w.traffic.v) {
        if (o.on && !o.hidden && o.v > 4 && w.roads.edges[o.de >> 1].cls === what) { p = o; break; }
      }
    }
    if (!p) return false;
    const C = Cesium;
    const target = Matrix4.multiplyByPoint(w.frame.enuToFixed, new Cartesian3(p.x, p.y, p.z), new Cartesian3());
    const heading = Math.atan2(p.fx, p.fy) + 0.6; // ENU (x east, y north) -> compass
    const cam = this.scene.camera;
    cam.lookAt(target, new C.HeadingPitchRange(heading, C.Math.toRadians(pitchDeg), range));
    cam.lookAtTransform(Matrix4.IDENTITY);
    return true;
  }

  dispose(w) {
    this.root.remove(w.mesh);
    this.root.remove(w.lights);
    dropStaleCommands(this.scene);
  }

  clockSeconds() {
    const env = this.R.ctx?.env;
    return (env?.time || Date.now()) / 1000;
  }

  localHour(ap) {
    const t = this.clockSeconds();
    return ((((t / 3600) % 24) + ap.lon / 15) % 24 + 24) % 24;
  }

  // ---------------------------------------------------------------- per frame
  update(w, dt) {
    // far camera: cars are a few px long, so step + rewrite the instance buffer at a lower rate
    const camE = Matrix4.multiplyByPoint(w.frame.fixedToEnu, this.scene.camera.positionWC, this._cam);
    let every = 1;
    for (let i = 0; i < CFG.lod.length; i++) if (camE.z < CFG.lod[i][0]) { every = CFG.lod[i][1]; break; }
    this.acc = Math.min(1.2, this.acc + dt);
    if (++this.frameN % every !== 0 && w.drawn) return;
    dt = this.acc; this.acc = 0;
    w.drawn = true;
    const t = this.clockSeconds();
    const hour = this.localHour(w.ap);
    const night = this.R.ctx?.env?.night ?? 0;
    const tr = w.traffic;
    if (t - this.lastTarget > 5 || this.lastTarget > t) {
      this.lastTarget = t;
      tr.setTargetFraction(trafficProfile(hour) * (this.density ?? 1));
    }
    const q0 = performance.now();
    tr.step(dt, t);
    const q1 = performance.now();
    tr.pose();
    const mesh = w.mesh;
    mesh.begin();
    tr.draw(mesh, camE.x, camE.y, CFG.drawDist);
    w.trains.draw(mesh, t, hour, night, this.trainLights);
    for (const g of w.guide) mesh.box(g[0], g[1], g[2], g[3], g[4], g[5], g[6], g[7], g[8], g[9], g[10], g[11]);
    mesh.end();
    mesh.bright = 1 - 0.5 * night;
    mesh.grow = 1.5;
    const q2 = performance.now();
    this.updateLights(w, night, camE);
    const s = this.stats;
    s.msSim = +(q1 - q0).toFixed(2); s.msDraw = +(q2 - q1).toFixed(2); s.msLights = +(performance.now() - q2).toFixed(2);
    s.vehicles = tr.active; s.target = tr.target; s.trains = w.trains.count; s.boxes = mesh.count; s.hour = +hour.toFixed(2);
  }

  /** Night glows. Every vehicle owns two fixed billboard slots (2*idx, 2*idx+1) and train lights use
   *  the slots after them, so a billboard is only rewritten when its own light moved or changed
   *  (Cesium re-uploads dirty billboards only); far glows follow at 1/3 rate. */
  updateLights(w, night, camE) {
    const on = night > 0.12;
    w.lightsOn = on;
    w.lights.show = on;
    const bbs = w.bbs;
    const last = w.lightPos || (w.lightPos = new Float64Array(bbs.length * 3));
    const vis = w.lightVis || (w.lightVis = new Uint8Array(bbs.length));
    if (!on) {
      if (w.used) { for (let i = 0; i < bbs.length; i++) if (vis[i]) { vis[i] = 0; bbs[i].show = false; } w.used = 0; }
      return;
    }
    const M = w.frame.enuToFixed, P = this._p, C = this._c, K = this._k;
    const a = Math.min(1, (night - 0.12) / 0.3);
    const ld2 = CFG.lightDist * CFG.lightDist, nd2 = CFG.lightNear * CFG.lightNear;
    const phase = this.frameN % 3;
    let lit = 0;
    const put = (i, x, y, z, r, g, b, al, sc, near) => {
      const bb = bbs[i];
      lit++;
      const j = i * 3, fresh = !vis[i];
      const dx = x - last[j], dy = y - last[j + 1], dz = z - last[j + 2];
      if (fresh || ((near || (i % 3) === phase) && dx * dx + dy * dy + dz * dz > 0.0004)) {
        last[j] = x; last[j + 1] = y; last[j + 2] = z;
        P.x = x; P.y = y; P.z = z;
        bb.position = Matrix4.multiplyByPoint(M, P, C);
      }
      const col = bb.color;
      if (col.red !== r || col.green !== g || col.blue !== b || col.alpha !== al) { K.red = r; K.green = g; K.blue = b; K.alpha = al; bb.color = K; }
      if (bb.scale !== sc) bb.scale = sc;
      if (fresh) { vis[i] = 1; bb.show = true; }
    };
    const off = i => { if (vis[i]) { vis[i] = 0; bbs[i].show = false; } };
    const vs = w.traffic.v;
    for (let k = 0; k < vs.length; k++) {
      const o = vs[k], i = o.idx * 2;
      const dx = o.x - camE.x, dy = o.y - camE.y, d2 = dx * dx + dy * dy;
      if (!o.on || o.hidden || d2 > ld2) { off(i); off(i + 1); continue; }
      const h = o.len * 0.5 + 0.3, near = d2 < nd2;
      put(i, o.x + o.fx * h, o.y + o.fy * h, o.z + 0.7, 1, 0.96, 0.84, 0.95 * a, 0.13, near);
      put(i + 1, o.x - o.fx * h, o.y - o.fy * h, o.z + 0.8, 1, 0.12, 0.08, (o.braking ? 1 : 0.75) * a, o.braking ? 0.12 : 0.09, near);
    }
    const L = this.trainLights, t0 = vs.length * 2;
    const nT = Math.min(w.trains.nLights, bbs.length - t0);
    for (let q = 0; q < nT; q++) {
      const k = L[q * 4 + 3], x = L[q * 4], y = L[q * 4 + 1], z = L[q * 4 + 2];
      const dx = x - camE.x, dy = y - camE.y, near = dx * dx + dy * dy < nd2;
      if (k === 0) put(t0 + q, x, y, z, 1, 0.97, 0.88, a, 0.2, near);
      else if (k === 1) put(t0 + q, x, y, z, 1, 0.15, 0.1, 0.8 * a, 0.12, near);
      else put(t0 + q, x, y, z, 1, 0.84, 0.55, 0.5 * a, 0.3, near);
    }
    for (let i = t0 + nT; i < t0 + (w.usedT || 0); i++) off(i);
    w.usedT = nT;
    w.used = lit;
    this.stats.lights = lit;
  }
}
