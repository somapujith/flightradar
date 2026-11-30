// Per-aircraft visual state ("fx") derived from the live state, and the translucent light FX models.
//
// updateFx(e, now, ...) turns what the feed knows (on-ground flag, ground speed, vertical speed,
// height above ground) into what a spotter would see: flight phase, gear (8 s retraction a few
// seconds after lift-off), flaps (take-off setting, retracted by ~3,000 ft, progressive on approach),
// ground spoilers + reversers on the landing roll, engine spool, nose-wheel steering, rotation /
// climb attitude / flare and the light plan (landing, taxi, strobes, beacon, nav, logo, cabin).
// The result lives on the layer entry as e.fx (documented at the top of aircraftLayer.js).
//
// FxModels keeps a small pool of unlit translucent glTFs (one per close aircraft with lights on or
// spinning propellers): soft volumetric landing / taxi light cones, the light pool they throw on
// the runway / taxiway, and blurred propeller discs. They never cast shadows and are only created
// for aircraft near the camera, so the cost beyond model range is zero.
import * as Cesium from "cesium";
import { clamp } from "../core/geo.js";
import { FX } from "./aircraftRig.js";

const KT = 0.514444, FT = 0.3048;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const approach = (v, target, up, down, dt) => (target > v ? Math.min(target, v + up * dt) : Math.max(target, v - down * dt));

// rotation speed (kt), take-off flap setting (0..1), rotation pitch (deg), approach speed (kt)
const PERF = {
  heavy: { vr: 160, to: 0.42, rot: 8.5, vapp: 150 }, wide: { vr: 150, to: 0.38, rot: 9, vapp: 145 },
  narrow: { vr: 140, to: 0.36, rot: 10, vapp: 138 }, regional: { vr: 128, to: 0.36, rot: 10, vapp: 130 },
  turboprop: { vr: 105, to: 0.3, rot: 8, vapp: 115 }, bizjet: { vr: 115, to: 0.3, rot: 10, vapp: 120 },
  light: { vr: 55, to: 0.2, rot: 7, vapp: 65 }, heli: { vr: 0, to: 0, rot: 0, vapp: 60 },
};
// strobe patterns: Airbus / most types double flash, Boeing single flash
const SINGLE_STROBE = /b737|b787|b789|b744/;

/** fresh fx record (shape documented in aircraftLayer.js) */
export function newFx() {
  return {
    t: 0, init: false, phase: "parked", onGround: true, agl: 0,
    gear: 1, gearT: 1, flaps: 0, spoilers: 0, reverser: 0, n1: 0, running: false, steerDeg: 0,
    fanAngle: 0, fanBlur: 0, propAngle: 0, propBlur: 0,
    pitchDeg: 0, bankDeg: 0, liftM: 0, gamma: 0,
    liftoffT: 0, touchdownT: 0, moveT: -1e9,
    cabin: 0,
    lights: { nav: true, beacon: false, strobe: false, landing: false, taxi: false, logo: false, landingI: 0, taxiI: 0, strobeL: 0, strobeR: 0, strobeTail: 0, beaconTop: 0, beaconBot: 0, flashT: 0 },
    enginesMC: [], wheelsMC: [], wingtipsMC: [], modelMatrix: new Cesium.Matrix4(), scale: 1,
    _gs: 0, _gsS: 0, _acc: 0, _rev: 0, _lat: null, _lon: null, pushback: false, _hdg: null, _yaw: 0, _strobeOn: false,
  };
}

/**
 * Advance one aircraft's visual state. e: layer entry (sampled live state on it), cat: category
 * (CATEGORY_INFO model key), rig: rig info (aircraftRig.js) or null, key: model key, night 0..1.
 */
