// Camera modes: free, follow (orbit around aircraft), chase (locked behind), cockpit,
// tower (look-around + binocular zoom, auto-tracks the selected aircraft), cinematic orbit.
// Every mode change eases the camera from where it is to the new pose; transitions over ~150 km
// cut to a pose near the target first and ease in from there (see CUT_DIST).
import * as Cesium from "cesium";
import { D2R, clamp, angDiff, fromLocal, norm360, toLocal } from "./geo.js";

const { Cartesian3, Cartographic, Matrix4, Transforms, HeadingPitchRoll, BoundingSphere, HeadingPitchRange } = Cesium;
// Mode transitions longer than this cut to a pose CUT_NEAR m from the target (on the side the camera
// came from) and ease in from there: sweeping hundreds of km over the globe streams terrain / imagery
// and airports along the whole path for a view nobody can follow anyway.
const CUT_DIST = 150000, CUT_NEAR = 8000, CUT_EASE_MS = 1500;
const INPUT_MODES = new Set(["free", "follow", "chase"]); // modes where Cesium's mouse controls stay active

export class CameraController {
  constructor(viewer, layer, fleet) {
    this.viewer = viewer;
    this.layer = layer;
    this.fleet = fleet;
    this.mode = "free";
    this.targetId = null;
    this.look = { yaw: 0, pitch: -8 };
    this.fov = 60;
    this.hdgS = null;
    this.orbitRange = 3000;
    this.listeners = new Set();
    // reusable scratch state (no per-frame allocations)
    this.local = { p: new Cartesian3(), d: new Cartesian3(), u: new Cartesian3(), r: new Cartesian3(), ok: false };
    this.want = { p: new Cartesian3(), d: new Cartesian3(), u: new Cartesian3() };
    this.b0 = { p: new Cartesian3(), d: new Cartesian3(), u: new Cartesian3(), fov: 60 };
    this.blend = null;
    this.attached = false; // camera is in the target's reference frame (lookAtTransform)
    this.hpr = new HeadingPitchRoll();
    this.tf = new Matrix4();
    this.inv = new Matrix4();
    this.installLook();
  }

  on(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(this.mode); }

  installLook() {
    const canvas = this.viewer.scene.canvas;
    let drag = null;
    canvas.addEventListener("pointerdown", e => {
      if (this.mode === "orbit") { this.setMode("free", { animate: false }); return; }
      if (this.mode === "cockpit" || this.mode === "tower") { drag = { x: e.clientX, y: e.clientY }; this.lastManual = performance.now(); }
    });
    window.addEventListener("pointerup", () => (drag = null));
    window.addEventListener("pointermove", e => {
      if (!drag) return;
      const k = this.fov / 60 * 0.18;
      this.look.yaw = norm360(this.look.yaw + (e.clientX - drag.x) * k);
      this.look.pitch = clamp(this.look.pitch - (e.clientY - drag.y) * k, -80, 80);
      drag.x = e.clientX; drag.y = e.clientY;
      this.lastManual = performance.now();
    });
    canvas.addEventListener("wheel", e => {
      if (this.mode === "orbit") { e.preventDefault(); this.orbitRange = clamp(this.orbitRange * (e.deltaY > 0 ? 1.1 : 0.91), 600, 40000); return; }
      if (this.mode !== "cockpit" && this.mode !== "tower") return;
      e.preventDefault();
      this.fov = clamp(this.fov * (e.deltaY > 0 ? 1.12 : 0.89), 3, 80);
      this.lastManual = performance.now();
    }, { passive: false });
  }

