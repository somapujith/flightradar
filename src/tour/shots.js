// Shot types for the auto-director. Each shot owns its smoothing state and writes a camera
// pose every frame: update(t, dt, P) -> false once the shot is over (or its target is gone).
// t = seconds since the shot went live (0 while the camera is still flying in).
import { CATEGORY_INFO } from "../data/aircraftTypes.js";
import { Cartesian3, Frame, Aim, Damp, Pose, WGS84, D2R, clamp, lerp, smoothstep, kExp, angDiff, norm360, lookAt } from "./math.js";

const sT = new Cartesian3(), sE = new Cartesian3(), sD = new Cartesian3(), sV = new Cartesian3(), sW = new Cartesian3();
const FALLBACK_META = { length: 38, span: 36, groundOffset: 3.1 };

/** world point at the aircraft model's centre; returns the entry (or null when it is gone) */
export function targetOf(D, id, out) {
  const e = id && D.layer.entries.get(id);
  if (!e || e.lat == null) return null;
  const m = metaOf(D, e);
  Cartesian3.fromDegrees(e.lon, e.lat, e.h + m.groundOffset, WGS84, out);
  return e;
}
export function metaOf(D, e) {
  const type = CATEGORY_INFO[e.ac?.category]?.model || "narrow";
  return D.fleet?.[type] || D.fleet?.narrow || FALLBACK_META;
}
const sizeOf = m => Math.max(m.length, m.span);

class Shot {
  constructor(D, o) {
    this.D = D; this.id = o.id || null; this.ap = o.ap || null; this.dur = o.dur || 20;
    this.aim = new Aim(); this.label = o.label || ""; this.side = o.side || 1; this.cap = o.cap || "";
    this.lost = 0;
  }
  /** approximate geographic anchor (for transition planning) */
  anchor() { const e = this.id && this.D.layer.entries.get(this.id); return e ? { lat: e.lat, lon: e.lon } : this.ap ? { lat: this.ap.lat, lon: this.ap.lon } : null; }
}

// ------------------------------------------------------------------------------------------
/** Spotter at the runway threshold: fixed eye beside the approach path, the aircraft flies over. */
export class SpotterShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "spotter";
    this.end = o.end;
    this.persistent = !!o.persistent;
    this.F = new Frame().atDeg(o.end.thrLat, o.end.thrLon, 0);
    this.setSpot(o.spot || { back: 300, lat: (o.end.rw?.widthM || 45) / 2 + 85, h: 3 });
    this.passedT = -1;
    this.dur = o.dur || 34;
    // along-runway position (m from the threshold) past which the target counts as "passed" and
    // the shot winds down `post` seconds later (default: the threshold, 11 s)
    this.passAlong = o.passAlong ?? 0;
    this.post = o.post ?? 11;
  }
  setSpot(s) {
    this.spot = s;
    const h = this.end.hdg * D2R, fx = Math.sin(h), fy = Math.cos(h), rx = Math.cos(h), ry = -Math.sin(h);
    const x = -fx * s.back + rx * s.lat * this.side, y = -fy * s.back + ry * s.lat * this.side;
    this.eye = this.F.toWorld(x, y, s.h, this.eye || new Cartesian3());
    // idle framing: down the approach, slightly up
    const look = s.look ?? 180;
    const lh = h + look * D2R;
    this.idle = this.F.vecToWorld(Math.sin(lh) * 0.996, Math.cos(lh) * 0.996, Math.sin(4 * D2R), this.idle || new Cartesian3());
    this.aim.reset();
  }
  setTarget(id) { if (id !== this.id) { this.id = id; this.passedT = -1; } }
  update(t, dt, P) {
    const D = this.D;
    Cartesian3.clone(this.eye, P.p);
    const e = targetOf(D, this.id, sT);
    if (e) {
      const m = metaOf(D, e);
      const d = lookAt(sV_pose, this.eye, sT);
      const fov = clamp(2 * Math.atan(sizeOf(m) * 0.85 / Math.max(1, d)) / D2R, 4.2, 72);
      this.aim.step(P, sV_pose.d, fov, dt, d < 400 ? 0.12 : 0.22, 0.55, 1, t + this.side);
      const L = this.F.toLocal(e.pos, sW);
      const h = this.end.hdg * D2R;
      const along = L.x * Math.sin(h) + L.y * Math.cos(h);
      if (along > this.passAlong && this.passedT < 0) this.passedT = t;
      this.lost = 0;
    } else {
      this.aim.step(P, this.idle, 34, dt, 0.8, 1.2, 1, t);
      this.lost += dt;
    }
    if (this.persistent) return true;
    if (this.passedT >= 0 && t - this.passedT > this.post) return false;
    if (this.lost > 3 && t > 3) return false;
    return t < this.dur;
  }
}
const sV_pose = new Pose();

