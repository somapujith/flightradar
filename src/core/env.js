// Real-time sun, day/night cycle and scene lighting (with an optional time-of-day offset).
import * as Cesium from "cesium";
import { sunElevation, smoothstep, clamp } from "./geo.js";

export class Environment {
  constructor(viewer, layers) {
    this.viewer = viewer;
    this.layers = layers;
    this.offsetHours = 0;
    this.night = 0;
    this.sunElev = 0;
    this.sun = new Cesium.SunLight({ intensity: 2.2 });
    this.moon = new Cesium.DirectionalLight({ direction: new Cesium.Cartesian3(0, 0, -1), color: new Cesium.Color(0.62, 0.72, 1.0, 1), intensity: 0.5 });
    viewer.scene.light = this.sun;
    viewer.clock.shouldAnimate = false;
    this.shadowsWanted = true;
  }

  update(now, lat, lon, camH) {
    const t = now + this.offsetHours * 3600e3;
    const scene = this.viewer.scene;
    this.viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date(t), this.viewer.clock.currentTime);
    this.time = t;
    this.sunElev = sunElevation(t, lat, lon);
    this.night = smoothstep(3, -8, this.sunElev);
    const n = this.night;
    if (n > 0.75) {
      // moonlight: soft, from above the viewer so models aren't lit through the earth
      if (scene.light !== this.moon) scene.light = this.moon;
      const up = Cesium.Cartesian3.normalize(scene.camera.positionWC, scratch);
      this.moon.direction = Cesium.Cartesian3.negate(up, this.moon.direction);
      this.moon.intensity = 0.55;
    } else {
      if (scene.light !== this.sun) scene.light = this.sun;
      this.sun.intensity = clamp(2.3 * (1 - n * 1.15), 0.25, 2.3);
    }
    // night-time imagery: city lights from altitude, dimmed satellite near the ground
    const { base, nightLights } = this.layers;
    if (nightLights) nightLights.nightAlpha = smoothstep(2500, 90000, camH);
    if (base) base.nightAlpha = 0.1 + 0.18 * (1 - smoothstep(2000, 60000, camH));
    const sm = scene.shadowMap;
    const wantShadows = this.shadowsWanted && n < 0.6 && camH < 25000;
    if (sm && sm.enabled !== wantShadows) sm.enabled = wantShadows;
  }

  localTimeString() {
    const d = new Date(this.time || Date.now());
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}Z`;
  }
}

const scratch = new Cesium.Cartesian3();