  setMode(mode, opts = {}) {
    const cam = this.viewer.scene.camera;
    const ssc = this.viewer.scene.screenSpaceCameraController;
    const prev = this.mode;
    if (opts.targetId !== undefined) this.targetId = opts.targetId;
    if (opts.airport) this.airport = opts.airport;
    if (opts.tower) this.towerSpot = opts.tower;
    // remember the current world pose so the new mode can ease in from it
    const animate = opts.animate !== false && mode !== "free";
    if (animate) {
      Cartesian3.clone(cam.positionWC, this.b0.p);
      Cartesian3.clone(cam.directionWC, this.b0.d);
      Cartesian3.clone(cam.upWC, this.b0.u);
      this.b0.fov = cam.frustum.fov / D2R;
    }
    cam.cancelFlight();
    cam.lookAtTransform(Matrix4.IDENTITY);
    this.attached = false;
    this.local.ok = false;
    this.mode = mode;
    this.layer.hideId = null;
    if (mode === "cockpit") { this.look.yaw = 0; this.look.pitch = -4; this.fov = 62; this.layer.hideId = this.targetId; }
    if (mode === "tower") { this.look.yaw = 0; this.look.pitch = -3; this.fov = 50; this.lastManual = 0; this.towerInit = false; }
    if (mode === "orbit" && this.airport) {
      this.orbitExt = CameraController.airportExtent(this.airport);
      this.orbitRange = clamp(this.orbitExt.r * 2.1, 2600, 12000);
      this.orbitHdg = cam.heading;
    }
    this.hdgS = null;
    this.blend = animate ? { t0: performance.now(), dur: 0 } : null;
    ssc.enableInputs = !this.blend && INPUT_MODES.has(mode);
    if (!animate) cam.frustum.fov = (mode === "cockpit" || mode === "tower" ? this.fov : 60) * D2R;
    if (prev !== mode) this.emit();
  }

  /** Current target's aircraft meta (fleet model dims). */
  metaOf(e) { return this.fleet[e.model?._type] || this.fleet.narrow; }