export function updateFx(e, now, cat, rig, key, night) {
  const f = e.fx || (e.fx = newFx());
  if (f.t && now - f.t > 5000) f.init = false; // model re-acquired after a while: settle again, no replay
  const dt = f.t ? clamp((now - f.t) / 1000, 0, 0.25) : 0;
  f.t = now;
  const P = PERF[cat] || PERF.narrow;
  const gnd = !!e.gnd, gs = e.gs || 0, kt = gs / KT;
  const agl = Number.isFinite(e.agl) ? Math.max(0, e.agl) : gnd ? 0 : (e.altFt || 0) * FT;
  const aglFt = agl / FT, vsFpm = (e.vs || 0) / FT * 60;
  f.agl = agl;
  // ground speed trend (s^-2), lightly smoothed: separates take-off rolls from landing rolls
  if (dt > 0) {
    const a = (gs - f._gs) / dt;
    f._acc += (clamp(a, -6, 6) - f._acc) * Math.min(1, dt * 0.7);
    f._gsS += (gs - f._gsS) * Math.min(1, dt * 0.6);
  } else f._gsS = gs;
  f._gs = gs;
  const ktS = f._gsS / KT; // smoothed: ground phases ignore position-blend speed spikes
  // heading rate (deg/s) for nose-wheel steering
  if (f._hdg != null && dt > 0) {
    let dh = e.hdg - f._hdg; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
    f._yaw += (clamp(dh / dt, -30, 30) - f._yaw) * Math.min(1, dt * 4);
  }
  f._hdg = e.hdg;
  // pushback: drawn motion opposite to the nose (the drawn heading itself is held by groundfx)
  if (gnd && f._lat != null && dt > 0) {
    const dN = (e.lat - f._lat) * 111320, dE = (e.lon - f._lon) * 111320 * Math.cos(e.lat * Math.PI / 180);
    const sp = Math.hypot(dN, dE) / dt;
    if (sp > 0.25) {
      let d = Math.atan2(dE, dN) * 180 / Math.PI - e.hdg; d = ((d % 360) + 540) % 360 - 180;
      f._rev += ((Math.abs(d) > 120 ? 1 : 0) - f._rev) * Math.min(1, dt * 2);
    } else f._rev *= 1 - Math.min(1, dt * 0.3);
  } else if (!gnd) f._rev = 0;
  f._lat = e.lat; f._lon = e.lon;
  f.pushback = gnd && f._rev > 0.6;
  if (gs > 1 || !gnd) f.moveT = now;
  // ground / air transitions
  // (a touchdown needs landing speed: a track that reappears on the ground after a data gap is not one)
  if (f.init && f.onGround !== gnd) { if (!gnd) f.liftoffT = now; else if (kt > 50) f.touchdownT = now; }
  f.onGround = gnd;
  const sinceTd = f.touchdownT ? (now - f.touchdownT) / 1000 : 1e9, sinceLo = f.liftoffT ? (now - f.liftoffT) / 1000 : 1e9;
  f.running = !gnd || gs > 1 || !!e.lights?.beacon || now - f.moveT < 90000;

  // ---- phase
  let phase;
  if (gnd) {
    if (ktS < 1.5) phase = f.running ? "taxi" : "parked";
    else if (ktS < 38) phase = "taxi";
    else if (f._acc > 0.25) phase = "takeoff";
    else if (f._acc < -0.25) phase = "landing";
    else phase = sinceTd < 60 ? "landing" : f.phase === "landing" ? "landing" : "takeoff";
  } else if (sinceLo < 150 && aglFt < 3500 && vsFpm > -300) phase = "climb";
  else if (aglFt < 1000 && vsFpm < -150) phase = "landing";
  else if (aglFt < 4000 && (vsFpm < -250 || (kt < 200 && vsFpm < 300))) phase = "approach";
  else if (vsFpm > 400) phase = "climb";
  else if (vsFpm < -400) phase = aglFt < 9000 && kt < 230 ? "approach" : "descent";
  else phase = "cruise";
  f.phase = phase;
  const taxiIn = gnd && sinceTd < 900;

  // ---- gear: down on the ground / approach; up a few seconds after lift-off (positive climb)
  let gearT = f.gearT;
  if (gnd) gearT = 1;
  else if (phase === "climb" && sinceLo > 3 && vsFpm > 100) gearT = 0;
  else if (phase === "landing" || (aglFt < 2000 && (vsFpm < -100 || kt < 180) && vsFpm < 400)) gearT = 1;
  else if (aglFt > 2500 || phase === "cruise" || phase === "descent") gearT = 0;
  f.gearT = gearT;
  // ---- flaps (0..1)
  let flapT = 0;
  if (gnd) {
    if (phase === "takeoff") flapT = P.to;
    else if (phase === "landing") flapT = kt > 50 ? f.flaps : 0;
    else if (phase === "taxi") flapT = taxiIn ? 0 : P.to;
  } else if (phase === "climb" && sinceLo < 600) flapT = kt > 230 ? 0 : P.to * (1 - smooth(1200, 3000, aglFt));
  else if (phase === "approach" || phase === "landing" || (phase === "descent" && aglFt < 8000)) {
    const fa = aglFt < 1500 ? 1 : aglFt < 2300 ? 0.62 : aglFt < 3300 ? 0.4 : aglFt < 5500 ? 0.18 : 0;
    const fs = kt < 150 ? 1 : kt < 165 ? 0.62 : kt < 185 ? 0.4 : kt < 215 ? 0.18 : 0;
    flapT = Math.max(fa, fs);
  }
  // ---- ground spoilers + reversers on the landing roll
  const roll = gnd && phase === "landing";
  const decel = sinceTd < 60 || f._acc < -0.5;
  const spoilT = roll && kt > 35 && decel ? 1 : 0;
  const revT = roll && kt > 70 && (sinceTd < 30 || f._acc < -1) ? 1 : 0;
  // ---- engine spool (N1-like 0..1)
  const n1T = !f.running ? 0 : phase === "takeoff" ? 0.95 : phase === "climb" ? 0.9 : phase === "cruise" ? 0.82 : phase === "descent" ? 0.34
    : phase === "approach" ? 0.5 : phase === "landing" ? (gnd ? 0.25 + 0.5 * f.reverser : 0.45) : 0.24 + (kt > 3 ? 0.04 : 0);

  if (!f.init) {
    // first sight: settle instantly (no gear dropping on screen)
    f.init = true;
    f.gear = f.gearAnim = gearT; f.flaps = flapT; f.spoilers = spoilT; f.reverser = revT; f.n1 = n1T;
    f.pitchDeg = 0;
  }
  f.gearAnim = approach(f.gearAnim, gearT, 1 / 10, 1 / 8, dt); // extension ~10 s, retraction ~8 s
  f.gear = f.gearAnim * f.gearAnim * (3 - 2 * f.gearAnim);
  f.flaps = approach(f.flaps, flapT, 1 / 13, 1 / 15, dt);
  f.spoilers = approach(f.spoilers, spoilT, 1.4, 0.35, dt);
  f.reverser = approach(f.reverser, revT, 0.9, 0.45, dt);
  f.n1 = approach(f.n1, n1T, 0.2, 0.1, dt);
  // fans: idle visibly turning, high power a blurred disc; windmilling when shut down
  const rev = f.n1 > 0.02 ? 0.2 + 3.4 * f.n1 : 0.05;
  f.fanAngle = (f.fanAngle + rev * 6.2832 * dt) % 6.2832;
  f.fanBlur = smooth(0.18, 0.62, f.n1);
  const propRev = f.n1 > 0.02 ? 0.6 + 4 * f.n1 : 0.03;
  f.propAngle = (f.propAngle + propRev * 6.2832 * dt) % 6.2832;
  f.propBlur = rig?.info?.props?.length ? smooth(0.06, 0.2, f.n1) : 0;
  // nose-wheel steering from the turn rate (bicycle model), ground only
  const wb = rig?.wheelbase || 12;
  const steerT = gnd && !f.pushback && gs > 0.8 && kt < 40 ? clamp(Math.atan((wb * f._yaw * Math.PI / 180) / Math.max(gs, 1.5)) * 180 / Math.PI, -65, 65) : 0;
  f.steerDeg += (steerT - f.steerDeg) * Math.min(1, dt * 3);

  // ---- attitude: rotation on the roll, flight path + angle of attack in the air, flare
  let pitchT = 0;
  const vr = P.vr;
  if (gnd) {
    if (phase === "takeoff" && vr > 0 && kt > vr * 0.96) pitchT = P.rot * smooth(vr * 0.96, vr * 1.06, kt);
    else if (phase === "landing" && sinceTd < 4) pitchT = f.pitchDeg; // hold, then lower the nose
  } else {
    const g = Math.atan2(e.vs || 0, Math.max(gs, 30)) * 180 / Math.PI;
    f.gamma += (g - f.gamma) * Math.min(1, dt * 1.2);
    const aoa = clamp(1.4 + 5.2 * (P.vapp / Math.max(kt, 60)) ** 2 - 2.4 * f.flaps, 0.8, 9);
    pitchT = f.gamma + aoa;
    if (phase === "climb" && sinceLo < 20) pitchT = Math.max(pitchT, P.rot + 2 * smooth(0, 6, sinceLo)); // initial climb attitude
    if (phase === "landing" && agl < 18) pitchT += 4 * (1 - agl / 18); // flare
    pitchT = clamp(pitchT, -6, 17);
  }
  const rate = gnd && phase !== "takeoff" ? 2.2 : 3;
  f.pitchDeg = approach(f.pitchDeg, pitchT, rate, rate, dt);
  f.bankDeg = gnd ? 0 : clamp(e.roll || 0, -32, 32);
  // keep the main wheels on the ground while rotating / flaring (pivot about the main gear)
  if (rig?.mainZ != null) {
    const th = f.pitchDeg * Math.PI / 180;
    const k = 1 - smooth(2, 14, agl);
    f.liftM = k * (-rig.mainZ * Math.sin(th) - rig.groundOffset * (1 - Math.cos(th)));
  } else f.liftM = 0;

  // ---- light plan (real SOPs: landing lights below 10,000 ft, taxi light on the ground and with
  // the gear down, strobes on the runway and in flight, beacon whenever engines run)
  const L = f.lights;
  const lowAlt = (e.altFt || 0) < 10000;
  L.nav = true;
  L.beacon = f.running;
  L.strobe = !gnd || phase === "takeoff" || (phase === "landing" && kt > 30);
  L.landing = (!gnd && lowAlt) || phase === "takeoff" || (gnd && phase === "landing" && kt > 25);
  L.taxi = (gnd && f.running && !f.pushback && (kt > 1 || phase === "takeoff")) || (!gnd && f.gear > 0.5 && aglFt < 2500);
  L.logo = night > 0.25 && (gnd || lowAlt);
  L.landingI = approach(L.landingI, L.landing ? 1 : 0, 3, 3, dt);
  L.taxiI = approach(L.taxiI, L.taxi ? 1 : 0, 3, 3, dt);
  // flash patterns (seconds): wingtip strobes double flash every 1.2 s (Boeing: single), tail strobe
  // with the first flash, red beacons ~1 Hz alternating top / bottom with a short afterglow
  const t = now / 1000 + e.seed * 7;
  const ps = t % 1.2;
  if (f._key !== key) { f._key = key; f._single = SINGLE_STROBE.test(key || ""); }
  const single = f._single;
  const s1 = ps < 0.05, s2 = !single && ps > 0.13 && ps < 0.18;
  const sOn = L.strobe && (s1 || s2);
  L.strobeL = L.strobeR = sOn ? 1 : 0;
  L.strobeTail = L.strobe && s1 ? 1 : 0;
  if (sOn && !f._strobeOn) L.flashT = now; // rising edge (cloud reflections)
  f._strobeOn = sOn;
  const pb = (t * 1.0) % 1;
  const pulse = x => (x < 0.06 ? x / 0.06 : Math.exp(-(x - 0.06) * 22));
  L.beaconTop = L.beacon ? pulse(pb) : 0;
  L.beaconBot = L.beacon ? pulse((pb + 0.5) % 1) : 0;
  // ---- cabin: lit at the gate and in cruise, dimmed for take-off / landing (as airlines do)
  const cabinT = !f.running && gnd ? 0.85 : phase === "taxi" ? (taxiIn ? 0.6 : 0.3) : phase === "takeoff" || phase === "landing" || phase === "approach" ? 0.28
    : phase === "climb" && (e.altFt || 0) < 10000 ? 0.3 : 1;
  f.cabin = approach(f.cabin || cabinT, cabinT, 0.5, 0.5, dt);
  return f;
}

