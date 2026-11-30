// "aero-50-grade": gentle time-of-day colour grade (clean daylight contrast, warm golden hour,
// slightly cool night), a light vignette in the drone cam, and a 1-LSB dither against banding.
// Fades out while the diorama (its own palette) is on and backs off under the illustrated look.
import * as Cesium from "cesium";
import { GRADE } from "./glsl.js";

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export class Grade {
  constructor(viewer) {
    this.scene = viewer.scene;
    this.v = { strength: 0, night: 0, golden: 0, contrast: 0.1, sat: 1.05, vignette: 0 };
    const V = this.v;
    this.stage = new Cesium.PostProcessStage({
      name: "aero-50-grade", fragmentShader: GRADE,
      uniforms: {
        u_strength: () => V.strength, u_night: () => V.night, u_golden: () => V.golden,
        u_contrast: () => V.contrast, u_sat: () => V.sat, u_vignette: () => V.vignette,
      },
    });
    this.scene.postProcessStages.add(this.stage);
  }

  /** f: { night, sunElev (deg, focus point), space 0..1, dio 0..1, ill 0..1, drone, cine } */
  update(f, dt) {
    const V = this.v, k = Math.min(1, dt * 2);
    const ground = 1 - f.space;
    const golden = smooth(-5, 1, f.sunElev) * (1 - smooth(7, 18, f.sunElev)) * (1 - f.night * 0.8);
    V.night += (f.night * ground - V.night) * k;
    V.golden += (golden * ground - V.golden) * k;
    V.contrast += ((0.14 - 0.06 * f.night) * ground + 0.04 * f.space - V.contrast) * k;
    V.sat += (1 + (0.06 - 0.16 * f.night + 0.04 * golden) * ground - V.sat) * k;
    V.vignette += ((f.drone ? 0.2 : f.cine ? 0.14 : 0) - V.vignette) * k;
    V.strength += ((1 - f.dio) * (1 - 0.45 * f.ill) - V.strength) * k;
  }
}