  update(now) {
    const mode = this.mode;
    if (mode === "free") return;
    const scene = this.viewer.scene, cam = scene.camera;
    const dt = clamp((now - (this.lastNow || now)) / 1000, 0, 0.25);
    this.lastNow = now;
    const e = this.targetId ? this.layer.entry(this.targetId) : null;
    if ((mode === "follow" || mode === "chase" || mode === "cockpit") && !e) { this.setMode("free"); return; }
    let fov = 60;
    const W = this.want;

    if (mode === "follow" || mode === "chase") {
      const meta = this.metaOf(e);
      const center = Cartesian3.fromDegrees(e.lon, e.lat, e.h + meta.groundOffset, undefined, scratchC);
      const tf = this.tf;
      if (mode === "follow") Transforms.eastNorthUpToFixedFrame(center, undefined, tf);
      else {
        this.hdgS = this.hdgS == null ? e.hdg : norm360(this.hdgS + angDiff(this.hdgS, e.hdg) * (1 - Math.exp(-dt / 0.35)));
        this.hpr.heading = (this.hdgS - 90) * D2R; this.hpr.pitch = 0; this.hpr.roll = 0;
        Transforms.headingPitchRollToFixedFrame(center, this.hpr, undefined, undefined, tf);
      }
      const L = this.local;
      if (!L.ok) {
        const range = Math.max(70, meta.length * 2.6);
        if (mode === "follow") localLookAt((e.hdg + 200) * D2R, -16 * D2R, range, L);
        else localLookAt(Math.PI / 2, -9 * D2R, range * 0.9, L);
        L.ok = true;
      }
      if (this.blend) {
        Matrix4.multiplyByPoint(tf, L.p, W.p);
        Matrix4.multiplyByPointAsVector(tf, L.d, W.d);
        Matrix4.multiplyByPointAsVector(tf, L.u, W.u);
        if (this.applyBlend(60)) return;
      }
      // keep the camera's (user-adjustable) offset in the target's moving frame
      if (this.attached) {
        Cartesian3.clone(cam.position, L.p); Cartesian3.clone(cam.direction, L.d);
        Cartesian3.clone(cam.up, L.u); Cartesian3.clone(cam.right, L.r);
      } else Cartesian3.normalize(Cartesian3.cross(L.d, L.u, L.r), L.r);
      cam.lookAtTransform(tf);
      Cartesian3.clone(L.p, cam.position); Cartesian3.clone(L.d, cam.direction);
      Cartesian3.clone(L.u, cam.up); Cartesian3.clone(L.r, cam.right);
      this.attached = true;
      return;
    }

    if (mode === "cockpit") {
      const meta = this.metaOf(e);
      this.hpr.heading = (e.hdg - 90 + this.look.yaw) * D2R;
      this.hpr.pitch = (e.pitch + this.look.pitch) * D2R;
      this.hpr.roll = e.roll * D2R;
      const M = Transforms.headingPitchRollToFixedFrame(
        Cartesian3.fromDegrees(e.lon, e.lat, e.h + meta.groundOffset, undefined, scratchC), this.hpr, undefined, undefined, this.tf);
      scratchO.x = meta.length * 0.47; scratchO.y = 0; scratchO.z = meta.groundOffset * 0.25 + 0.8;
      Matrix4.multiplyByPoint(M, scratchO, W.p);
      Cartesian3.normalize(Matrix4.multiplyByPointAsVector(M, Cartesian3.UNIT_X, W.d), W.d);
      Cartesian3.normalize(Matrix4.multiplyByPointAsVector(M, Cartesian3.UNIT_Z, W.u), W.u);
      fov = this.fov;
    } else if (mode === "tower" && this.towerSpot) {
      const { lat, lon, h } = this.towerSpot;
      const eye = Cartesian3.fromDegrees(lon, lat, h, undefined, W.p);
      const enu = Transforms.eastNorthUpToFixedFrame(eye, undefined, this.tf);
      const manual = performance.now() - (this.lastManual || 0) < 5000;
      if (e && !manual) {
        const tgt = Cartesian3.fromDegrees(e.lon, e.lat, e.h + 3, undefined, scratchC);
        const v = Matrix4.multiplyByPoint(Matrix4.inverseTransformation(enu, this.inv), tgt, scratchD);
        const hd = Math.atan2(v.x, v.y) / D2R, pt = Math.atan2(v.z, Math.hypot(v.x, v.y)) / D2R;
        const k = this.towerInit ? 1 - Math.exp(-dt / 0.14) : 1;
        this.look.yaw = norm360(this.look.yaw + angDiff(this.look.yaw, hd) * k);
        this.look.pitch += (pt - this.look.pitch) * k;
        // binocular zoom: keep the aircraft at a roughly constant size on screen
        const range = Cartesian3.distance(eye, tgt);
        const want = clamp(2 * Math.atan(80 / Math.max(1, range)) / D2R * 3.2, 4, 60);
        this.fov += (want - this.fov) * (this.towerInit ? 1 - Math.exp(-dt / 0.6) : 1);
        this.towerInit = true;
      } else if (!this.towerInit && this.airport && !e) {
        // no target: look at the airfield
        const v = toLocal(lat, lon, this.airport.lat, this.airport.lon);
        this.look.yaw = norm360(Math.atan2(v[0], v[1]) / D2R);
        this.towerInit = true;
      }
      localDir(this.look.yaw * D2R, this.look.pitch * D2R, scratchD, scratchU);
      Matrix4.multiplyByPointAsVector(enu, scratchD, W.d);
      Matrix4.multiplyByPointAsVector(enu, scratchU, W.u);
      fov = this.fov;
    } else if (mode === "orbit" && this.airport) {
      const ext = this.orbitExt || (this.orbitExt = CameraController.airportExtent(this.airport));
      const c = Cartesian3.fromDegrees(ext.lon, ext.lat, 0, undefined, scratchC);
      if (!this.blend) this.orbitHdg += dt * 0.055;
      const enu = Transforms.eastNorthUpToFixedFrame(c, undefined, this.tf);
      localLookAt(this.orbitHdg, -22 * D2R, this.orbitRange, this.local);
      Matrix4.multiplyByPoint(enu, this.local.p, W.p);
      Matrix4.multiplyByPointAsVector(enu, this.local.d, W.d);
      Matrix4.multiplyByPointAsVector(enu, this.local.u, W.u);
    } else return;

    if (this.blend && this.applyBlend(fov)) return;
    cam.setView({ destination: W.p, orientation: { direction: W.d, up: W.u } });
    cam.frustum.fov = fov * D2R;
  }

