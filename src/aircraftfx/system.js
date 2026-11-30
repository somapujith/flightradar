// AircraftFX: atmospheric effects around aircraft, driven read-only by the aircraft layer entries.
//
//  - contrails at cruise (ContrailBatch): formation / persistence / spread from the upper air
//    (atmo.js), one trail per engine rolling up into the wake vortices, sunlit / moonlit
//  - wingtip + flap-tip vortex condensation and over-wing vapour on humid approaches / rotation
//  - tyre smoke at touchdown, runway spray + engine-blown mist on wet runways, rain mist after take-off
//  - engine heat haze (post-process stage aero-20-haze) close to engines on the ground / take-off
//
// LOD: a cheap scan every few frames picks the aircraft within effect range of the camera (nearest
// first, the selected aircraft always); everything else costs nothing. Budgets follow the shared
// quality tier. The per-frame path is allocation-free.
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";
import { ParticleBatch, KIND } from "./particles.js";
import { ContrailBatch } from "./contrails.js";
import { HeatHaze } from "./haze.js";
import { Atmo } from "./atmo.js";
import { airframeOf, fxAnchors, isJet } from "./airframe.js";

const { Cartesian3, Matrix4, Transforms, HeadingPitchRoll, Ellipsoid } = Cesium;
const D2R = Math.PI / 180, FT = 0.3048;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const num = (v, d) => (typeof v === "number" && v === v && v !== Infinity && v !== -Infinity ? v : d);
const rnd = (a, b) => a + Math.random() * (b - a);
const ELL = Ellipsoid.WGS84;

// budgets per quality tier (0 low .. 3 ultra)
export const TIERS = [
  { trails: 0, particles: 0, haze: false, nearR: 0, nearMax: 0, trailR: 0, rate: 0, spacing: 0, vapor: false },
  { trails: 20, particles: 3072, haze: false, nearR: 4500, nearMax: 6, trailR: 90000, rate: 0.5, spacing: 1.5, vapor: false },
  { trails: 60, particles: 8192, haze: true, nearR: 6500, nearMax: 12, trailR: 150000, rate: 1, spacing: 0.95, vapor: true },
  { trails: 64, particles: 12288, haze: true, nearR: 8000, nearMax: 16, trailR: 190000, rate: 1.3, spacing: 0.7, vapor: true },
];
export const CFG = {
  scanEvery: 0.1, hazeRange: 1600, maxScale: 4, spawnPerFrame: 1400, trailFadeIn: 1.2, trailFadeOut: 2.2,
  minTrailFt: 23000, spaceFadeFrom: 90000, spaceFadeTo: 360000,
};

// scratch (allocation-free per frame)
const S = {
  p: new Cartesian3(), q: new Cartesian3(), v: new Cartesian3(), g: new Cartesian3(), e: new Cartesian3(), n: new Cartesian3(),
  f: new Cartesian3(), r: new Cartesian3(), a: new Cartesian3(), b: new Cartesian3(), w: new Cartesian3(), hp: new HeadingPitchRoll(),
  m: new Matrix4(), cq: {}, wind: { e: 0, n: 0 },
};

/** per-aircraft frame: rigid model matrix (column-major), scale, geodetic up / horizontal axes */
class Frame {
  constructor() {
    this.M = new Float64Array(16);
    this.s = 1;
    this.up = new Cartesian3(); this.east = new Cartesian3(); this.north = new Cartesian3();
    this.fwdH = new Cartesian3(); this.rightH = new Cartesian3();
    this.vel = new Cartesian3();
  }
  /** world point of a model-frame anchor [fwd, left, up] scaled by k (allocation-free) */
  pt(l, k, out) {
    const M = this.M, x = l[0] * k, y = l[1] * k, z = l[2] * k;
    out.x = M[0] * x + M[4] * y + M[8] * z + M[12];
    out.y = M[1] * x + M[5] * y + M[9] * z + M[13];
    out.z = M[2] * x + M[6] * y + M[10] * z + M[14];
    return out;
  }
  pt3(x, y, z, out) {
    const M = this.M;
    out.x = M[0] * x + M[4] * y + M[8] * z + M[12];
    out.y = M[1] * x + M[5] * y + M[9] * z + M[13];
    out.z = M[2] * x + M[6] * y + M[10] * z + M[14];
    return out;
  }
  axis(i, out) { const M = this.M, o = i * 4; out.x = M[o]; out.y = M[o + 1]; out.z = M[o + 2]; return out; }
}

class AcState {
  constructor(id) {
    this.id = id;
    this.F = new Frame();
    this.seen = 0;
    this.gnd = null; this.gs = 0; this.acc = 0; this.vs = 0; this.agl = 0; this.prevAgl = 0;
    this.airT = -1e9; this.liftT = -1e9; this.gndT = -1e9; this.touchPend = 0; this.touchT = -1e9;
    this.phase = "air"; this.power = 0.5; this.flaps = 0;
    this.prev = new Map(); // emitter -> previous world position (Float64Array 3)
    this.accum = new Map(); // emitter -> fractional particle count
    this.lastT = 0;
    this.seed = Math.random();
  }
}

export class AircraftFX {
  constructor(R) {
    this.R = R;
    this.viewer = R.viewer;
    this.scene = R.viewer.scene;
    this.ctx = R.ctx;
    this.layer = R.ctx.layer;
    this.fleet = R.ctx.fleet || {};
    if (!this.scene.context.webgl2) throw new Error("WebGL 2 required");
    this.atmo = new Atmo(R);
    this.particles = new ParticleBatch(this.scene, TIERS[3].particles);
    this.trails = new ContrailBatch(this.scene, TIERS[3].trails, 256);
    this.haze = new HeatHaze(this.scene);
    this.scene.primitives.add(this.trails);
    this.scene.primitives.add(this.particles);
    this.states = new Map();
    this.trailOf = new Map(); // aircraft id -> trail slot
    this.near = [];
    this.want = [];
    this.wantSet = new Set();
    this.keepSet = new Set();
    this.enabled = true;
    this.frame = 0;
    this.T0 = performance.now();
    this.time = 0;
    this.lastNow = 0;
    this.lastAtmo = 0;
    this.spawned = 0;
    this.stats = { near: 0, trails: 0, particles: 0, plumes: 0, ms: 0, msAvg: 0, scans: 0 };
    this.tier = -1;
    this.setTier(quality.tier);
    this.offQ = quality.on(t => this.setTier(t));
    this.moonDir = new Cartesian3(0, 0, 1);
    this._moonT = 0;
  }

