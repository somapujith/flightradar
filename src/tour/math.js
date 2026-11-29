// Allocation-free camera math for the cinematic tour / spotter add-on.
import * as Cesium from "cesium";

export const { Cartesian3, Matrix4, Transforms, Ellipsoid, Cartographic } = Cesium;
export const WGS84 = Ellipsoid.WGS84;
export const D2R = Math.PI / 180;
export const R2D = 180 / Math.PI;
export const R_EARTH = 6371008.8;
export const KT = 0.514444;

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const smoother = t => t * t * t * (t * (t * 6 - 15) + 10);
export const easeInOutCubic = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const norm360 = a => ((a % 360) + 360) % 360;
export const angDiff = (a, b) => { const d = ((b - a) % 360 + 540) % 360 - 180; return d === -180 ? 180 : d; };
/** exponential smoothing factor for time constant tau (s) */
export const kExp = (dt, tau) => (tau <= 0 ? 1 : 1 - Math.exp(-dt / tau));

/** Camera pose: world position, unit direction + up, horizontal-ish fov in degrees. */
export class Pose {
  constructor() { this.p = new Cartesian3(); this.d = new Cartesian3(1, 0, 0); this.u = new Cartesian3(0, 0, 1); this.fov = 60; }
  copy(o) { Cartesian3.clone(o.p, this.p); Cartesian3.clone(o.d, this.d); Cartesian3.clone(o.u, this.u); this.fov = o.fov; return this; }
  fromCamera(cam) {
    Cartesian3.clone(cam.positionWC, this.p); Cartesian3.clone(cam.directionWC, this.d); Cartesian3.clone(cam.upWC, this.u);
    this.fov = (cam.frustum.fov || 60 * D2R) * R2D;
    return this;
  }
}

/** Writes the pose into the camera (camera transform must be identity, i.e. camCtl "free"). */
export function applyPose(cam, P) {
  Cartesian3.clone(P.p, cam.position);
  Cartesian3.clone(P.d, cam.direction);
  Cartesian3.clone(P.u, cam.up);
  Cartesian3.normalize(Cartesian3.cross(P.d, P.u, cam.right), cam.right);
  const f = clamp(P.fov, 1, 100) * D2R;
  if (Math.abs(cam.frustum.fov - f) > 1e-6) cam.frustum.fov = f;
}

const sN = new Cartesian3(), sR = new Cartesian3();
/** Horizon-level up vector for a view direction d at eye position (keeps `prev` when looking straight up/down). */
export function levelUp(eye, d, out) {
  const n = WGS84.geodeticSurfaceNormal(eye, sN);
  const r = Cartesian3.cross(d, n, sR);
  const l = Cartesian3.magnitude(r);
  if (l < 1e-3) {
    // degenerate: project the previous up onto the plane normal to d
    const k = Cartesian3.dot(out, d);
    out.x -= d.x * k; out.y -= d.y * k; out.z -= d.z * k;
    if (Cartesian3.magnitudeSquared(out) < 1e-8) Cartesian3.clone(Cartesian3.UNIT_Z, out);
    return Cartesian3.normalize(out, out);
  }
  Cartesian3.divideByScalar(r, l, r);
  Cartesian3.cross(r, d, out);
  return Cartesian3.normalize(out, out);
}

/** pose looks from eye at tgt (horizon level). Returns the distance. */
export function lookAt(P, eye, tgt) {
  if (eye !== P.p) Cartesian3.clone(eye, P.p);
  Cartesian3.subtract(tgt, P.p, P.d);
  const m = Cartesian3.magnitude(P.d);
  if (m < 1e-6) return 0;
  Cartesian3.divideByScalar(P.d, m, P.d);
  levelUp(P.p, P.d, P.u);
  return m;
}

/** normalized lerp of directions, robust for (nearly) opposite vectors */
export function lerpDir(a, b, t, out, axisHint) {
  const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t, z = a.z + (b.z - a.z) * t;
  let m = Math.sqrt(x * x + y * y + z * z);
  out.x = x; out.y = y; out.z = z;
  if (m < 0.25 && axisHint) {
    const w = Math.sin(Math.PI * t) * 0.8;
    out.x += axisHint.x * w; out.y += axisHint.y * w; out.z += axisHint.z * w;
    m = Cartesian3.magnitude(out);
  }
  if (m < 1e-9) return Cartesian3.clone(b, out);
  return Cartesian3.divideByScalar(out, m, out);
}