  /** Eases from the pose captured at setMode() to this.want. Returns true while still blending. */
  applyBlend(fov) {
    const b = this.blend, b0 = this.b0, W = this.want, cam = this.viewer.scene.camera;
    let dist = Cartesian3.distance(b0.p, W.p);
    if (!b.dur) {
      let max = 3600;
      if (dist > CUT_DIST) { this.cutNear(W); dist = Cartesian3.distance(b0.p, W.p); b.t0 = performance.now(); max = CUT_EASE_MS; }
      b.dur = Math.min(max, clamp(0.9 + 0.6 * Math.log10(Math.max(1, dist / 150)), 0.9, 3.6) * 1000);
    }
    const t = clamp((performance.now() - b.t0) / b.dur, 0, 1);
    if (t >= 1 || dist < 0.05) {
      this.blend = null;
      this.viewer.scene.screenSpaceCameraController.enableInputs = INPUT_MODES.has(this.mode);
      return false;
    }
    const s = t * t * (3 - 2 * t);
    // position: interpolate direction from the earth centre and radius separately so long
    // transitions arc over the globe instead of cutting through it
    const m0 = Cartesian3.magnitude(b0.p), m1 = Cartesian3.magnitude(W.p);
    const n0 = Cartesian3.divideByScalar(b0.p, m0, scratchA), n1 = Cartesian3.divideByScalar(W.p, m1, scratchB);
    const n = Cartesian3.normalize(Cartesian3.lerp(n0, n1, s, scratchC), scratchC);
    const arc = dist > 4000 ? Math.sin(Math.PI * s) * Math.min(dist * 0.3, 2.5e6) : 0;
    const pos = Cartesian3.multiplyByScalar(n, m0 + (m1 - m0) * s + arc, scratchP);
    const d = Cartesian3.lerp(b0.d, W.d, s, scratchD);
    if (Cartesian3.magnitudeSquared(d) < 1e-6) Cartesian3.clone(W.d, d);
    Cartesian3.normalize(d, d);
    const u = Cartesian3.lerp(b0.u, W.u, s, scratchU);
    const r = Cartesian3.cross(d, u, scratchA);
    if (Cartesian3.magnitudeSquared(r) < 1e-8) Cartesian3.clone(W.u, u);
    else { Cartesian3.normalize(r, r); Cartesian3.normalize(Cartesian3.cross(r, d, u), u); }
    cam.setView({ destination: pos, orientation: { direction: d, up: u } });
    cam.frustum.fov = (b0.fov + (fov - b0.fov) * s) * D2R;
    return true;
  }

  /** Moves the blend's start pose to CUT_NEAR m from the wanted pose, looking at it (see CUT_DIST). */
  cutNear(W) {
    const b0 = this.b0;
    const off = Cartesian3.subtract(b0.p, W.p, scratchA);
    Cartesian3.multiplyByScalar(Cartesian3.normalize(off, off), CUT_NEAR, off);
    Cartesian3.add(W.p, off, b0.p);
    // the chord toward a far-away camera dips below the target's horizon: stay well above it
    const c = Cartographic.fromCartesian(b0.p, undefined, scratchCarto);
    const minH = (Cartographic.fromCartesian(W.p, undefined, scratchCarto2)?.height ?? 0) + 1500;
    if (c && c.height < minH) { c.height = minH; Cartographic.toCartesian(c, undefined, b0.p); }
    Cartesian3.normalize(Cartesian3.subtract(W.p, b0.p, b0.d), b0.d);
    const up = Cartesian3.normalize(b0.p, scratchB);
    const r = Cartesian3.cross(b0.d, up, scratchA);
    if (Cartesian3.magnitudeSquared(r) < 1e-8) Cartesian3.clone(W.u, b0.u);
    else { Cartesian3.normalize(r, r); Cartesian3.normalize(Cartesian3.cross(r, b0.d, b0.u), b0.u); }
  }

  towerFor(ap, layout) {
    const t = layout?.towers?.[0];
    // eye just above the cab roof (h + 1.2) and its antenna: the cab glass is rendered double-sided,
    // so an eye inside it would look through tinted panes (scene ground = ellipsoid 0)
    if (t) { const [lat, lon] = fromLocal(ap.lat, ap.lon, t.x, t.y); return { lat, lon, h: t.h + 8.5 }; }
    const rw = ap.mainRunway;
    const X = rw.lenLocal * 0.5, Y = 520;
    const [lat, lon] = fromLocal(ap.lat, ap.lon, rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y);
    return { lat, lon, h: ap.size === 3 ? 72 : 40 };
  }