// ------------------------------------------------------------------ FX models
const FX_FS = `
// light a lamp throws on the ground: beam profile x grazing-angle term x distance falloff
float fx_lamp(vec3 p, vec3 lp, vec3 ld, float cosO, float cosI, float range) {
  vec3 v = p - lp; float d = length(v); vec3 l = v / max(d, 0.01);
  float prof = smoothstep(cosO, cosI, dot(l, ld));
  float q = d / range;
  return prof * smoothstep(0.0, 0.07, -l.y) / (1.0 + q * q);
}
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
  vec2 a = fsInput.attributes.texCoord_3;
  float kind = floor(a.x + 0.01);
  vec3 p = fsInput.attributes.positionMC;
  vec3 apex = vec3(fsInput.attributes.texCoord_4, fsInput.attributes.texCoord_5.x);
  vec3 ax = vec3(fsInput.attributes.texCoord_5.y, fsInput.attributes.texCoord_6);
  vec3 V = normalize(-fsInput.attributes.positionEC);
  material.specular = vec3(0.0);
  if (kind < 2.5) {
    // light cone seen through haze: thick (bright) through its middle, soft at the edges, brighter
    // when looking into the lamp (forward scattering), fading with distance, never below the ground
    float I = kind < 1.5 ? u_fx.x : u_fx.y;
    float along = clamp(dot(p - apex, ax) / a.y, 0.0, 1.0);
    vec3 N = normalize(fsInput.attributes.normalEC);
    float facing = abs(dot(N, V));
    vec3 axEC = normalize((czm_modelView * vec4(ax, 0.0)).xyz);
    float into = max(0.0, dot(axEC, V));
    float phase = 0.35 + 1.4 * pow(into, 6.0);
    float fall = pow(1.0 - along, 2.6) * smoothstep(0.02, 0.14, along); // fade in clear of the airframe
    float gnd = smoothstep(0.0, 1.8, p.y - u_fx2.x);
    // looking straight down the beam / camera inside it: leave the glare to the lamp sprite
    float camD = length(fsInput.attributes.positionEC);
    float k = I * facing * fall * phase * gnd * u_fx2.w * smoothstep(4.0, 35.0, camD) * (1.0 - 0.8 * smoothstep(0.8, 0.97, into));
    material.diffuse = u_col * (0.9 + 1.6 * pow(into, 6.0));
    material.alpha = clamp(k * 0.55, 0.0, 0.45);
  } else if (kind < 3.5) {
    float E = (fx_lamp(p, u_l0, u_d0, 0.978, 0.996, 45.0) + fx_lamp(p, u_l1, u_d1, 0.978, 0.996, 45.0)) * u_fx.x * 0.75
      + fx_lamp(p, u_l2, u_d2, 0.93, 0.99, 22.0) * u_fx.y * 0.95;
    material.diffuse = u_col * (0.85 + E);
    material.alpha = clamp(E * u_fx.z * 0.55, 0.0, 0.62);
  } else {
    // blurred propeller disc: faint, slightly darker near the hub, two soft blade arcs and the tips
    float R = a.y;
    vec2 q = p.xy - apex.xy;
    float r = length(q) / R, an = atan(q.y, q.x) + u_fx2.y;
    float arcs = pow(0.5 + 0.5 * cos(an * 2.0 + r * 2.5), 6.0);
    float tip = smoothstep(0.86, 0.95, r) * (1.0 - smoothstep(0.95, 1.0, r));
    float body = smoothstep(0.14, 0.24, r) * (1.0 - smoothstep(0.97, 1.0, r));
    material.diffuse = mix(vec3(0.05, 0.055, 0.06), vec3(0.75, 0.6, 0.2), tip * 0.6) * u_fx2.z;
    material.alpha = clamp((0.1 + 0.12 * arcs + 0.18 * tip) * body * u_fx.w, 0.0, 0.5);
  }
}`;

