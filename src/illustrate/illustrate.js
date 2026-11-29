// "Illustrated" post-processing mode: crisp ink outlines + soft contact AO + paper grade for
// close-up airport views (Tiny-SFO look). Auto-fades in below ~6 km near a built airport.
import * as Cesium from "cesium";
import { GEOM_FS, INK_FS } from "./shaders.js";

const LS_KEY = "illustrate.on";

export const DEFAULT_PARAMS = {
  width: 1.0,       // fine architectural lines (CSS px; scaled by device pixel ratio)
  fadeNear: 4500,   // outlines fade between these view depths (m)
  fadeFar: 7500,
  ink: 0.42,        // 0 = line in the local colour, 1 = black
  inkAlpha: 0.56,
  coarse: 0.6,      // lighter ink where one pixel covers > ~1-2 m (overview distances)
  silLo: 0.0012, silHi: 0.005, // silhouette: relative 1/z Laplacian
  gapLo: 1.3,       // silhouettes need a depth gap of >= ~1.3-2.6 m (keeps raised paint layers clean)
  nrmLo: 0.16, nrmHi: 0.34,     // crease: 1 - cos(angle)  (~30°..45°)
  pave: 0.3,        // pavement edges stay subordinate to the painted markings
  ao: 0.12,         // complements material contact shading without a second dark halo
  aoRadius: 1.5,    // m
  grade: 0.2,       // preserve the shared material palette's whites and blue glazing
  nightInk: [0.3, 0.25, 0.17],
  enterH: 6000, exitH: 6600, // auto-enable camera height hysteresis (m)
  fadeTime: 0.45,   // s
  inDiorama: true,  // also draw in diorama mode (long lens from far away: fade range follows the camera)
};

export class Illustrate {
  constructor(radar) {
    this.radar = radar;
    this.viewer = radar.viewer;
    this.params = { ...DEFAULT_PARAMS };
    let saved = null;
    try { saved = localStorage.getItem(LS_KEY); } catch { /* storage blocked */ }
    this.userOn = saved !== "0";
    this.near = false;
    this.fadeK = 1; // fade-distance scale (zoomK, or the diorama camera distance)
    this.zoomK = 1; // telephoto factor vs the default 60 deg lens (the diorama uses a long lens from far away)
    this.strength = 0;
    this.listeners = new Set();
    this.lastT = performance.now();
    this.frame = { c: new Cesium.Cartesian3(), u: new Cesium.Cartesian3(0, 0, 1), R: 6371000 };
    this.build();
    this.tick = () => { try { this.update(); } catch (e) { if (!this._warned) { this._warned = true; console.warn("[illustrate] update failed", e); } } };
    this.viewer.scene.preRender.addEventListener(this.tick);
  }

  build() {
    const P = this.params, F = this.frame;
    this.geom = new Cesium.PostProcessStage({
      name: "illus_geom",
      fragmentShader: GEOM_FS,
      uniforms: { u_c: () => F.c, u_u: () => F.u, u_R: () => F.R, u_maxZ: () => P.fadeFar * this.fadeK * 1.05 },
    });
    this.ink = new Cesium.PostProcessStage({
      name: "illus_ink",
      fragmentShader: INK_FS,
      uniforms: {
        u_geom: "illus_geom",
        u_strength: () => this.strength,
        u_width: () => P.width,
        u_fadeNear: () => P.fadeNear * this.fadeK, u_fadeFar: () => P.fadeFar * this.fadeK,
        u_night: () => this.night(),
        u_ink: () => P.ink, u_inkAlpha: () => P.inkAlpha,
        u_silLo: () => P.silLo, u_silHi: () => P.silHi, u_gapLo: () => P.gapLo,
        u_nrmLo: () => P.nrmLo, u_nrmHi: () => P.nrmHi,
        u_pave: () => P.pave, u_ao: () => P.ao, u_aoRadius: () => P.aoRadius,
        u_grade: () => P.grade,
        u_debug: () => P.debug || 0,
        u_up: () => F.u,
        u_coarse: () => P.coarse,
        u_nightInk: () => (this._nightInk = Cesium.Cartesian3.fromArray(P.nightInk, 0, this._nightInk)),
      },
    });
    // the geometry pass and the ink pass both read the original scene colour
    this.stage = new Cesium.PostProcessStageComposite({ name: "illustrate", stages: [this.geom, this.ink], inputPreviousStageTexture: false });
    this.stage.enabled = false;
    this.viewer.scene.postProcessStages.add(this.stage);
    this.ensureOrder();
  }

  night() {
    const n = this.radar.ctx?.env?.night;
    return typeof n === "number" ? Math.min(1, Math.max(0, (n - 0.35) / 0.4)) : 0;
  }

  /** keep our stage ahead of the diorama stages (clouds / tilt-shift must not get ink drawn over them) */
  ensureOrder() {
    try {
      const col = this.viewer.scene.postProcessStages;
      const arr = col._stages;
      if (!Array.isArray(arr)) return;
      const mine = arr.indexOf(this.stage);
      if (mine < 0) return;
      const first = arr.findIndex(s => s && s !== this.stage && /^diorama/.test(s.name || ""));
      if (first < 0 || first > mine) return;
      arr.splice(mine, 1);
      arr.splice(first, 0, this.stage);
      arr.forEach((s, i) => { if (s) s._index = i; });
      col._textureCacheDirty = true;
    } catch (e) { /* private API changed: order stays as added */ }
  }