// ------------------------------------------------------------------------------------------
/** Low tracking shot alongside a departing aircraft (camera vehicle racing beside the runway). */
export class ChaseShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "chase";
    this.org = o.origin; // {lat, lon, hdg}
    this.F = new Frame().atDeg(o.origin.lat, o.origin.lon, 0);
    const h = o.origin.hdg * D2R;
    this.fx = Math.sin(h); this.fy = Math.cos(h); this.rx = Math.cos(h); this.ry = -Math.sin(h);
    this.dA = new Damp(0.55); this.dC = new Damp(0.5); this.dZ = new Damp(1.6);
    this.dur = o.dur || 28;
    this.startA = null;
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; return this.lost < 1.5; }
    const m = metaOf(D, e);
    const L = this.F.toLocal(sT, sW);
    const a = L.x * this.fx + L.y * this.fy, c = L.x * this.rx + L.y * this.ry, z = L.z - m.groundOffset;
    const off = this.side * (m.span * 0.85 + 26);
    const lead = lerp(m.length * 0.55, -m.length * 0.9, smoothstep(2, 22, t));
    const ca = this.dA.step(a + lead, dt), cc = this.dC.step(c + off, dt);
    const cz = this.dZ.step(Math.max(3.2, 3.2 + z * 0.74), dt);
    const x = this.fx * ca + this.rx * cc, y = this.fy * ca + this.ry * cc;
    this.F.toWorld(x, y, cz, P.p);
    const d = lookAt(sV_pose, P.p, sT);
    const fov = clamp(2 * Math.atan(sizeOf(m) * 0.95 / Math.max(1, d)) / D2R, 26, 74);
    this.aim.step(P, sV_pose.d, fov, dt, 0.16, 0.8, 0.6, t);
    if (this.startA == null && e.gs > 3) this.startA = t;
    if (z > 520) return false;
    if (this.startA == null && t > 16) return false; // never started rolling
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Behind-and-above trailing shot (final approach toward the runway lights, climb-out). */
export class TrailShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "trail";
    this.F = new Frame();
    this.hS = null;
    this.dur = o.dur || 20;
    this.ang0 = o.ang0 ?? 34; this.ang1 = o.ang1 ?? 14;
    this.below = !!o.below;
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; return this.lost < 1.5; }
    const m = metaOf(D, e), S = sizeOf(m);
    this.hS = this.hS == null ? e.hdg : norm360(this.hS + angDiff(this.hS, e.hdg) * kExp(dt, 1.4));
    this.F.at(sT);
    const k = clamp(t / this.dur, 0, 1);
    const ang = (lerp(this.ang0, this.ang1, smoothstep(0, 1, k)) * this.side + 180) * D2R + this.hS * D2R;
    const R = 2.5 * S + 22;
    const up = this.below ? -0.12 * S : 0.38 * S + 5;
    let x = Math.sin(ang) * R, y = Math.cos(ang) * R, z = up;
    const gH = e.h;
    if (gH + m.groundOffset + z < 2.5) z = 2.5 - gH - m.groundOffset;
    this.F.toWorld(x, y, z, P.p);
    const h = this.hS * D2R;
    this.F.toWorld(Math.sin(h) * S * 1.6, Math.cos(h) * S * 1.6, this.below ? S * 0.15 : -S * 0.05, sE);
    lookAt(sV_pose, P.p, sE);
    this.aim.step(P, sV_pose.d, 54, dt, 0.25, 1, 0.25, t);
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Slow low orbit around an aircraft (parked heavy, or anything on the ground). */
export class OrbitShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "orbit";
    this.F = new Frame();
    this.dur = o.dur || 22;
    this.h0 = o.hdg0 ?? Math.random() * 360;
    this.rate = (o.rate ?? 3.6) * this.side;
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; return this.lost < 1.5; }
    const m = metaOf(D, e), S = sizeOf(m);
    this.F.at(sT);
    const a = (this.h0 + this.rate * t) * D2R;
    const el = lerp(7, 15, smoothstep(0, this.dur, t)) * D2R;
    const R = (1.45 * S + 18) * lerp(1.12, 0.95, smoothstep(0, this.dur, t));
    let z = Math.sin(el) * R;
    if (e.h + m.groundOffset + z < 2) z = 2 - e.h - m.groundOffset;
    this.F.toWorld(Math.sin(a) * Math.cos(el) * R, Math.cos(a) * Math.cos(el) * R, z, P.p);
    this.F.toWorld(0, 0, -m.groundOffset * 0.3, sE);
    lookAt(sV_pose, P.p, sE);
    this.aim.step(P, sV_pose.d, 50, dt, 0.2, 1, 0.2, t);
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** High wide establishing shot of an airfield, slow drift + push-in. */
export class EstablishShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "establish";
    const ap = o.ap;
    const ext = D.extentOf(ap);
    this.F = new Frame().atDeg(ext.lat, ext.lon, 0);
    this.R0 = clamp(ext.r * 2.05, 2600, 16000);
    this.dur = o.dur || 18;
    this.h0 = o.hdg0 ?? norm360((ap.mainRunway?.hdg ?? 0) + (Math.random() < 0.5 ? -50 : 50));
    this.rate = 1.15 * this.side;
  }
  anchor() { return { lat: this.ap.lat, lon: this.ap.lon }; }
  update(t, dt, P) {
    const k = smoothstep(0, this.dur, t);
    const hd = (this.h0 + this.rate * t) * D2R;
    const el = lerp(24, 19, k) * D2R;
    const R = this.R0 * lerp(1.06, 0.9, k);
    // camera sits "behind" the view heading, looking at the centre
    this.F.toWorld(-Math.sin(hd) * Math.cos(el) * R, -Math.cos(hd) * Math.cos(el) * R, Math.sin(el) * R, P.p);
    this.F.toWorld(0, 0, 0, sE);
    lookAt(sV_pose, P.p, sE);
    this.aim.step(P, sV_pose.d, 56, dt, 0.4, 1, 0, t);
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** From the control tower cab, binocular zoom on the target. */
export class TowerShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "tower";
    const lay = D.layoutOf(o.ap);
    const spot = D.camCtl.towerFor(o.ap, lay);
    this.eye = Cartesian3.fromDegrees(spot.lon, spot.lat, spot.h, WGS84, new Cartesian3());
    this.apC = Cartesian3.fromDegrees(o.ap.lon, o.ap.lat, 0, WGS84, new Cartesian3());
    this.dur = o.dur || 18;
  }
  anchor() { return { lat: this.ap.lat, lon: this.ap.lon }; }
  update(t, dt, P) {
    const D = this.D;
    Cartesian3.clone(this.eye, P.p);
    const e = targetOf(D, this.id, sT);
    if (e) {
      const m = metaOf(D, e);
      const d = lookAt(sV_pose, this.eye, sT);
      const fov = clamp(2 * Math.atan(sizeOf(m) * 1.5 / Math.max(1, d)) / D2R, 3, 55);
      this.aim.step(P, sV_pose.d, fov, dt, 0.2, 0.7, 0.8, t);
      this.lost = 0;
    } else {
      lookAt(sV_pose, this.eye, this.apC);
      this.aim.step(P, sV_pose.d, 50, dt, 0.8, 1, 0.5, t);
      this.lost += dt;
      if (this.id && this.lost > 2) return false;
    }
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Air-to-air: formation camera slowly sliding around an airborne aircraft. */
export class AirToAirShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "air2air";
    this.F = new Frame();
    this.hS = null;
    this.dur = o.dur || 20;
    this.a0 = o.a0 ?? 62; this.a1 = o.a1 ?? 128;
    this.el = o.el ?? 5;
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; return this.lost < 1.5; }
    const m = metaOf(D, e), S = sizeOf(m);
    this.hS = this.hS == null ? e.hdg : norm360(this.hS + angDiff(this.hS, e.hdg) * kExp(dt, 1.6));
    this.F.at(sT);
    const k = smoothstep(0, this.dur, t);
    const a = (this.hS + lerp(this.a0, this.a1, k) * this.side) * D2R;
    const el = (this.el + 3 * Math.sin(t * 0.21)) * D2R;
    const R = (2.9 * S + 16) * lerp(1.1, 0.92, k);
    this.F.toWorld(Math.sin(a) * Math.cos(el) * R, Math.cos(a) * Math.cos(el) * R, Math.sin(el) * R, P.p);
    lookAt(sV_pose, P.p, sT);
    this.aim.step(P, sV_pose.d, 46, dt, 0.18, 1, 0.3, t);
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Static camera ahead of the aircraft's path: it flies past (tracked with a long lens). */
export class FlybyShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "flyby";
    this.F = new Frame();
    this.eye = null;
    this.lead = o.lead || 10;
    this.dur = o.dur || 22;
    this.passed = -1;
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; return this.lost < 1.5; }
    const m = metaOf(D, e), S = sizeOf(m);
    if (!this.eye || (t === 0 && !this.frozen)) {
      // keep re-placing ahead while flying in; freeze once the shot is live
      this.F.at(sT);
      const h = e.hdg * D2R, ahead = Math.max(60, e.gs) * this.lead;
      const lat = this.side * (1.7 * S + 30);
      let z = -0.35 * S;
      if (e.h + z < 4) z = 4 - e.h;
      this.eye = this.F.toWorld(Math.sin(h) * ahead + Math.cos(h) * lat, Math.cos(h) * ahead - Math.sin(h) * lat, z, this.eye || new Cartesian3());
      this.fwd = this.F.vecToWorld(Math.sin(h), Math.cos(h), 0, this.fwd || new Cartesian3());
    }
    if (t > 0) this.frozen = true;
    Cartesian3.clone(this.eye, P.p);
    const d = lookAt(sV_pose, this.eye, sT);
    const fov = clamp(2 * Math.atan(S * 0.9 / Math.max(1, d)) / D2R, 3.5, 66);
    this.aim.step(P, sV_pose.d, fov, dt, d < 500 ? 0.1 : 0.2, 0.45, 0.8, t);
    // passed when the aircraft is beyond the camera along its track
    Cartesian3.subtract(sT, this.eye, sD);
    if (this.frozen && Cartesian3.dot(sD, this.fwd) > 0 && this.passed < 0) this.passed = t;
    if (this.passed >= 0 && t - this.passed > 5.5) return false;
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Drone chase: above and behind the aircraft looking down along its track (like the drone
 *  cam's classic preset), slowly settling lower. Good for approaches, climb-outs, go-arounds. */
export class DroneShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "drone";
    this.F = new Frame();
    this.hS = null;
    this.dur = o.dur || 20;
    this.el0 = o.el0 ?? 38; this.el1 = o.el1 ?? 24; // camera elevation above the aircraft (deg)
    this.yaw = o.yaw ?? 18; // orbit offset from straight behind (deg, mirrored by side)
    this.dR = new Damp(1.2);
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; return this.lost < 1.5; }
    const m = metaOf(D, e), S = sizeOf(m);
    this.hS = this.hS == null ? e.hdg : norm360(this.hS + angDiff(this.hS, e.hdg) * kExp(dt, 1.3));
    this.F.at(sT);
    const k = smoothstep(0, this.dur, t);
    const el = lerp(this.el0, this.el1, k) * D2R;
    const a = (this.hS + 180 + this.yaw * this.side * lerp(1, 0.4, k)) * D2R;
    const R = this.dR.step((3.4 * S + 40) * lerp(1.12, 0.92, k), dt);
    let z = Math.sin(el) * R;
    if (e.h + m.groundOffset + z < 4) z = 4 - e.h - m.groundOffset;
    this.F.toWorld(Math.sin(a) * Math.cos(el) * R, Math.cos(a) * Math.cos(el) * R, z, P.p);
    // look a little ahead of the aircraft along its track
    const h = this.hS * D2R;
    this.F.toWorld(Math.sin(h) * S * 0.9, Math.cos(h) * S * 0.9, 0, sE);
    lookAt(sV_pose, P.p, sE);
    this.aim.step(P, sV_pose.d, 52, dt, 0.22, 1, 0.2, t);
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Approach line-up: long lens from the airfield beside the runway, past the threshold, looking
 *  back up the approach path and framing the arrivals stacked on it (telephoto compression),
 *  weighted toward the lead and easing in on it. */
