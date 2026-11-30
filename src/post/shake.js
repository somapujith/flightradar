// Drone-cam camera shake: smooth multi-octave gradient noise on yaw / pitch / roll (fractions of a
// degree, never positional), driven by gusty wind, cloud, low altitude on approach, the ground roll
// and a decaying jolt at touchdown. Off with prefers-reduced-motion. Installed as the drone's pose
// offset provider (src/tour/drone.js calls drone.offset(P, entry, dt, drone) before applying P).
import * as Cesium from "cesium";

const { Cartesian3, Quaternion, Matrix3 } = Cesium;
const D2R = Math.PI / 180;
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function hash(i) { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }
/** 1D gradient noise, C1-continuous, roughly in [-1, 1] */
function gnoise(t, seed) {
  const i = Math.floor(t), f = t - i;
  const g0 = hash(i + seed * 101.3) * 2 - 1, g1 = hash(i + 1 + seed * 101.3) * 2 - 1;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  return 2.2 * (g0 * f * (1 - u) + g1 * (f - 1) * u);
}
const fbm = (t, s) => gnoise(t, s) * 0.62 + gnoise(t * 2.17 + 3.1, s + 7) * 0.26 + gnoise(t * 4.53 + 1.7, s + 13) * 0.12;

const sR = new Cartesian3(), sQ = new Quaternion(), sQ2 = new Quaternion(), sM = new Matrix3(), sD = new Cartesian3(), sU = new Cartesian3();

export class Shake {
  constructor() {
    this.t = 0; this.amp = 0; this.rumble = 0; this.jolt = 0;
    this.id = null; this.air = 0; this.wasGnd = null;
    this.reduced = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
    this.level = 0; // last applied amplitude (deg), for diagnostics
    this.provider = this.apply.bind(this);
  }

  weather() {
    const w = window.__weatherState || window.__weather?.sys?.wx || null;
    return w && typeof w === "object" ? w : null;
  }

  /** 0..1 how deep in cloud the aircraft is (weather state's own flag when it has one) */
  inCloud(w, h) {
    if (!w) return 0;
    if (typeof w.inCloud === "number") return clamp(w.inCloud, 0, 1);
    if (typeof w.inCloud === "boolean") return w.inCloud ? 1 : 0;
    let c = 0;
    for (const L of Array.isArray(w.layers) ? w.layers : []) {
      if (!Number.isFinite(L?.baseM) || !(L.cover > 0)) continue;
      const thick = L.topM > L.baseM ? L.topM - L.baseM : L.kind === "low" ? 800 : L.kind === "mid" ? 1400 : 900;
      if (h > L.baseM - 40 && h < L.baseM + thick) c = Math.max(c, smooth(0.4, 0.9, L.cover) * smooth(L.baseM - 40, L.baseM + 120, h));
    }
    return c;
  }

  /** P: tour Pose (p, d, u); e: aircraft render entry; drone: the Drone instance */
  apply(P, e, dt, drone) {
    if (this.off || this.reduced.matches || !e || !(dt > 0)) { this.level = 0; return; }
    this.t += dt;
    if (drone?.id !== this.id) { this.id = drone?.id; this.air = 0; this.wasGnd = null; this.jolt = 0; }
    const gnd = !!e.gnd;
    // touchdown: airborne for a while, now on the ground
    if (this.wasGnd === false && gnd && this.air > 4) this.jolt = 1;
    this.wasGnd = gnd;
    this.air = gnd ? 0 : this.air + dt;
    this.jolt *= Math.exp(-dt * 3.2);

    const w = this.weather();
    const gust = Number(w?.gustKt ?? w?.gust ?? 0) || 0, wind = Number(w?.windKt ?? w?.wind ?? 0) || 0;
    const gusty = clamp((gust - 8) / 30, 0, 1) + clamp(wind / 90, 0, 0.3);
    const agl = gnd ? 0 : Math.max(0, e.h - (drone?.gA ?? 0));
    const low = gnd ? 0 : 1 - smooth(120, 1800, agl);
    const approach = low * (e.vs < -1 ? 1 : 0.6);
    const cloud = this.inCloud(w, e.h);
    // degrees: a calm drone barely floats; turbulence near the ground and in cloud buffets
    let target = 0.018 + 0.3 * gusty * (0.35 + 0.65 * low) + 0.07 * approach + 0.24 * cloud;
    const preset = drone?.preset ?? 2;
    target *= preset === 1 ? 0.25 : preset === 3 ? 1.15 : 1;
    this.amp += (target - this.amp) * Math.min(1, dt * 1.2);
    const gs = Number(e.gs) || 0;
    const rumbleT = gnd && gs > 12 ? 0.025 + 0.06 * smooth(12, 75, gs) : 0;
    this.rumble += (rumbleT - this.rumble) * Math.min(1, dt * 2);

    const t = this.t, a = this.amp;
    // buffeting ~0.4-2 Hz, rumble ~11 Hz, touchdown jolt ~5 Hz (mostly pitch)
    let yaw = a * fbm(t * 0.9, 1) + this.rumble * 0.4 * gnoise(t * 11, 21);
    let pitch = a * fbm(t * 1.1, 2) + this.rumble * gnoise(t * 12.3, 22) + this.jolt * 0.75 * gnoise(t * 5.2, 23) - this.jolt * 0.25;
    let roll = a * 0.8 * fbm(t * 0.75, 3) + this.jolt * 0.3 * gnoise(t * 4.4, 24);
    this.level = Math.abs(yaw) + Math.abs(pitch) + Math.abs(roll);
    if (this.level < 1e-4) return;
    yaw *= D2R; pitch *= D2R; roll *= D2R;

    const d = Cartesian3.normalize(P.d, sD), u = Cartesian3.normalize(P.u, sU);
    const r = Cartesian3.normalize(Cartesian3.cross(d, u, sR), sR);
    let q = Quaternion.fromAxisAngle(u, yaw, sQ);
    q = Quaternion.multiply(q, Quaternion.fromAxisAngle(r, pitch, sQ2), sQ);
    q = Quaternion.multiply(q, Quaternion.fromAxisAngle(d, roll, sQ2), sQ);
    const M = Matrix3.fromQuaternion(q, sM);
    Matrix3.multiplyByVector(M, d, P.d);
    Matrix3.multiplyByVector(M, u, P.u);
  }
}