const v3 = v => new Cesium.Cartesian3(v?.[0] ?? 0, v?.[1] ?? -1000, v?.[2] ?? 0);

function fxShader(info) {
  const lamps = info.lamps || [];
  const land = lamps.filter(l => l.kind === FX.LAND), taxi = lamps.find(l => l.kind === FX.TAXI);
  const U = (type, value) => ({ type, value });
  const V3 = Cesium.UniformType.VEC3, V4 = Cesium.UniformType.VEC4;
  return new Cesium.CustomShader({
    uniforms: {
      u_fx: U(V4, new Cesium.Cartesian4()), u_fx2: U(V4, new Cesium.Cartesian4(info.groundY, 0, 1, 1)),
      u_col: U(V3, new Cesium.Cartesian3(1.0, 0.93, 0.8)),
      u_l0: U(V3, v3(land[0]?.pos)), u_d0: U(V3, v3(land[0]?.dir)), u_l1: U(V3, v3(land[1]?.pos)), u_d1: U(V3, v3(land[1]?.dir)),
      u_l2: U(V3, v3(taxi?.pos)), u_d2: U(V3, v3(taxi?.dir)),
    },
    lightingModel: Cesium.LightingModel.UNLIT,
    translucencyMode: Cesium.CustomShaderTranslucencyMode.TRANSLUCENT,
    fragmentShaderText: FX_FS,
  });
}

