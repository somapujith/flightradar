// Cinematic camera flight from the current pose to a (possibly moving) destination pose.
// Height is interpolated in log space through a peak that grows with the ground distance
// (crane up, travel high, settle down), the ground track follows the great circle with its
// speed weighted by height, and the view blends: start direction -> look at the destination
// -> the shot's own framing. Everything is allocation-free per frame.
import { Cartesian3, Pose, clamp, smoothstep, smoother, lerpDir, levelUp, heightOf, gcDist, cartoOf, R2D } from "./math.js";

const N = 48;

export class Transition {
  constructor() {
    this.p0 = new Pose();
    this.active = false;
    this.w = new Float64Array(N + 1); // cumulative horizontal progress table
    this.n0 = new Cartesian3(); this.n1 = new Cartesian3(); this.n = new Cartesian3();
    this.look = new Cartesian3(); this.tmp = new Cartesian3();
  }

  /** estimated duration (s) for a flight of `dist` metres between heights h0/h1 */
  static duration(dist, h0, h1) {
    const hr = Math.max(h0, h1, 1) / Math.max(1, Math.min(h0, h1));
    return clamp(2.0 + 1.45 * Math.log10(1 + dist / 400) + 0.28 * Math.log10(hr), 2.4, 10.5);
  }

  start(cam, dest, nowMs, opts = {}) {
    const P0 = this.p0.fromCamera(cam);
    const c0 = cartoOf(P0.p);
    const lat0 = c0.latitude * R2D, lon0 = c0.longitude * R2D;
    this.h0 = Math.max(1, c0.height);
    const c1 = cartoOf(dest.p);
    const h1 = Math.max(1, c1.height);
    const dist = gcDist(lat0, lon0, c1.latitude * R2D, c1.longitude * R2D);
    this.dist = dist;
    this.dur = (opts.dur || Transition.duration(dist, this.h0, h1)) * 1000;
    this.t0 = nowMs;
    // peak height: gentle crane for short hops, sub-orbital arc across continents
    const hi = Math.max(this.h0, h1);
    const arc = Math.min(dist * 0.42, 2.6e6);
    this.hp = this.h0 > 3e5 ? Math.max(hi, arc) : Math.max(hi * 1.08 + dist * 0.18, arc);
    const a = Math.log(this.hp / this.h0), b = Math.log(this.hp / h1);
    this.sm = a + b > 1e-6 ? clamp(a / (a + b), 0, 0.62) : 0.5;
    this.la = a; this.lb = b;
    this.r0s = Cartesian3.magnitude(P0.p) - c0.height;
    Cartesian3.normalize(P0.p, this.n0);
    // horizontal progress weighted by height (fast when high, slow near the ground)
    const w = this.w;
    w[0] = 0;
    for (let i = 1; i <= N; i++) {
      const s = (i - 0.5) / N;
      const win = smoothstep(0, 0.14, s) * smoothstep(1, 0.86, s) + 0.02;
      w[i] = w[i - 1] + this.heightAt(s) * win;
    }
    for (let i = 1; i <= N; i++) w[i] /= w[N];
    this.active = true;
    return this.dur;
  }

  heightAt(s) {
    const sm = this.sm;
    if (s <= sm && sm > 0) return this.h0 * Math.exp(this.la * smoother(s / sm));
    const u = (s - sm) / (1 - sm);
    return this.hp * Math.exp(-this.lb * smoother(clamp(u, 0, 1)));
  }

  progress(nowMs) { return clamp((nowMs - this.t0) / this.dur, 0, 1); }

  /** Blend into `out` toward `dest` (recomputed by the caller every frame). Returns true when finished. */
  step(nowMs, dest, out) {
    const s = this.progress(nowMs);
    if (s >= 1) { out.copy(dest); this.active = false; return true; }
    const P0 = this.p0;
    const h1 = Math.max(1, heightOf(dest.p));
    // log-height profile toward the (moving) destination height
    this.lb = Math.log(Math.max(this.hp, h1) / h1);
    const h = this.heightAt(s);
    // horizontal progress lookup
    const f = s * N, i = Math.min(N - 1, Math.floor(f));
    const sh = this.w[i] + (this.w[i + 1] - this.w[i]) * (f - i);
    const r1s = Cartesian3.magnitude(dest.p) - h1;
    Cartesian3.normalize(dest.p, this.n1);
    slerpUnit(this.n0, this.n1, sh, this.n);
    const r = this.r0s + (r1s - this.r0s) * sh + h;
    Cartesian3.multiplyByScalar(this.n, r, out.p);
    // view: start dir -> look toward where the shot looks -> exact shot framing
    const aim = Cartesian3.add(dest.p, Cartesian3.multiplyByScalar(dest.d, 350, this.tmp), this.look);
    Cartesian3.subtract(aim, out.p, this.tmp);
    Cartesian3.normalize(this.tmp, this.tmp);
    const near = this.dist < 2500;
    const w1 = near ? 0 : smoothstep(0.02, 0.38, s);
    lerpDir(P0.d, this.tmp, w1, out.d, this.n);
    const w2 = near ? smoother(smoothstep(0, 1, s)) : smoothstep(0.62, 1, s);
    lerpDir(out.d, dest.d, w2, out.d, this.n);
    Cartesian3.clone(P0.u, out.u);
    levelUp(out.p, out.d, out.u);
    out.fov = P0.fov + (dest.fov - P0.fov) * smoothstep(0.15, 1, s);
    return false;
  }
}

function slerpUnit(a, b, t, out) {
  const dot = clamp(Cartesian3.dot(a, b), -1, 1);
  const om = Math.acos(dot);
  if (om < 1e-4) {
    out.x = a.x + (b.x - a.x) * t; out.y = a.y + (b.y - a.y) * t; out.z = a.z + (b.z - a.z) * t;
    return Cartesian3.normalize(out, out);
  }
  const so = Math.sin(om), ka = Math.sin((1 - t) * om) / so, kb = Math.sin(t * om) / so;
  out.x = a.x * ka + b.x * kb; out.y = a.y * ka + b.y * kb; out.z = a.z * ka + b.z * kb;
  return Cartesian3.normalize(out, out);
}

