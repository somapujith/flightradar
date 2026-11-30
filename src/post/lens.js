// "aero-30-shafts": god rays + a subtle, occlusion-aware lens flare.
// Rays: half-res mask of open, bright sky (depth at the far plane, weighted by luminance so the
// cloud stage drawn before us and terrain / buildings / aircraft occlude it), blurred radially
// toward the sun's screen position in two passes (coarse + fine). Flare: a glare / faint starburst
// at the sun and a few soft ghosts along the sun -> centre axis, scaled by how much of the sun disc
// is visible (measured from depth + luminance in a tiny pass).
import * as Cesium from "cesium";
import { SHAFT_MASK, SHAFT_BLUR, SHAFT_VIS, SHAFT_MIX } from "./glsl.js";

const { PostProcessStage: Stage, PostProcessStageComposite: Composite, PostProcessStageSampleMode: SM, Cartesian2, Cartesian3, Cartesian4, Matrix4 } = Cesium;
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const D2R = Math.PI / 180;
const s4 = new Cartesian4(), s4b = new Cartesian4(), s3 = new Cartesian3(), sN = new Cartesian3();

export class Lens {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.sun = new Cartesian2(-2, -2);
    this.tint = new Cartesian3(1, 0.95, 0.85);
    this.aspect = 1.6;
    this.shaft = 0; this.flare = 0; this.thresh = 0.62;
    this.sunEl = -90; this.sunVisible = false;
    this.offT = 0;
    const U = { u_sun: () => this.sun, u_aspect: () => this.aspect };
    const mask = new Stage({ name: "aero-30-shafts-mask", fragmentShader: SHAFT_MASK, textureScale: 0.5, sampleMode: SM.LINEAR, uniforms: { ...U, u_thresh: () => this.thresh } });
    const a = new Stage({ name: "aero-30-shafts-a", fragmentShader: SHAFT_BLUR, textureScale: 0.5, sampleMode: SM.LINEAR, uniforms: { u_sun: () => this.sun, u_len: 0.85 } });
    const b = new Stage({ name: "aero-30-shafts-b", fragmentShader: SHAFT_BLUR, textureScale: 0.5, sampleMode: SM.LINEAR, uniforms: { u_sun: () => this.sun, u_len: 0.85 / 20 } });
    const chain = new Composite({ name: "aero-30-shafts-chain", stages: [mask, a, b], inputPreviousStageTexture: true });
    const vis = new Stage({ name: "aero-30-shafts-vis", fragmentShader: SHAFT_VIS, textureScale: 1 / 128, uniforms: { ...U } });
    const mix = new Stage({
      name: "aero-30-shafts-mix", fragmentShader: SHAFT_MIX,
      uniforms: { ...U, u_shafts: "aero-30-shafts-chain", u_vis: "aero-30-shafts-vis", u_shaft: () => this.shaft, u_flare: () => this.flare, u_tint: () => this.tint },
    });
    this.stage = new Composite({ name: "aero-30-shafts", stages: [chain, vis, mix], inputPreviousStageTexture: false });
    this.stage.enabled = false;
    this.scene.postProcessStages.add(this.stage);
  }

  /** sun screen position (uv) + elevation at the camera; false when the sun is behind the camera */
  locateSun() {
    const scene = this.scene, cam = scene.camera;
    const us = scene.context.uniformState;
    const sunWC = us?.sunDirectionWC;
    if (!sunWC) return false;
    const n = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, sN);
    this.sunEl = Math.asin(Math.max(-1, Math.min(1, Cesium.Cartesian3.dot(sunWC, n)))) / D2R;
    const dirEC = Matrix4.multiplyByPointAsVector(cam.viewMatrix, sunWC, s3);
    s4.x = dirEC.x; s4.y = dirEC.y; s4.z = dirEC.z; s4.w = 0;
    const clip = Matrix4.multiplyByVector(cam.frustum.projectionMatrix, s4, s4b);
    if (clip.w <= 1e-6) return false;
    this.sun.x = clip.x / clip.w * 0.5 + 0.5;
    this.sun.y = clip.y / clip.w * 0.5 + 0.5;
    return true;
  }

  /** f: { camH, dio, drone, cine, tier, night } */
  update(f, dt) {
    const cv = this.scene.canvas;
    this.aspect = (cv.clientWidth || 16) / (cv.clientHeight || 9);
    const front = this.locateSun();
    const el = this.sunEl;
    let shaft = 0, flare = 0;
    if (front && f.tier >= 1 && !f.dio) {
      const sx = this.sun.x, sy = this.sun.y;
      const out = Math.max(0, -sx, sx - 1, -sy, sy - 1); // distance outside the screen (uv)
      const up = smooth(-2.5, 2.5, el);
      const height = 1 - smooth(12000, 45000, f.camH);
      const golden = 1 - smooth(6, 22, el);
      shaft = up * height * (1 - smooth(0.05, 0.45, out)) * (0.13 + 0.2 * golden);
      const onScreen = 1 - smooth(0.0, 0.06, out);
      flare = up * height * onScreen * (f.cine || f.drone ? 1 : 0.65) * (1 - f.night);
      // warm low sun, near-white high sun
      const w = golden;
      this.tint.x = 1.0; this.tint.y = 0.96 - 0.3 * w; this.tint.z = 0.88 - 0.48 * w;
      this.thresh = 0.6 + 0.12 * (1 - golden);
    }
    this.shaft += (shaft - this.shaft) * Math.min(1, dt * 4);
    this.flare += (flare - this.flare) * Math.min(1, dt * 4);
    this.sunVisible = front;
    const want = shaft > 0.004 || flare > 0.004;
    const now = performance.now();
    if (want) this.offT = now;
    const on = want || (this.stage.enabled && now - this.offT < 1500 && (this.shaft > 0.002 || this.flare > 0.002));
    if (this.stage.enabled !== on) this.stage.enabled = on;
  }
}