export class FxModels {
  constructor(scene) {
    this.scene = scene;
    this.free = {}; this.creating = {}; this.total = {};
    this.used = new Set();
    this._c4 = new Cesium.Cartesian4();
  }

  acquire(type, info) {
    const free = (this.free[type] ||= []);
    if (free.length) return free.pop();
    if (!info?.fxGltf || (this.creating[type] || 0) >= 2 || (this.total[type] || 0) >= 24) return null;
    this.create(type, info);
    return null;
  }

  async create(type, info) {
    this.creating[type] = (this.creating[type] || 0) + 1;
    this.total[type] = (this.total[type] || 0) + 1;
    try {
      const shader = fxShader(info.info);
      const m = await Cesium.Model.fromGltfAsync({
        gltf: info.fxGltf, basePath: `${location.origin}/models/aero-fx/${encodeURIComponent(type)}/`, show: false, customShader: shader,
        shadows: Cesium.ShadowMode.DISABLED, environmentMapOptions: { enabled: false }, cull: true, allowPicking: false,
      });
      m._fx = shader; m._type = type;
      this.scene.primitives.add(m);
      m.readyEvent.addEventListener(() => { this.creating[type]--; m._freeT = performance.now(); (this.free[type] ||= []).push(m); });
      m.errorEvent.addEventListener(() => { this.creating[type]--; this.total[type] = 99; });
    } catch (err) {
      this.creating[type]--;
      this.total[type] = 99;
      console.warn("aircraft light fx", type, err);
    }
  }