export class LineupShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "lineup";
    this.end = o.end;
    this.ids = o.ids || [o.id];
    this.F = new Frame().atDeg(o.end.thrLat, o.end.thrLon, 0);
    const h = o.end.hdg * D2R, fx = Math.sin(h), fy = Math.cos(h), rx = Math.cos(h), ry = -Math.sin(h);
    // close to the extended centreline: the arrivals stack up behind each other in the long lens
    const back = o.back ?? -420, lat = ((o.end.rw?.widthM || 45) / 2 + (o.lat ?? 70)) * this.side;
    this.eye = this.F.toWorld(-fx * back + rx * lat, -fy * back + ry * lat, o.h ?? 9, new Cartesian3());
    this.alongEye = -back;
    this.idle = this.F.vecToWorld(-fx, -fy, Math.sin(3 * D2R), new Cartesian3());
    this.dur = o.dur || 18;
    this.sum = new Cartesian3();
    this.dirs = [];
  }
  anchor() { return { lat: this.end.thrLat, lon: this.end.thrLon }; }
  update(t, dt, P) {
    const D = this.D;
    Cartesian3.clone(this.eye, P.p);
    // mean direction to the stacked aircraft + the angular spread they need
    let n = 0, lead = null, leadD = Infinity;
    this.sum.x = this.sum.y = this.sum.z = 0;
    const dirs = this.dirs, hr = this.end.hdg * D2R;
    for (const id of this.ids) {
      const e = targetOf(D, id, sT);
      if (!e || e.gnd) continue;
      const L = this.F.toLocal(e.pos, sW);
      if (L.x * Math.sin(hr) + L.y * Math.cos(hr) > this.alongEye - 250) continue; // overhead: out of the line-up
      const d = lookAt(sV_pose, this.eye, sT);
      if (d < 1) continue;
      if (n >= dirs.length) dirs.push(new Cartesian3());
      Cartesian3.clone(sV_pose.d, dirs[n]);
      Cartesian3.add(this.sum, sV_pose.d, this.sum);
      if (d < leadD) { leadD = d; lead = e; }
      n++;
    }
    if (!n) {
      this.aim.step(P, this.idle, 24, dt, 0.7, 1.2, 0.5, t);
      this.lost += dt;
      return this.lost < 2.5 && t < this.dur;
    }
    this.lost = 0;
    Cartesian3.normalize(this.sum, sD);
    let spread = 0;
    for (let i = 0; i < n; i++) spread = Math.max(spread, Math.acos(clamp(Cartesian3.dot(dirs[i], sD), -1, 1)));
    const m = metaOf(D, lead);
    const fit = Math.max(2 * spread / D2R * 1.7, 2 * Math.atan(sizeOf(m) * 2.6 / Math.max(1, leadD)) / D2R);
    // weighted toward the lead (the nearest, largest one), easing in on it in the second half
    const k = 0.3 + 0.4 * smoothstep(this.dur * 0.45, this.dur, t);
    const want = lerpVec(sD, dirTo(this.eye, lead), n > 1 ? k : 1);
    this.aim.step(P, want, clamp(fit * (1 - 0.25 * smoothstep(this.dur * 0.45, this.dur, t)), 2.6, 34), dt, 0.5, 1.4, 0.6, t);
    return t < this.dur;
  }
}
const sQ = new Cartesian3(), sQ2 = new Cartesian3();
function dirTo(eye, e) { Cartesian3.subtract(e.pos, eye, sQ2); return Cartesian3.normalize(sQ2, sQ2); }
function lerpVec(a, b, k) { sQ.x = a.x + (b.x - a.x) * k; sQ.y = a.y + (b.y - a.y) * k; sQ.z = a.z + (b.z - a.z) * k; return Cartesian3.normalize(sQ, sQ); }