  setTier(t) {
    t = clamp(num(t, 2) | 0, 0, 3);
    if (t === this.tier) return;
    this.tier = t;
    this.cfg = TIERS[t];
    this.particles.setLimit(this.cfg.particles);
    this.trails.limit = this.cfg.trails;
    for (const s of this.trails.slots) if (s.used && s.i >= this.cfg.trails) this.dropTrail(s);
    if (!this.cfg.haze) this.haze.disable();
  }

  setEnabled(on) {
    on = !!on;
    this.enabled = on;
    this.trails.show = on;
    this.particles.show = on;
    if (!on) {
      this.haze.disable();
      for (const s of this.trails.slots) if (s.used) this.dropTrail(s);
    }
  }

  dropTrail(s) {
    s.used = false; s.releasing = false; s.alive = 0;
    if (s.id != null && this.trailOf.get(s.id) === s) this.trailOf.delete(s.id);
    s.id = null;
  }

  // ------------------------------------------------------------------ frame
  update(nowMs) {
    const t0 = performance.now();
    this.frame++;
    const dt = this.lastNow ? clamp((t0 - this.lastNow) / 1000, 0, 0.25) : 0;
    this.lastNow = t0;
    this.time = (t0 - this.T0) / 1000;
    this.trails.time = this.time;
    this.particles.time = this.time;
    this.haze.time = this.time;
    if (!this.enabled || this.tier === 0) { this.haze.disable(); this.stats.plumes = 0; return; }
    if (nowMs - this.lastAtmo > 500) { this.lastAtmo = nowMs; this.atmo.update(nowMs); }
    const cam = this.scene.camera;
    const camPos = cam.positionWC;
    const camH = num(cam.positionCartographic?.height, 1e7);
    this.camH = camH;
    // candidate scan ~10x a second (time based: at low frame rates fast traffic must not slip through)
    if (this.time - (this.lastScan || -1) >= CFG.scanEvery) { this.lastScan = this.time; this.scan(camPos, camH); }
    this.spawned = 0;
    this.updateLighting(nowMs, camH);
    this.updateTrails(dt, camH);
    this.updateNear(dt, camPos, nowMs);
    this.particles.tidy();
    const ms = performance.now() - t0;
    this.stats.ms = ms;
    this.stats.msAvg = this.stats.msAvg * 0.97 + ms * 0.03;
    this.stats.trails = this.trailOf.size;
    this.stats.particles = this.particles.alive ? this.particles.used : 0;
  }

  /** pick the aircraft within effect range (nearest first, selected aircraft always) */
  scan(camPos, camH) {
    const cfg = this.cfg, L = this.layer;
    const near = this.near, want = this.want;
    near.length = 0; want.length = 0;
    const nr2 = cfg.nearR * cfg.nearR;
    const space = camH > CFG.spaceFadeTo;
    const tr2 = space ? 0 : cfg.trailR * cfg.trailR;
    const selId = L.selectedId;
    const tH = Date.now() / 3.6e6;
    const cc = this.camCarto || (this.camCarto = new Cesium.Cartographic());
    ELL.cartesianToCartographic(camPos, cc);
    const camLat = cc.latitude / D2R, camLon = cc.longitude / D2R;
    const q = S.cq;
    for (const e of L.entries.values()) {
      const d2 = e.d2;
      if (!(d2 >= 0) || e.lat == null || !e.ac) continue;
      const sel = e.ac.id === selId;
      // parked aircraft with engines off make no effects: keep the slots for the ones that do
      if ((d2 < nr2 || (sel && d2 < 4 * nr2)) && e.gs === e.gs && (sel || !e.gnd || e.gs > 1.5 || (e.model && e.fx?.running && e.fx.n1 > 0.15))) near.push(e);
      if (tr2 && (d2 < tr2 || (sel && d2 < 4 * tr2)) && !e.gnd && e.altFt > CFG.minTrailFt) {
        if (!isJet(e.ac.category, e.ac.meta?.type)) continue;
        const has = this.trailOf.has(e.ac.id);
        if (!has) {
          this.atmo.contrail(e.lat, e.lon, e.altFt, tH, this.atmo.localWeight(e.lat, e.lon, camLat, camLon), q);
          if (q.s < 0.03) continue;
        }
        rank.set(e, sel ? -1 : d2);
        want.push(e);
      }
    }
    want.sort(byRank);
    rank.clear();
    near.sort(byD2);
    if (near.length > cfg.nearMax) {
      const sel = near.find(e => e.ac.id === selId);
      near.length = cfg.nearMax;
      if (sel && !near.includes(sel)) near.push(sel);
    }
    // trails: allocate for the wanted, release the ones that fell out (with hysteresis)
    const keep = this.keepSet; keep.clear();
    const n = Math.min(want.length, cfg.trails);
    for (let i = 0; i < Math.min(want.length, cfg.trails + 6); i++) keep.add(want[i].ac.id);
    for (const s of this.trails.slots) if (s.used && !s.releasing && !keep.has(s.id)) this.trails.release(s);
    for (let i = 0; i < n; i++) {
      const e = want[i];
      if (this.trailOf.has(e.ac.id)) {
        const s = this.trailOf.get(e.ac.id);
        if (s.releasing) s.releasing = false; // back in range before it faded
        continue;
      }
      this.startTrail(e, tH, camLat, camLon);
    }
    // forget states of aircraft out of range
    if (this.states.size > 64 || this.stats.scans % 10 === 0) {
      for (const [id, st] of this.states) if (this.time - st.seen > 6) this.states.delete(id);
    }
    this.stats.scans++;
    this.stats.near = near.length;
    this.camLat = camLat; this.camLon = camLon;
  }

  state(e) {
    const id = e.ac.id;
    let st = this.states.get(id);
    if (!st) { st = new AcState(id); this.states.set(id, st); }
    return st;
  }