  /** Centre + radius (m) of the area covered by an airport's runways. */
  static airportExtent(ap) {
    let s = Infinity, n = -Infinity, w = Infinity, e = -Infinity;
    for (const r of ap.runways || []) for (const end of r.ends || []) {
      s = Math.min(s, end.startLat); n = Math.max(n, end.startLat);
      w = Math.min(w, end.startLon); e = Math.max(e, end.startLon);
    }
    if (!Number.isFinite(s)) return { lat: ap.lat, lon: ap.lon, r: 1500 };
    const lat = (s + n) / 2, lon = (w + e) / 2;
    let r = 0;
    for (const rw of ap.runways) for (const end of rw.ends) {
      const [x, y] = toLocal(lat, lon, end.startLat, end.startLon);
      r = Math.max(r, Math.hypot(x, y));
    }
    // terminals/aprons usually sit beside the runways: pad the extent
    return { lat, lon, r: Math.max(1100, r * 1.12 + 350) };
  }

  /**
   * Frames the whole airfield: oblique view across the main runway, centred in the part of
   * the screen not covered by side panels (opts.insetLeft / opts.insetRight, px).
   */
  flyToAirport(ap, opts = {}) {
    this.setMode("free");
    const scene = this.viewer.scene, cam = scene.camera;
    const ext = CameraController.airportExtent(ap);
    const rw = ap.mainRunway;
    const look = norm360(rw ? rw.hdg - 45 : 45); // camera heading: 45° across the main runway
    const pitch = -34 * D2R;
    const canvas = scene.canvas;
    const w = canvas.clientWidth || 1440, h = canvas.clientHeight || 860;
    const vfov = 2 * Math.atan(Math.tan(30 * D2R) * Math.min(1, h / w));
    const usableW = Math.max(320, w - (opts.insetLeft || 0) - (opts.insetRight || 0));
    const hfovUsable = 2 * Math.atan(Math.tan(30 * D2R) * Math.min(1, w / h) * (usableW / w));
    const half = Math.min(vfov * 1.35, hfovUsable) / 2; // vertical extent is foreshortened by the tilt
    const range = clamp(ext.r / Math.sin(half), 2200, 60000);
    // shift the look-at point sideways so the airport is centred in the free screen area
    const shiftPx = ((opts.insetRight || 0) - (opts.insetLeft || 0)) / 2;
    const mPerPx = (2 * range * Math.tan(30 * D2R) * Math.min(1, w / h)) / w;
    const side = shiftPx * mPerPx, rb = (look + 90) * D2R;
    const [lat, lon] = fromLocal(ext.lat, ext.lon, Math.sin(rb) * side, Math.cos(rb) * side);
    const center = Cartesian3.fromDegrees(lon, lat, 0);
    cam.flyToBoundingSphere(new BoundingSphere(center, 1), {
      offset: new HeadingPitchRange(look * D2R, pitch, range),
      duration: opts.duration ?? 3.2,
    });
  }
}

/** Camera pose in a local frame looking at the origin (Cesium lookAt heading/pitch/range convention). */
function localLookAt(heading, pitch, range, out) {
  localDir(heading, pitch, out.d, out.u);
  Cartesian3.multiplyByScalar(out.d, -range, out.p);
  Cartesian3.normalize(Cartesian3.cross(out.d, out.u, out.r || scratchA), out.r || scratchA);
  return out;
}
/** Unit view direction + up for heading (from +y toward +x) and pitch (up positive) in a local ENU-like frame. */
function localDir(heading, pitch, d, u) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), sh = Math.sin(heading), ch = Math.cos(heading);
  d.x = sh * cp; d.y = ch * cp; d.z = sp;
  u.x = -sh * sp; u.y = -ch * sp; u.z = cp;
}

const scratchC = new Cartesian3(), scratchP = new Cartesian3(), scratchD = new Cartesian3(), scratchU = new Cartesian3();
const scratchA = new Cartesian3(), scratchB = new Cartesian3(), scratchO = new Cartesian3();
const scratchCarto = new Cartographic(), scratchCarto2 = new Cartographic();