// ------------------------------------------------------------------------------------------
/** Pushback from the apron: elevated fixed camera behind-left of the stand (the jet bridge docks
 *  at the forward-left door), tracking the aircraft as the tug pushes it back. */
export class ApronShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "apron";
    this.dur = o.dur || 24;
    this.hdg0 = o.hdg0;
    this.eye = null;
    this.F = new Frame();
  }
  update(t, dt, P) {
    const D = this.D;
    const e = targetOf(D, this.id, sT);
    if (!e) { this.lost += dt; if (!this.eye) return this.lost < 1.5; }
    else this.lost = 0;
    if (!this.eye && e) {
      const m = metaOf(D, e), S = sizeOf(m);
      this.S = S;
      this.F.at(sT);
      const a = ((this.hdg0 ?? e.hdg) - 128 * this.side) * D2R, R = 2.1 * S + 46;
      this.eye = this.F.toWorld(Math.sin(a) * R, Math.cos(a) * R, 0.42 * S + 12, new Cartesian3());
    }
    if (!this.eye) return true;
    Cartesian3.clone(this.eye, P.p);
    if (e) {
      const d = lookAt(sV_pose, this.eye, sT);
      const fov = clamp(2 * Math.atan(this.S * 1.05 / Math.max(1, d)) / D2R, 14, 60);
      this.aim.step(P, sV_pose.d, fov, dt, 0.35, 1.2, 0.5, t);
    }
    if (this.lost > 2) return false;
    return t < this.dur;
  }
}