  /** model frame of an entry: render add-on's matrix, else the layer's model, else from the state */
  frameOf(e, st, af) {
    const F = st.F, M = F.M;
    const fxm = e.model ? e.fx?.modelMatrix : null;
    let src = null, s = 1;
    if (fxm && fxm.length === 16) { src = fxm; s = num(e.fx.scale, num(e.s, 1)); }
    else if (e.model && e.model.modelMatrix && e.model.show !== false) { src = e.model.modelMatrix; s = num(e.s, 1); }
    if (src) {
      for (let i = 0; i < 16; i++) M[i] = src[i];
      // a matrix that carries its own scale: normalise the rotation, use that scale
      const l0 = Math.hypot(M[0], M[1], M[2]);
      if (l0 > 1.02 || l0 < 0.98) {
        if (!(l0 > 1e-6)) src = null;
        else { for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) M[c * 4 + r] /= l0; s = l0; }
      }
    }
    if (!src) {
      s = 1;
      const hp = S.hp;
      hp.heading = (num(e.hdg, 0) - 90) * D2R; hp.pitch = num(e.pitch, 0) * D2R; hp.roll = num(e.roll, 0) * D2R;
      Cartesian3.fromDegrees(e.lon, e.lat, num(e.h, 0) + af.go, ELL, S.p);
      Transforms.headingPitchRollToFixedFrame(S.p, hp, ELL, undefined, S.m);
      for (let i = 0; i < 16; i++) M[i] = S.m[i];
    }
    if (!Number.isFinite(M[12] + M[13] + M[14] + M[0] + M[5] + M[10])) return null;
    F.s = clamp(num(s, 1), 0.2, 50);
    // geodetic axes at the aircraft
    S.p.x = M[12]; S.p.y = M[13]; S.p.z = M[14];
    ELL.geodeticSurfaceNormal(S.p, F.up);
    const r = Math.hypot(S.p.x, S.p.y) || 1;
    F.east.x = -S.p.y / r; F.east.y = S.p.x / r; F.east.z = 0;
    Cartesian3.cross(F.up, F.east, F.north);
    const h = num(e.hdg, 0) * D2R, ch = Math.cos(h), sh = Math.sin(h);
    F.fwdH.x = F.north.x * ch + F.east.x * sh; F.fwdH.y = F.north.y * ch + F.east.y * sh; F.fwdH.z = F.north.z * ch + F.east.z * sh;
    F.rightH.x = F.east.x * ch - F.north.x * sh; F.rightH.y = F.east.y * ch - F.north.y * sh; F.rightH.z = F.east.z * ch - F.north.z * sh;
    const gs = num(e.gs, 0), vs = e.gnd ? 0 : clamp(num(e.vs, 0), -60, 60);
    F.vel.x = F.fwdH.x * gs + F.up.x * vs; F.vel.y = F.fwdH.y * gs + F.up.y * vs; F.vel.z = F.fwdH.z * gs + F.up.z * vs;
    return F;
  }

  /** effect anchors: the fleet-derived airframe, with the render add-on's rig anchors when present */
  airframe(e) {
    const key = e.model?._type || e.ac.category;
    // per-entry memo: the lookup key only changes when the model / render rig changes
    const src = e.model ? e.fx?.exhaustMC || e.fx?.wheelsMC || null : null;
    const memo = afMemo.get(e);
    if (memo && memo.key === key && memo.src === src) return memo.af;
    const base = airframeOf(this.fleet, key, e.ac.category, e.ac.meta?.type);
    const af = this.airframeMerge(e, base);
    afMemo.set(e, { key, src, af });
    return af;
  }

  airframeMerge(e, base) {
    const fa = e.model ? fxAnchors(e.fx) : null;
    if (!fa) return base;
    let m = fa.merged;
    if (m && m.base === base) return m;
    m = Object.assign({}, base, { base });
    if (fa.engines) m.engines = fa.engines;
    if (fa.engR) m.engR = fa.engR;
    if (fa.mains?.L) m.gearL = [fa.mains.L[0], fa.mains.L[1], fa.mains.L[2] + 0.3];
    if (fa.mains?.R) m.gearR = [fa.mains.R[0], fa.mains.R[1], fa.mains.R[2] + 0.3];
    if (fa.nose) m.nose = [fa.nose[0], fa.nose[1], fa.nose[2] + 0.3];
    fa.merged = m;
    return m;
  }

  // ------------------------------------------------------------------ lighting
  updateLighting(nowMs, camH) {
    const env = this.ctx.env || {};
    const night = clamp(num(env.night, 0), 0, 1);
    const W = this.atmo.w;
    const gloom = clamp(0.5 * W.cloudCover * W.cloudCover + 0.35 * Math.max(W.rain, W.snow) + 0.2 * W.fog, 0, 0.8);
    const A = this.particles.ambient;
    const day = 1 - night;
    A.x = (0.30 + 0.12 * day) * day * (1 - gloom * 0.4) + 0.05 * night;
    A.y = (0.33 + 0.13 * day) * day * (1 - gloom * 0.4) + 0.06 * night;
    A.z = (0.38 + 0.14 * day) * day * (1 - gloom * 0.35) + 0.09 * night;
    A.w = 0.62 * (1 - gloom * 0.6);
    // contrails: fade out from space, moonlight
    this.trails.fade = 1 - smooth(CFG.spaceFadeFrom, CFG.spaceFadeTo, camH);
    if (nowMs - this._moonT > 10000 || !this._moonT) {
      this._moonT = nowMs;
      try {
        const jd = this.viewer.clock.currentTime;
        const m = Cesium.Simon1994PlanetaryPositions.computeMoonPositionInEarthInertialFrame(jd, S.q);
        const rot = Transforms.computeIcrfToFixedMatrix(jd, this._rot || (this._rot = new Cesium.Matrix3())) ||
          Transforms.computeTemeToPseudoFixedMatrix(jd, this._rot);
        Cesium.Matrix3.multiplyByVector(rot, m, this.moonDir);
        Cartesian3.normalize(this.moonDir, this.moonDir);
      } catch { /* keep the last direction */ }
    }
    const M = this.trails.moon;
    if (Number.isFinite(this.moonDir.x + this.moonDir.y + this.moonDir.z)) { M.x = this.moonDir.x; M.y = this.moonDir.y; M.z = this.moonDir.z; }
    M.w = 0.42 * Math.pow(this.atmo.moonK, 1.5) * (1 - 0.7 * W.cloudCover * (camH < 9000 ? 1 : 0.3));
  }

  // ------------------------------------------------------------------ contrails
  startTrail(e, tH, camLat, camLon) {
    const T = this.trails;
    const s = T.alloc(e.ac.id);
    if (!s) return;
    this.trailOf.set(e.ac.id, s);
    const st = this.state(e);
    st.seen = this.time;
    const af = this.airframe(e);
    const F = this.frameOf(e, st, af);
    if (!F) { this.dropTrail(s); return; }
    const wl = this.atmo.localWeight(e.lat, e.lon, camLat, camLon);
    const q = this.trailCond(e, tH, wl, s);
    // engine layout: lateral offsets (+ right), mean exhaust position
    const eng = af.engines;
    const lats = s.lats || (s.lats = [0, 0, 0, 0]);
    let ex = 0, ez = 0, n = 0;
    const order = eng.slice().sort((a, b) => a[1] - b[1]); // right (negative left) first
    for (let i = 0; i < Math.min(4, order.length); i++) { lats[i] = -order[i][1]; ex += order[i][0]; ez += order[i][2]; n++; }
    for (let i = n; i < 4; i++) lats[i] = 0;
    s.ex = n ? ex / n : -af.len * 0.1;
    s.ez = n ? ez / n : -1;
    s.nEng = Math.max(1, n);
    const wind = this.upperWindECEF(e, wl, F, S.w);
    const vSink = clamp(1.1 + af.span / 60, 1.1, 2.4);
    T.setHeader(s, s.nEng, lats, s.ez, q.opacity, vSink, (Math.PI / 8) * af.span, wind, F.up, num(e.h, 10000), Math.random());
    this.trailHead(e, F, s, S.a);
    // back-fill the trail history along the current track (strength from the altitude flown back then)
    const ft = e.altFt, vsFt = num(e.vs, 0) / FT, lat = e.lat, lon = e.lon, life = q.life;
    const atmo = this.atmo, cq = {};
    const dtc = this.commitStep(life);
    T.begin(s, S.a, F.vel, F.rightH, [q.s * this.powerK(e), q.life, q.spread], dtc,
      back => { atmo.contrail(lat, lon, ft - vsFt * back, tH, wl, cq); return cq.s * this.powerK(e); });
    s.alive = 0;
    s.lastHdg = num(e.hdg, 0);
    s.lastH = num(e.h, 0);
    s.odo += 0;
  }

  commitStep(life) { return life > 90 ? 2.0 : life > 20 ? 1.0 : 0.5; }
  powerK(e) { const vs = num(e.vs, 0); return vs > 2.5 ? 1.08 : vs < -6 ? 0.6 : vs < -2.5 ? 0.8 : 1; }

  trailCond(e, tH, wl, s) {
    const q = s.q || (s.q = { s: 0, life: 10, spread: 0.2, opacity: 0.7 });
    this.atmo.contrail(e.lat, e.lon, e.altFt, tH, wl, q);
    s.condT = this.time;
    return q;
  }

  upperWindECEF(e, wl, F, out) {
    this.atmo.upperWind(e.lat, wl, S.wind);
    const E = S.wind.e, N = S.wind.n;
    out.x = F.east.x * E + F.north.x * N; out.y = F.east.y * E + F.north.y * N; out.z = F.east.z * E + F.north.z * N;
    return out;
  }

  /** centre-line point of the engine exhausts right now (model scale) */
  trailHead(e, F, s, out) {
    const k = F.s;
    F.pt3(s.ex * k, 0, 0, out);
    return out;
  }

  updateTrails(dt, camH) {
    const T = this.trails;
    if (!this.trailOf.size && !T.slots.some(s => s.used)) return;
    const L = this.layer;
    const tH = Date.now() / 3.6e6;
    for (const s of T.slots) {
      if (!s.used) continue;
      if (s.releasing) {
        s.alive -= dt / CFG.trailFadeOut;
        if (s.alive <= 0) this.dropTrail(s);
        continue;
      }
      const e = L.entries.get(s.id);
      if (!e || e.lat == null || e.gnd) { T.release(s); continue; }
      s.alive = Math.min(1, s.alive + dt / CFG.trailFadeIn);
      const st = this.state(e);
      st.seen = this.time;
      const af = this.airframe(e);
      const F = this.frameOf(e, st, af);
      if (!F) { T.release(s); continue; }
      const wl = this.atmo.localWeight(e.lat, e.lon, this.camLat ?? e.lat, this.camLon ?? e.lon);
      if (this.time - (s.condT || 0) > 0.5) {
        this.trailCond(e, tH, wl, s);
        if (this.time - (s.windT || 0) > 5) { s.windT = this.time; T.setWind(s, this.upperWindECEF(e, wl, F, S.w), num(e.h, 10000)); }
      }
      const q = s.q;
      const head = this.trailHead(e, F, s, S.a);
      // keep float precision: re-centre once the aircraft is far from the trail centre
      if (Cartesian3.distanceSquared(head, s.center) > 2.5e5 * 2.5e5) T.recenter(s, head);
      const strength = q.s * this.powerK(e);
      // odometer (metres flown) for the along-trail texture
      const moved = Cartesian3.distance(head, s.last);
      const odo = s.odo + (moved < 5000 ? moved : 0);
      T.setHead(s, head, F.rightH, odo, strength, q.life, q.spread, F.s);
      const hdg = num(e.hdg, 0);
      let dh = Math.abs(hdg - s.lastHdg); if (dh > 180) dh = 360 - dh;
      const dtc = this.commitStep(q.life);
      if (this.time - s.lastT >= dtc || dh > 1.2 || Math.abs(num(e.h, 0) - s.lastH) > 25 || moved > 600) {
        s.odo = odo;
        T.commit(s, head, F.rightH, odo, strength, q.life, q.spread, F.s);
        s.lastHdg = hdg; s.lastH = num(e.h, 0);
      }
    }
  }

  // ------------------------------------------------------------------ near-field effects
  updateNear(dt, camPos, nowMs) {
    const near = this.near, L = this.layer, cfg = this.cfg;
    const P = this.particles;
    if (cfg.haze) this.haze.begin();
    if (!near.length || dt <= 0) { if (cfg.haze) this.haze.commit(nowMs); this.stats.plumes = this.haze.n; return; }
    // particle batch centre + wind
    if (!(P.center.x === P.center.x) || Cartesian3.distanceSquared(P.center, camPos) > 6e4 * 6e4) P.recenter(camPos);
    this.atmo.surfaceWind(this.time, S.wind);
    const up = P.up;
    const r = Math.hypot(P.center.x, P.center.y) || 1;
    const ex = -P.center.y / r, ey = P.center.x / r;
    // north = up x east
    const nx = up.y * 0 - up.z * ey, ny = up.z * ex - up.x * 0, nz = up.x * ey - up.y * ex;
    P.wind.x = ex * S.wind.e + nx * S.wind.n; P.wind.y = ey * S.wind.e + ny * S.wind.n; P.wind.z = nz * S.wind.n;
    const fr = this.scene.camera.frustum;
    P.view.w = (2 * Math.tan((fr.fovy || 1) / 2)) / Math.max(200, this.scene.drawingBufferHeight || 860);
    let plumes = 0;
    for (let i = 0; i < near.length; i++) {
      const e = near[i];
      if (L.entries.get(e.ac?.id) !== e || e.lat == null) continue;
      const st = this.state(e);
      const af = this.airframe(e);
      const F = this.frameOf(e, st, af);
      if (!F) continue;
      st.seen = this.time;
      this.derive(e, st, dt);
      if (F.s > CFG.maxScale) { st.prev.clear(); continue; }
      const d = Math.sqrt(num(e.d2, 1e12));
      const lod = clamp(1.7 - d / 2600, 0.3, 1);
      try {
        this.emitGround(e, st, F, af, dt, lod);
        this.emitAir(e, st, F, af, dt, lod);
        if (cfg.haze && d < CFG.hazeRange && F.s < 1.5) plumes += this.plumes(e, st, F, af, camPos);
      } catch (err) {
        // never let one aircraft's odd state stop the frame
        if (!this._warned) { this._warned = true; console.warn("[aircraftfx] effect update skipped:", err?.message || err); }
      }
      st.prevAgl = st.agl;
    }
    if (cfg.haze) this.haze.commit(nowMs);
    this.stats.plumes = this.haze.n;
  }

  /** flight phase, power, flaps, touchdown detection (render add-on's entry.fx wins when present) */
  derive(e, st, dt) {
    const t = this.time;
    const gs = num(e.gs, 0), vs = e.gnd ? 0 : num(e.vs, 0);
    if (st.lastT && dt > 0) st.acc += ((gs - st.gs) / dt - st.acc) * Math.min(1, dt * 1.5);
    st.gs = gs; st.vs = vs; st.lastT = t;
    let agl = num(e.agl, NaN);
    if (!Number.isFinite(agl)) {
      let g = 0;
      try { g = num(this.ctx.heights?.groundAt?.(e.lat, e.lon), 0); } catch { g = 0; }
      agl = num(e.h, 0) - g;
    }
    st.agl = e.gnd ? 0 : clamp(agl, 0, 2e4);
    if (e.gnd) {
      if (st.gnd === false) { st.gndT = t; if (gs > 35 && t - st.touchT > 30) st.touchPend = t; }
      st.gnd = true;
    } else {
      if (st.gnd === true) st.liftT = t;
      st.gnd = false; st.airT = t;
      // feeds that flag "on ground" late: touchdown seen as the wheels reaching the runway
      if (st.prevAgl > 2.5 && agl < 0.8 && vs < -0.3 && gs > 40 && t - st.touchT > 30) st.touchPend = t;
    }
    // the visual touchdown: wheels on the runway after the on-ground flag (the drawn height eases down)
    if (st.touchPend && (num(e.agl, 0) < 1.2 || t - st.touchPend > 2.5)) { st.touchT = t; st.touchPend = 0; this.stats.touches = (this.stats.touches || 0) + 1; }
    const f = e.model ? e.fx : null;
    const fp = f && typeof f.phase === "string" ? f.phase : "";
    const sinceLift = f && f.liftoffT > 0 ? (Date.now() - f.liftoffT) / 1000 : t - st.liftT;
    if (f && f.liftoffT > 0) st.liftT = t - sinceLift;
    let ph;
    const ag = st.agl;
    if (fp) {
      if (fp === "parked") ph = "parked";
      else if (fp === "taxi") ph = "taxi";
      else if (fp === "takeoff") ph = e.gnd ? "takeoff" : "climbout";
      else if (fp === "landing") ph = e.gnd ? "landing" : ag < 35 ? "flare" : "approach";
      else if (fp === "climb") ph = sinceLift < 25 && ag < 450 ? "climbout" : ag < 1300 ? "climb" : "air";
      else if (fp === "approach") ph = ag < 1300 ? "approach" : "air";
      else ph = e.gnd ? (gs < 1.5 ? "parked" : "taxi") : "air";
    } else if (e.gnd) {
      if (gs < 1.5) ph = "parked";
      else if (gs < 20) ph = "taxi";
      else if (st.acc > 0.35) ph = "takeoff";
      else if (st.acc < -0.35) ph = "landing";
      else if (st.phase === "takeoff" || st.phase === "landing") ph = st.phase;
      else ph = t - st.touchT < 150 || t - st.airT < 150 ? "landing" : "takeoff";
    } else {
      if (sinceLift < 25 && ag < 450) ph = "climbout";
      else if (ag < 35 && vs < -0.2) ph = "flare";
      else if (ag < 1300 && vs < -1.5) ph = "approach";
      else if (ag < 1300 && vs > 2) ph = "climb";
      else ph = "air";
    }
    st.phase = ph;
    let pw = ph === "takeoff" ? 1 : ph === "climbout" ? 0.95 : ph === "climb" ? 0.85 : ph === "taxi" ? 0.32
      : ph === "landing" ? (gs > 28 ? 0.6 : 0.3) : ph === "approach" ? 0.42 : ph === "flare" ? 0.3 : ph === "parked" ? 0 : 0.6;
    st.reverse = 0;
    if (f) {
      const n1 = num(f.n1, NaN), rv = num(f.reverser, 0);
      if (f.running === false) pw = 0;
      else if (Number.isFinite(n1)) pw = clamp((n1 - 0.2) / 0.75, 0, 1.05);
      st.reverse = clamp(rv, 0, 1);
      if (st.reverse > 0.3 && e.gnd) pw = Math.max(pw, 0.45 * st.reverse);
    } else if (ph === "landing" && gs > 28) st.reverse = 0.8;
    st.power = pw;
    const fl = num(f?.flaps, NaN);
    st.flaps = Number.isFinite(fl) ? clamp(fl > 1 ? fl / 30 : fl, 0, 1)
      : (ph === "approach" || ph === "flare" || ph === "landing" ? 1 : ph === "takeoff" || ph === "climbout" ? 0.6 : 0);
  }

  // ------------------------------------------------------------------ emitters
  /** n particles along the emitter's path since last frame (sub-frame positions, fractional carry) */
  emitN(st, key, rate, dt) {
    let a = (st.accum.get(key) || 0) + rate * dt;
    let n = a | 0;
    a -= n;
    st.accum.set(key, a);
    if (this.spawned + n > CFG.spawnPerFrame) n = Math.max(0, CFG.spawnPerFrame - this.spawned);
    this.spawned += n;
    return n;
  }

  /** previous position of an emitter (reset when it jumped) -> S.b; returns false when fresh */
  prevOf(st, key, cur) {
    let p = st.prev.get(key);
    if (!p) { p = new Float64Array(4); st.prev.set(key, p); p[3] = -1; }
    const fresh = p[3] < 0 || this.time - p[3] > 0.6 || (cur.x - p[0]) ** 2 + (cur.y - p[1]) ** 2 + (cur.z - p[2]) ** 2 > 2500;
    if (fresh) { S.b.x = cur.x; S.b.y = cur.y; S.b.z = cur.z; }
    else { S.b.x = p[0]; S.b.y = p[1]; S.b.z = p[2]; }
    p[0] = cur.x; p[1] = cur.y; p[2] = cur.z; p[3] = this.time;
    return !fresh;
  }

  emitGround(e, st, F, af, dt, lod) {
    const P = this.particles, cfg = this.cfg, W = this.atmo.w;
    const k = Math.min(F.s, CFG.maxScale), kS = (af.span / 35) * k;
    const gs = st.gs;
    const G = F.up, fwd = F.fwdH, right = F.rightH;
    const fresh = this.time - st.touchT;
    // ---- tyre smoke burst at touchdown (+ thin wisps for a moment)
    if (fresh < 1.6 && gs > 20) {
      const wetK = 1 - 0.75 * W.wet;
      const burst = fresh < 0.45;
      const rate = (burst ? 120 : 18) * cfg.rate * lod;
      const kG = Math.sqrt(kS * k); // smoke scales with the bogie, not the wingspan
      for (let side = 0; side < 2; side++) {
        const key = side ? "smR" : "smL";
        F.pt(side ? af.gearR : af.gearL, k, S.p);
        const n = this.emitN(st, key, rate, dt);
        const had = this.prevOf(st, key, S.p);
        const sg = side ? 1 : -1; // +1 = right
        for (let i = 0; i < n; i++) {
          const f = had ? (i + Math.random()) / Math.max(1, n) : 0;
          const px = S.b.x + (S.p.x - S.b.x) * f + right.x * sg * rnd(-0.6, 0.6) * k + fwd.x * rnd(-1, 1) * k;
          const py = S.b.y + (S.p.y - S.b.y) * f + right.y * sg * rnd(-0.6, 0.6) * k + fwd.y * rnd(-1, 1) * k;
          const pz = S.b.z + (S.p.z - S.b.z) * f + right.z * sg * rnd(-0.6, 0.6) * k + fwd.z * rnd(-1, 1) * k;
          // dragged along by the spinning-up tyre, then left to drift and spread with the wind
          const fv = gs * rnd(0.08, 0.26), lv = sg * rnd(0.3, 2.2) * k, uv = rnd(0.4, 1.6) * k;
          P.spawn(px, py, pz,
            fwd.x * fv + right.x * lv + G.x * uv, fwd.y * fv + right.y * lv + G.y * uv, fwd.z * fv + right.z * lv + G.z * uv,
            rnd(3.5, 7.5) * (burst ? 1 : 0.6), rnd(0.6, 1.0) * kG, rnd(3, 6) * kG * (burst ? 1 : 0.7), 0.5,
            KIND.SMOKE, rnd(0.34, 0.56) * wetK * (burst ? 1 : 0.5), rnd(0.88, 1.0), 0);
        }
        // wet runway: the touchdown throws a sheet of water instead
        if (W.wet > 0.2 && burst) {
          const m = this.emitN(st, key + "w", 90 * W.wet * cfg.rate * lod, dt);
          for (let i = 0; i < m; i++) {
            const lv = sg * rnd(2, 7) * k, uv = rnd(2, 6) * k, fv = gs * rnd(0.1, 0.3);
            P.spawn(S.p.x, S.p.y, S.p.z, fwd.x * fv + right.x * lv + G.x * uv, fwd.y * fv + right.y * lv + G.y * uv, fwd.z * fv + right.z * lv + G.z * uv,
              rnd(0.9, 1.6), 0.5 * kS, rnd(2.5, 4.5) * kS, 0.4, KIND.SPRAY, 0.45 * W.wet, 1, 0);
          }
        }
      }
    }
    if (!e.gnd) return;
    // ---- runway spray + mist on wet ground (take-off / landing roll, fast taxi)
    const wet = W.wet;
    if (wet > 0.12 && gs > 16) {
      const q = clamp((gs - 10) / 55, 0.1, 1.25);
      const wheels = [[af.gearL, -1, 1], [af.gearR, 1, 1], [af.nose, 0, 0.4]];
      for (let w = 0; w < 3; w++) {
        const [anchor, sg, share] = wheels[w];
        const key = w === 0 ? "spL" : w === 1 ? "spR" : "spN";
        F.pt(anchor, k, S.p);
        const had = this.prevOf(st, key, S.p);
        const n = this.emitN(st, key, 170 * wet * q * share * cfg.rate * lod, dt);
        for (let i = 0; i < n; i++) {
          const f = had ? Math.random() : 0;
          const lj = (sg || rnd(-1, 1)) * rnd(0, 0.9) * k;
          const px = S.b.x + (S.p.x - S.b.x) * f + right.x * lj, py = S.b.y + (S.p.y - S.b.y) * f + right.y * lj, pz = S.b.z + (S.p.z - S.b.z) * f + right.z * lj;
          // a rooster tail: thrown up and out of the tyre, left behind as the aircraft rolls on
          const fv = gs * rnd(0.04, 0.2), lv = (sg || rnd(-1, 1)) * rnd(1.5, 7) * k * (0.5 + 0.5 * q), uv = rnd(2.5, 7) * k * (0.5 + 0.6 * q);
          P.spawn(px, py, pz, fwd.x * fv + right.x * lv + G.x * uv, fwd.y * fv + right.y * lv + G.y * uv, fwd.z * fv + right.z * lv + G.z * uv,
            rnd(1.1, 2.0), rnd(1.0, 1.6) * kS, rnd(4, 7) * kS * (0.6 + 0.4 * q), 0.3, KIND.SPRAY, rnd(0.26, 0.42) * wet * (0.45 + 0.55 * q), rnd(0.97, 1.06), 1.7);
        }
        const m = this.emitN(st, key + "m", 32 * wet * q * share * cfg.rate * lod, dt);
        for (let i = 0; i < m; i++) {
          const f = had ? Math.random() : 0;
          const px = S.b.x + (S.p.x - S.b.x) * f, py = S.b.y + (S.p.y - S.b.y) * f, pz = S.b.z + (S.p.z - S.b.z) * f;
          const fv = gs * rnd(0.04, 0.14), lv = (sg || rnd(-1, 1)) * rnd(0.5, 2.5) * k, uv = rnd(0.6, 1.8) * k;
          P.spawn(px, py, pz, fwd.x * fv + right.x * lv + G.x * uv, fwd.y * fv + right.y * lv + G.y * uv, fwd.z * fv + right.z * lv + G.z * uv,
            rnd(2.6, 4.2), rnd(1.6, 2.4) * kS, rnd(7, 11) * kS * (0.6 + 0.4 * q), 0.6, KIND.MIST, rnd(0.1, 0.17) * wet * (0.45 + 0.55 * q), 1.03, 0);
        }
      }
      // engine blast picking up the water behind the engines (take-off power, reverse thrust)
      const rev = st.reverse > 0.3 && st.phase === "landing";
      const pw = st.phase === "takeoff" ? st.power : rev && gs > 25 ? 0.55 * st.reverse : 0;
      if (pw > 0.2) {
        const eng = af.engines;
        for (let j = 0; j < eng.length; j++) {
          const en = eng[j];
          const key = `en${j}`;
          // ground point behind (or, reversing, ahead of) the exhaust
          F.pt3((en[0] - (rev ? -af.engR * 2 : af.engR * 4)) * k, en[1] * k, -af.go * k, S.p);
          const had = this.prevOf(st, key, S.p);
          const n = this.emitN(st, key, 46 * wet * pw * cfg.rate * lod, dt);
          for (let i = 0; i < n; i++) {
            const f = had ? Math.random() : 0;
            const back = rev ? -rnd(2, 8) : rnd(3, 16);
            const px = S.b.x + (S.p.x - S.b.x) * f - fwd.x * back * k, py = S.b.y + (S.p.y - S.b.y) * f - fwd.y * back * k, pz = S.b.z + (S.p.z - S.b.z) * f - fwd.z * back * k;
            const bv = (rev ? -rnd(4, 12) : rnd(14, 30)) * pw * k, lv = rnd(-4, 4) * k, uv = rnd(1.2, 3.8) * k;
            P.spawn(px, py, pz, -fwd.x * bv + right.x * lv + G.x * uv, -fwd.y * bv + right.y * lv + G.y * uv, -fwd.z * bv + right.z * lv + G.z * uv,
              rnd(2, 3.2), rnd(2, 3) * kS, rnd(8, 13) * kS, 0.8, KIND.MIST, rnd(0.14, 0.24) * wet * pw, 1, 0);
          }
        }
      }
    }
  }

  emitAir(e, st, F, af, dt, lod) {
    const P = this.particles, cfg = this.cfg, W = this.atmo.w;
    const ph = st.phase, t = this.time;
    const k = Math.min(F.s, CFG.maxScale), kS = (af.span / 35) * k;
    const gs = st.gs;
    if (gs < 25) return;
    const G = F.up;
    // ---- lift: when the wing works hard and slow
    let lift = 0;
    if (ph === "climbout") lift = t - st.liftT < 4 ? 1.25 : 0.95 * (1 - smooth(150, 450, st.agl));
    else if (ph === "flare") lift = 1.1;
    else if (ph === "approach") lift = 0.75 * (1 - smooth(700, 1300, st.agl));
    else if (ph === "climb") lift = 0.5 * (1 - smooth(600, 1300, st.agl));
    else if (ph === "takeoff" && gs > 55 && st.acc > 0.2) lift = smooth(55, 75, gs) * 0.9; // rotating
    else if (ph === "landing" && t - st.touchT < 2) lift = 0.6;
    const hum = W.hum;
    const kv = hum * lift;
    // ---- wingtip / flap-tip vortex condensation
    if (kv > 0.06) {
      const spacing = cfg.spacing / lod;
      const vel = F.vel;
      const ax = F.axis(0, S.f); // body forward = vortex axis
      const srcs = st.flaps > 0.2 ? 4 : 2;
      for (let i = 0; i < srcs; i++) {
        const anchor = i === 0 ? af.tipL : i === 1 ? af.tipR : i === 2 ? af.flapL : af.flapR;
        const key = i === 0 ? "vxL" : i === 1 ? "vxR" : i === 2 ? "vfL" : "vfR";
        F.pt(anchor, k, S.p);
        const had = this.prevOf(st, key, S.p);
        if (!had) continue;
        const dist = Cartesian3.distance(S.p, S.b);
        const flap = i >= 2;
        const kk = kv * (flap ? 1.15 * st.flaps : 1);
        if (kk < 0.05) continue;
        let n = Math.min(80, Math.floor(dist / spacing + (st.accum.get(key) || 0)));
        st.accum.set(key, (dist / spacing + (st.accum.get(key) || 0)) - n);
        if (this.spawned + n > CFG.spawnPerFrame) n = Math.max(0, CFG.spawnPerFrame - this.spawned);
        this.spawned += n;
        for (let j = 0; j < n; j++) {
          const f = (j + Math.random()) / Math.max(1, n);
          P.spawn(S.b.x + (S.p.x - S.b.x) * f, S.b.y + (S.p.y - S.b.y) * f, S.b.z + (S.p.z - S.b.z) * f,
            ax.x * 0.7 - G.x * 0.3, ax.y * 0.7 - G.y * 0.3, ax.z * 0.7 - G.z * 0.3,
            (0.3 + 0.95 * kk) * rnd(0.75, 1.2), 0.22 * kS, (0.55 + 0.55 * kk) * kS * rnd(0.8, 1.2), -1,
            KIND.VORTEX, clamp(0.3 * kk, 0, 0.55) * rnd(0.7, 1.1), rnd(0.96, 1.04), flap ? 2.0 : 2.6);
        }
      }
      // ---- over-wing vapour sheet (rotation, flare, humid approach)
      if (cfg.vapor && hum > 0.45 && (ph === "climbout" && t - st.liftT < 7 || ph === "flare" || (ph === "approach" && hum > 0.75) || lift > 1)) {
        const kw = (hum - 0.35) * Math.min(1.2, lift);
        const wg = af.wing;
        for (let side = 0; side < 2; side++) {
          const n = this.emitN(st, side ? "owR" : "owL", 200 * kw * cfg.rate * lod, dt);
          const sg = side ? -1 : 1; // model left = +y
          for (let j = 0; j < n; j++) {
            const u = rnd(0.1, 0.8);
            const y = wg.rootY + (wg.tipY - wg.rootY) * u;
            const le = wg.rootLE + (wg.tipLE - wg.rootLE) * u, c = wg.rootC + (wg.tipC - wg.rootC) * u;
            const z = wg.rootZ + (wg.tipZ - wg.rootZ) * u + 0.25 + c * 0.06;
            F.pt3((le - c * rnd(0.12, 0.92)) * k, sg * y * k, z * k, S.p);
            P.spawn(S.p.x, S.p.y, S.p.z, F.vel.x * 0.97, F.vel.y * 0.97, F.vel.z * 0.97,
              rnd(0.1, 0.22), c * 0.35 * k, c * 0.55 * k, -1, KIND.VAPOR, clamp(0.17 * kw, 0, 0.3) * rnd(0.6, 1.1), 1, 1.6);
          }
        }
      }
    }
    // ---- light rain mist behind aircraft taking off / landing in rain
    const rain = Math.max(W.rain, W.snow * 0.5);
    if (rain > 0.2 && st.agl < 650 && (ph === "climbout" || ph === "climb" || ph === "approach" || ph === "flare")) {
      const kr = (rain - 0.1) * (1 - smooth(250, 650, st.agl)) * (ph === "climbout" || ph === "climb" ? 1 : 0.7);
      const srcs = [af.tipL, af.tipR, af.flapL, af.flapR];
      for (let i = 0; i < 4; i++) {
        const key = `rm${i}`;
        F.pt(srcs[i], k, S.p);
        const had = this.prevOf(st, key, S.p);
        const n = this.emitN(st, key, 26 * kr * cfg.rate * lod, dt);
        for (let j = 0; j < n; j++) {
          const f = had ? Math.random() : 0;
          P.spawn(S.b.x + (S.p.x - S.b.x) * f, S.b.y + (S.p.y - S.b.y) * f, S.b.z + (S.p.z - S.b.z) * f,
            -G.x * 1.2, -G.y * 1.2, -G.z * 1.2,
            rnd(1.3, 2.4), 1.2 * kS, rnd(5, 8) * kS, -1, KIND.MIST, clamp(0.1 * kr, 0, 0.12) * rnd(0.7, 1.2), 0.97, 0);
        }
      }
    }
  }

  /** heat-haze plumes behind the engines; returns how many were added */
  plumes(e, st, F, af, camPos) {
    const ph = st.phase;
    let pw = 0;
    if (ph === "taxi") pw = 0.3 + 0.5 * clamp(st.power - 0.1, 0, 1);
    else if (ph === "takeoff") pw = clamp(st.power, 0.5, 1);
    else if (ph === "landing") pw = st.reverse > 0.3 ? 0.55 : 0.3;
    else if (ph === "climbout") pw = 0.95 * (1 - smooth(40, 160, st.agl));
    else if (ph === "parked" && st.power > 0.05) pw = 0.3;
    if (pw < 0.05) return 0;
    const cat = e.ac.category;
    if (cat === "light" || cat === "heli") return 0;
    const eng = af.engines;
    const k = F.s;
    const ax = F.axis(0, S.f);
    let n = 0;
    for (let j = 0; j < eng.length; j++) {
      const en = eng[j];
      F.pt3(en[0] * k, en[1] * k, en[2] * k, S.a);
      const len = af.engR * (9 + 17 * pw) * k * (cat === "turboprop" ? 0.6 : 1);
      S.q.x = S.a.x - ax.x * len - F.up.x * len * 0.03;
      S.q.y = S.a.y - ax.y * len - F.up.y * len * 0.03;
      S.q.z = S.a.z - ax.z * len - F.up.z * len * 0.03;
      this.haze.add(S.a, S.q, af.engR * 0.7 * k, af.engR * (1.9 + 2.3 * pw) * k, 0.45 + 0.55 * pw, st.seed + j * 0.37, camPos);
      n++;
    }
    return n;
  }

  destroy() {
    this.offQ?.();
    this.haze.destroy();
    try { this.scene.primitives.remove(this.trails); } catch { /* gone */ }
    try { this.scene.primitives.remove(this.particles); } catch { /* gone */ }
  }
}

const byD2 = (a, b) => a.d2 - b.d2;
// side tables: layer entries are read-only for this add-on
const rank = new Map();
const byRank = (a, b) => rank.get(a) - rank.get(b);
const afMemo = new WeakMap();