  /** move our stage directly before `other` (a stage in viewer.scene.postProcessStages) */
  placeBefore(other) {
    const col = this.viewer.scene.postProcessStages, arr = col._stages;
    const i = arr.indexOf(this.stage), j = arr.indexOf(other);
    if (i < 0 || j < 0 || i < j) return false;
    arr.splice(i, 1); arr.splice(j, 0, this.stage);
    arr.forEach((s, k) => { if (s) s._index = k; });
    col._textureCacheDirty = true;
    return true;
  }

  get enabled() { return this.userOn; }

  setEnabled(v) {
    this.userOn = !!v;
    try { localStorage.setItem(LS_KEY, this.userOn ? "1" : "0"); } catch { /* ignore */ }
    for (const f of this.listeners) try { f(this.userOn); } catch { /* ignore */ }
  }

  toggle() { this.setEnabled(!this.userOn); return this.userOn; }

  dioramaOn() {
    // Prewarming runs enabled stages at zero strength; an away camera also fades the miniature
    // to zero. Neither should extend the illustrated grade over the rest of the globe.
    try { const d = window.__diorama; return !!(d && !d.prewarming && d.strength > 0.05); } catch { return false; }
  }

  wanted() {
    if (this.params.inDiorama && this.dioramaOn()) return true;
    const ap = this.radar.ctx?.apMgr;
    if (!ap || !ap.scenes || ap.scenes.size === 0) return false;
    let h = ap.focusPoint?.camH ?? this.viewer.scene.camera.positionCartographic.height;
    if (!Number.isFinite(h)) return false;
    h /= this.zoomK;
    this.near = this.near ? h < this.params.exitH : h < this.params.enterH;
    return this.near;
  }

  update() {
    const now = performance.now();
    const dt = Math.min(0.25, (now - this.lastT) / 1000);
    this.lastT = now;
    const fov = this.viewer.scene.camera.frustum?.fov;
    this.zoomK = Number.isFinite(fov) && fov > 0.01 ? Math.max(1, Math.min(12, Math.tan(Math.PI / 6) / Math.tan(fov / 2))) : 1;
    this.fadeK = this.zoomK;
    if (this.params.inDiorama && this.dioramaOn()) {
      const cam = this.viewer.scene.camera, h = cam.positionCartographic.height;
      const dist = h / Math.max(0.15, Math.sin(-cam.pitch || 0.6));
      this.fadeK = Math.max(this.zoomK, (dist * 1.25) / this.params.fadeNear);
    }
    const target = this.userOn && this.wanted() ? 1 : 0;
    const k = 1 - Math.exp(-dt / Math.max(0.01, this.params.fadeTime / 3));
    this.strength += (target - this.strength) * k;
    if (Math.abs(target - this.strength) < 0.002) this.strength = target;
    const on = this.strength > 0.001;
    if (this.stage.enabled !== on) this.stage.enabled = on;
    if (!on) return;
    if (((this._n = (this._n || 0) + 1) & 31) === 0) this.ensureOrder();
    // local ground frame (double precision on the CPU, shipped in eye coordinates)
    const scene = this.viewer.scene, cam = scene.camera, ell = scene.globe?.ellipsoid || Cesium.Ellipsoid.WGS84;
    // frame centre: the ground point at the screen centre (what is being looked at), else below the camera
    const cv = scene.canvas, sc = this._sc || (this._sc = new Cesium.Cartesian2());
    sc.x = cv.clientWidth / 2; sc.y = cv.clientHeight * 0.55;
    let g = null;
    try { g = cam.pickEllipsoid(sc, ell, this._g || (this._g = new Cesium.Cartesian3())); } catch { g = null; }
    // looking at the horizon (cockpit / tower views): keep the frame near the camera instead
    if (g && Cesium.Cartesian3.distance(g, cam.positionWC) > Math.max(6000, 1.6 * cam.positionCartographic.height)) g = null;
    if (!g) g = ell.scaleToGeodeticSurface(cam.positionWC, this._g || (this._g = new Cesium.Cartesian3()));
    if (!g) return;
    const up = ell.geodeticSurfaceNormal(g, this._up || (this._up = new Cesium.Cartesian3()));
    const V = cam.viewMatrix;
    Cesium.Matrix4.multiplyByPoint(V, g, this.frame.c);
    Cesium.Cartesian3.normalize(Cesium.Matrix4.multiplyByPointAsVector(V, up, this.frame.u), this.frame.u);
    // Gaussian mean radius of curvature at this latitude
    const a = ell.maximumRadius, b = ell.minimumRadius, e2 = 1 - (b * b) / (a * a);
    const s = up.z, w = 1 - e2 * s * s;
    const N = a / Math.sqrt(w), M = (a * (1 - e2)) / Math.pow(w, 1.5);
    this.frame.R = Math.sqrt(M * N);
  }

  destroy() {
    try { this.viewer.scene.preRender.removeEventListener(this.tick); } catch { /* ignore */ }
    try { this.viewer.scene.postProcessStages.remove(this.stage); } catch { /* ignore */ }
  }
}