// ------------------------------------------------------------------------------------------
/** Thunderstorm: wide, low camera on the airfield past the threshold looking out along the
 *  approach toward the storm (cloud base + lightning), drifting slowly; leans toward an arriving
 *  aircraft if there is one. */
export class StormShot extends Shot {
  constructor(D, o) {
    super(D, o);
    this.kind = "storm";
    this.end = o.end;
    this.F = new Frame().atDeg(o.end.thrLat, o.end.thrLon, 0);
    const h = o.end.hdg * D2R, fx = Math.sin(h), fy = Math.cos(h), rx = Math.cos(h), ry = -Math.sin(h);
    const back = -320, lat = ((o.end.rw?.widthM || 45) / 2 + 130) * this.side;
    this.eye = this.F.toWorld(-fx * back + rx * lat, -fy * back + ry * lat, 12, new Cartesian3());
    this.h = o.end.hdg + 180;
    this.dur = o.dur || 20;
    this.want = new Cartesian3();
  }
  anchor() { return { lat: this.end.thrLat, lon: this.end.thrLon }; }
  update(t, dt, P) {
    const D = this.D;
    Cartesian3.clone(this.eye, P.p);
    const k = smoothstep(0, this.dur, t);
    const yaw = (this.h + this.side * lerp(-14, 10, k)) * D2R, pitch = lerp(11, 8, k) * D2R;
    this.F.vecToWorld(Math.sin(yaw) * Math.cos(pitch), Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), this.want);
    const e = this.id && targetOf(D, this.id, sT);
    let want = this.want;
    if (e && !e.gnd) {
      lookAt(sV_pose, this.eye, sT);
      want = lerpVec(this.want, sV_pose.d, 0.45);
    }
    this.aim.step(P, want, lerp(74, 60, k), dt, 0.9, 2, 0.7, t);
    return t < this.dur;
  }
}

