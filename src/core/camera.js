// Camera modes: free, follow (orbit around aircraft), chase (locked behind), cockpit,
// tower (look-around + binocular zoom, auto-tracks the selected aircraft), cinematic orbit.
import * as Cesium from "cesium";
import { D2R, clamp, angDiff, fromLocal, norm360 } from "./geo.js";

const { Cartesian3, Matrix4, Transforms, HeadingPitchRoll, HeadingPitchRange } = Cesium;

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
    this.listeners = new Set();
    this.installLook();
  }

  on(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(this.mode); }

  installLook() {
    const canvas = this.viewer.scene.canvas;
    let drag = null;
    canvas.addEventListener("pointerdown", e => {
      if (this.mode === "orbit") this.setMode("free");
      if (this.mode === "cockpit" || this.mode === "tower") { drag = { x: e.clientX, y: e.clientY }; this.lastManual = performance.now(); }
    });
    window.addEventListener("pointerup", () => (drag = null));
    window.addEventListener("pointermove", e => {
      if (!drag) return;
      const k = this.fov / 60 * 0.18;
      this.look.yaw += (e.clientX - drag.x) * k;
      this.look.pitch = clamp(this.look.pitch - (e.clientY - drag.y) * k, -80, 80);
      drag = { x: e.clientX, y: e.clientY };
      this.lastManual = performance.now();
    });
    canvas.addEventListener("wheel", e => {
      if (this.mode !== "cockpit" && this.mode !== "tower") return;
      e.preventDefault();
      this.fov = clamp(this.fov * (e.deltaY > 0 ? 1.12 : 0.89), 4, 80);
      this.lastManual = performance.now();
    }, { passive: false });
  }

  setMode(mode, opts = {}) {
    const cam = this.viewer.scene.camera;
    const ssc = this.viewer.scene.screenSpaceCameraController;
    const prev = this.mode;
    this.mode = mode;
    if (opts.targetId !== undefined) this.targetId = opts.targetId;
    if (opts.airport) this.airport = opts.airport;
    if (opts.tower) this.towerSpot = opts.tower;
    this.layer.hideId = null;
    cam.lookAtTransform(Matrix4.IDENTITY);
    ssc.enableInputs = !(mode === "cockpit" || mode === "tower");
    cam.frustum.fov = (mode === "cockpit" || mode === "tower" ? this.fov : 60) * D2R;
    if (mode !== "cockpit" && mode !== "tower") cam.frustum.fov = 60 * D2R;
    if (mode === "cockpit") { this.look = { yaw: 0, pitch: -4 }; this.fov = 62; this.layer.hideId = this.targetId; }
    if (mode === "tower") { this.look = { yaw: 0, pitch: -3 }; this.fov = 50; this.lastManual = 0; }
    this.started = false;
    this.hdgS = null;
    this.orbitHdg = cam.heading;
    if (prev !== mode) this.emit();
  }

  update(now) {
    const scene = this.viewer.scene, cam = scene.camera;
    const e = this.targetId ? this.layer.entry(this.targetId) : null;
    if ((this.mode === "follow" || this.mode === "chase" || this.mode === "cockpit") && !e) { this.setMode("free"); return; }
    if (this.mode === "follow" || this.mode === "chase") {
      const meta = this.fleet[e.model?._type] || this.fleet.narrow;
      const center = Cartesian3.fromDegrees(e.lon, e.lat, e.h + meta.groundOffset, undefined, scratchC);
      let tf;
      if (this.mode === "follow") tf = Transforms.eastNorthUpToFixedFrame(center, undefined, scratchM);
      else {
        this.hdgS = this.hdgS == null ? e.hdg : norm360(this.hdgS + angDiff(this.hdgS, e.hdg) * 0.08);
        tf = Transforms.headingPitchRollToFixedFrame(center, new HeadingPitchRoll((this.hdgS - 90) * D2R, 0, 0), undefined, undefined, scratchM);
      }
      if (!this.started) {
        const range = Math.max(70, meta.length * 2.6);
        const hpr = this.mode === "follow" ? new HeadingPitchRange((e.hdg + 200) * D2R, -16 * D2R, range) : new HeadingPitchRange(Math.PI / 2, -10 * D2R, range * 0.9);
        cam.lookAtTransform(tf, hpr);
        this.started = true;
      } else {
        const p = Cartesian3.clone(cam.position), d = Cartesian3.clone(cam.direction), u = Cartesian3.clone(cam.up), r = Cartesian3.clone(cam.right);
        cam.lookAtTransform(tf);
        cam.position = p; cam.direction = d; cam.up = u; cam.right = r;
      }
      return;
    }
    if (this.mode === "cockpit") {
      const meta = this.fleet[e.model?._type] || this.fleet.narrow;
      const M = Transforms.headingPitchRollToFixedFrame(
        Cartesian3.fromDegrees(e.lon, e.lat, e.h + meta.groundOffset, undefined, scratchC),
        new HeadingPitchRoll((e.hdg - 90 + this.look.yaw) * D2R, (e.pitch + this.look.pitch) * D2R, e.roll * D2R), undefined, undefined, scratchM);
      const eye = Matrix4.multiplyByPoint(M, new Cartesian3(meta.length * 0.47, 0, meta.groundOffset * 0.25 + 0.8), scratchP);
      const dir = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(M, Cartesian3.UNIT_X, scratchD), scratchD);
      const up = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(M, Cartesian3.UNIT_Z, scratchU), scratchU);
      cam.setView({ destination: eye, orientation: { direction: dir, up } });
      cam.frustum.fov = this.fov * D2R;
      return;
    }
    if (this.mode === "tower" && this.towerSpot) {
      const { lat, lon, h } = this.towerSpot;
      const eye = Cartesian3.fromDegrees(lon, lat, h, undefined, scratchP);
      let heading = this.look.yaw, pitch = this.look.pitch;
      const manual = performance.now() - (this.lastManual || 0) < 4000;
      if (e && !manual) {
        const tgt = Cartesian3.fromDegrees(e.lon, e.lat, e.h + 3, undefined, scratchC);
        const enu = Transforms.eastNorthUpToFixedFrame(eye, undefined, scratchM);
        const inv = Matrix4.inverseTransformation(enu, new Matrix4());
        const v = Matrix4.multiplyByPoint(inv, tgt, scratchD);
        const hd = Math.atan2(v.x, v.y) / D2R, pt = Math.atan2(v.z, Math.hypot(v.x, v.y)) / D2R;
        this.look.yaw = norm360(this.look.yaw + angDiff(this.look.yaw, hd) * 0.12);
        this.look.pitch += (pt - this.look.pitch) * 0.12;
        const range = Cartesian3.distance(eye, tgt);
        const want = clamp(2 * Math.atan(80 / Math.max(1, range)) / D2R * 3.2, 4, 60);
        this.fov += (want - this.fov) * 0.04;
        heading = this.look.yaw; pitch = this.look.pitch;
      }
      cam.setView({ destination: eye, orientation: { heading: heading * D2R, pitch: pitch * D2R, roll: 0 } });
      cam.frustum.fov = this.fov * D2R;
      return;
    }
    if (this.mode === "orbit" && this.airport) {
      this.orbitHdg += 0.0009;
      const c = Cartesian3.fromDegrees(this.airport.lon, this.airport.lat, 0);
      cam.lookAt(c, new HeadingPitchRange(this.orbitHdg, -22 * D2R, Math.max(2500, (this.airport.mainRunway?.lenM || 2500) * 1.4)));
    }
  }

  towerFor(ap, layout) {
    const t = layout?.towers?.[0];
    if (t) { const [lat, lon] = fromLocal(ap.lat, ap.lon, t.x, t.y); return { lat, lon, h: t.h + 3 }; }
    const rw = ap.mainRunway;
    const X = rw.lenLocal * 0.5, Y = 520;
    const [lat, lon] = fromLocal(ap.lat, ap.lon, rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y);
    return { lat, lon, h: ap.size === 3 ? 72 : 40 };
  }

  flyToAirport(ap, opts = {}) {
    this.setMode("free");
    const rw = ap.mainRunway;
    const brg = rw ? rw.hdg + 135 : 225;
    const d = rw ? Math.max(2600, rw.lenM * 1.15) : 3000;
    const [lat, lon] = fromLocal(ap.lat, ap.lon, Math.sin(brg * D2R) * d, Math.cos(brg * D2R) * d);
    this.viewer.scene.camera.flyTo({
      destination: Cartesian3.fromDegrees(lon, lat, opts.height || d * 0.55),
      orientation: { heading: ((brg + 180) % 360) * D2R, pitch: -24 * D2R, roll: 0 },
      duration: opts.duration ?? 3.2,
    });
  }
}

const scratchC = new Cartesian3(), scratchP = new Cartesian3(), scratchD = new Cartesian3(), scratchU = new Cartesian3();
const scratchM = new Matrix4();