/** Critically-damped smoothing (stable for any dt). */
export class Damp {
  constructor(time) { this.time = time; this.x = 0; this.v = 0; this.ok = false; }
  reset(x) { this.x = x; this.v = 0; this.ok = true; return x; }
  step(target, dt) {
    if (!this.ok) return this.reset(target);
    const omega = 2 / Math.max(1e-3, this.time), x = omega * dt;
    const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const change = this.x - target;
    const temp = (this.v + omega * change) * dt;
    this.v = (this.v - omega * temp) * exp;
    this.x = target + (change + temp) * exp;
    return this.x;
  }
}

/** Smoothly tracking camera operator: direction + fov with lag (and optional handheld sway). */
export class Aim {
  constructor() { this.d = new Cartesian3(); this.fov = 50; this.ok = false; this.u = new Cartesian3(0, 0, 1); }
  reset() { this.ok = false; }
  /** wantD unit vector; writes P.d/P.u/P.fov (P.p must already be the eye) */
  step(P, wantD, wantFov, dt, tauD, tauF, sway = 0, t = 0) {
    if (!this.ok) { Cartesian3.clone(wantD, this.d); this.fov = wantFov; this.ok = true; }
    else {
      lerpDir(this.d, wantD, kExp(dt, tauD), this.d);
      this.fov += (wantFov - this.fov) * kExp(dt, tauF);
    }
    Cartesian3.clone(this.d, P.d);
    if (sway > 0) {
      // low-frequency handheld wobble, scaled with the field of view
      const a = sway * this.fov * D2R * 0.006;
      levelUp(P.p, P.d, P.u);
      const r = Cartesian3.cross(P.d, P.u, sR2);
      const yx = (Math.sin(t * 0.71) + 0.6 * Math.sin(t * 1.93 + 1.3)) * a, py = (Math.sin(t * 0.53 + 2.1) + 0.5 * Math.sin(t * 1.37)) * a * 0.7;
      P.d.x += r.x * yx + P.u.x * py; P.d.y += r.y * yx + P.u.y * py; P.d.z += r.z * yx + P.u.z * py;
      Cartesian3.normalize(P.d, P.d);
    }
    Cartesian3.clone(this.u, P.u);
    levelUp(P.p, P.d, P.u);
    Cartesian3.clone(P.u, this.u);
    P.fov = this.fov;
  }
}
const sR2 = new Cartesian3();

/** Local east-north-up frame at a world point (with cached inverse). */
export class Frame {
  constructor() { this.M = new Matrix4(); this.inv = new Matrix4(); this.o = new Cartesian3(); }
  at(p) {
    Cartesian3.clone(p, this.o);
    Transforms.eastNorthUpToFixedFrame(p, WGS84, this.M);
    Matrix4.inverseTransformation(this.M, this.inv);
    return this;
  }
  atDeg(lat, lon, h) { return this.at(Cartesian3.fromDegrees(lon, lat, h, WGS84, sF)); }
  /** local (east, north, up) metres -> world */
  toWorld(x, y, z, out) { sL.x = x; sL.y = y; sL.z = z; return Matrix4.multiplyByPoint(this.M, sL, out); }
  vecToWorld(x, y, z, out) { sL.x = x; sL.y = y; sL.z = z; return Cartesian3.normalize(Matrix4.multiplyByPointAsVector(this.M, sL, out), out); }
  toLocal(p, out) { return Matrix4.multiplyByPoint(this.inv, p, out); }
}
const sL = new Cartesian3(), sF = new Cartesian3();

/** Geodetic height (m) of a world point. */
const sCarto = new Cartographic();
export function heightOf(p) { const c = Cartographic.fromCartesian(p, WGS84, sCarto); return c ? c.height : 0; }
export function cartoOf(p) { return Cartographic.fromCartesian(p, WGS84, sCarto); }

/** flat-earth runway frame offsets of (lat, lon) relative to a runway end (along +hdg, cross = right) */
export function rwyFrame(end, lat, lon, out) {
  const dE = (lon - end.thrLon) * D2R * R_EARTH * Math.cos(end.thrLat * D2R);
  const dN = (lat - end.thrLat) * D2R * R_EARTH;
  const h = end.hdg * D2R, s = Math.sin(h), c = Math.cos(h);
  out.along = dE * s + dN * c;
  out.cross = dE * c - dN * s;
  return out;
}

export function flatDist(la1, lo1, la2, lo2) {
  const x = (lo2 - lo1) * D2R * Math.cos((la1 + la2) * 0.5 * D2R), y = (la2 - la1) * D2R;
  return Math.sqrt(x * x + y * y) * R_EARTH;
}

export function gcDist(la1, lo1, la2, lo2) {
  const p1 = la1 * D2R, p2 = la2 * D2R;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * D2R / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}
