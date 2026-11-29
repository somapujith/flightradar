// Real-time sun, day/night cycle and scene lighting (with an optional time-of-day offset).
//
// From altitude the scene is always lit by the real sun, so the globe shows the true terminator
// with NASA city lights on the night side. Close to the ground at night (where the aircraft and
// airport models are visible) a soft moonlight takes over so models aren't lit "through" the
// earth; the ground then shows dimmed imagery with the city-lights layer as a warm overlay.
import * as Cesium from "cesium";
import { sunElevation, smoothstep, clamp } from "./geo.js";

const MOON_ENTER_H = 60000, MOON_EXIT_H = 85000; // camera height hysteresis (m)
const MOON_ENTER_N = 0.72, MOON_EXIT_N = 0.62; // night factor hysteresis

export class Environment {
  constructor(viewer, layers) {
    this.viewer = viewer;
    this.layers = layers;
    this.offsetHours = 0;
    this.night = 0;
    this.sunElev = 0;
    this.moonlit = false;
    this.lightsEnabled = true;
    this.sun = new Cesium.SunLight({ intensity: 2.2 });
    this.moon = new Cesium.DirectionalLight({ direction: new Cesium.Cartesian3(0, 0, -1), color: new Cesium.Color(0.62, 0.72, 1.0, 1), intensity: 0.5 });
    viewer.scene.light = this.sun;
    viewer.clock.shouldAnimate = false;
    this.shadowsWanted = true;
    this._jd = new Cesium.JulianDate();
    this._date = new Date();
  }

  update(now, lat, lon, camH) {
    const t = now + this.offsetHours * 3600e3;
    const scene = this.viewer.scene;
    this._date.setTime(t);
    this.viewer.clock.currentTime = Cesium.JulianDate.fromDate(this._date, this._jd);
    this.time = t;
    this.sunElev = sunElevation(t, lat, lon);
    this.night = smoothstep(3, -8, this.sunElev);
    const n = this.night;

    // light source: hysteresis on both camera height and darkness so it never flickers
    const moon = this.moonlit
      ? camH < MOON_EXIT_H && n > MOON_EXIT_N
      : camH < MOON_ENTER_H && n > MOON_ENTER_N;
    this.moonlit = moon;
    if (moon) {
      if (scene.light !== this.moon) scene.light = this.moon;
      // soft light from above the viewer
      const up = Cesium.Cartesian3.normalize(scene.camera.positionWC, scratch);
      this.moon.direction = Cesium.Cartesian3.negate(up, this.moon.direction);
      this.moon.intensity = 0.42 + 0.12 * (1 - n);
    } else {
      if (scene.light !== this.sun) scene.light = this.sun;
      this.sun.intensity = clamp(2.3 * (1 - n * 1.15), 0.25, 2.3);
    }

    // imagery: in sunlight the shader picks day/night alpha per pixel from the real sun angle;
    // under moonlight every pixel counts as "day", so night tinting is done via the day alphas.
    const { base, nightLights } = this.layers;
    const space = smoothstep(60000, 2.5e6, camH); // 0 near the ground .. 1 from orbit
    const lights = this.lightsEnabled;
    if (base) {
      base.dayAlpha = moon ? 1 - 0.25 * n : 1;
      // night side: readable dimmed ground close up, near-black from space so the lights pop
      base.nightAlpha = base._styleNight ?? (0.9 - 0.86 * space);
    }
    if (nightLights) {
      nightLights.show = lights;
      // close up the 500 m/px lights texture becomes a blurry glow: fade it out below ~4 km
      const near = smoothstep(2500, 22000, camH);
      nightLights.nightAlpha = 0.5 + 0.5 * near;
      nightLights.dayAlpha = moon ? n * 0.75 * near : 0;
    }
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