  release(e) {
    const m = e.fxModel;
    if (!m) return;
    m.show = false;
    m._freeT = performance.now();
    (this.free[m._type] ||= []).push(m);
    e.fxModel = null;
  }

  /** hidden pooled models still cost Model.update every frame: destroy the ones idle > 20 s */
  sweep(now = performance.now()) {
    if (now - (this._swept || 0) < 2000) return;
    this._swept = now;
    for (const [type, list] of Object.entries(this.free)) {
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (now - (m._freeT || now) < 20000) continue;
        list.splice(i, 1);
        this.total[type]--;
        this.scene.primitives.remove(m);
      }
    }
  }

  /** place / drive the FX model of one aircraft (aircraft model matrix + scale) */
  place(e, model, beams, hazeK, night) {
    const m = e.fxModel, f = e.fx, L = f.lights;
    Cesium.Matrix4.clone(model.modelMatrix, m.modelMatrix);
    m.scale = model.scale;
    const c = this._c4;
    c.x = L.landingI * beams; c.y = L.taxiI * beams;
    c.z = (f.onGround || f.agl < 25 ? 1 : 0) * Math.max(night ** 1.2, hazeK * 0.5); // pool: night / low visibility only
    c.w = f.propBlur;
    m._fx.setUniform("u_fx", c);
    c.x = -(model._groundOffset || 3) - (f.onGround ? 0 : f.agl); c.y = -f.propAngle; c.z = 1 - 0.85 * night; c.w = hazeK;
    m._fx.setUniform("u_fx2", c);
    m.show = true;
  }
}
