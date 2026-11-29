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
// night-lights tone: layer brightness at the reference light factor NIGHT_REF_K (0.3 ambient x
// sun 2.3). The layer gamma g (viewer.js) raises the colour to 1/g after brightness, so keeping the
// look constant under another light factor K needs brightness x (REF_K / K)^g.
const NIGHT_REF_K = 0.69, NIGHT_BRIGHTNESS = 2.0;
// from orbit a slightly lower sun keeps the day side contrasty (deep oceans, less washed-out haze)
const SPACE_SUN = 1.6;

export class Environment {
  constructor(viewer, layers) {
    this.viewer = viewer;
    this.layers = layers;
    this.offsetHours = 0;
    this.night = 0;
    this.sunElev = 0;
    this.moonlit = false;
    this.lightsEnabled = true;
    this.nightBrightness = NIGHT_BRIGHTNESS; // night-lights exposure (tunable)
    this.spaceSun = SPACE_SUN; // sun intensity seen from orbit
    this.sun = new Cesium.SunLight({ intensity: 2.2 });
    this.moon = new Cesium.DirectionalLight({ direction: new Cesium.Cartesian3(0, 0, -1), color: new Cesium.Color(0.62, 0.72, 1.0, 1), intensity: 0.5 });
    viewer.scene.light = this.sun;
    viewer.clock.shouldAnimate = false;
    this.shadowsWanted = true;
    // shadow look as configured in viewer.js; update() fades it instead of toggling the map
    const sm = viewer.scene.shadowMap;
    this.shadowDarkness = sm?.darkness ?? 0.45;
    this.shadowMaxDistance = sm?.maximumDistance ?? 4000;
    this.shadowStrength = 0;
    this.globeReceives = true;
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
    }
    const space = smoothstep(60000, 2.5e6, camH); // 0 near the ground .. 1 from orbit
    if (!moon) {
      if (scene.light !== this.sun) scene.light = this.sun;
      // near the ground the sun dims with the local night (models); from orbit the real sun lights
      // the day hemisphere fully wherever the camera happens to look
      const local = clamp(2.3 * (1 - n * 1.15), 0.25, 2.3);
      this.sun.intensity = local + (this.spaceSun - local) * space;
    }

    // imagery: in sunlight the shader picks day/night alpha per pixel from the real sun angle;
    // under moonlight every pixel counts as "day", so night tinting is done via the day alphas.
    const { base, nightLights } = this.layers;
    const lights = this.lightsEnabled;
    if (base) {
      base.dayAlpha = moon ? 1 - 0.25 * n : 1;
      // night side: readable dimmed ground close up, near-black from space so the lights pop
      base.nightAlpha = base._styleNight ?? (0.9 - 0.62 * space);
    }
    if (nightLights) {
      nightLights.show = lights;
      // close up the 500 m/px lights texture becomes a blurry glow: fade it out below ~4 km
      const near = smoothstep(2500, 22000, camH);
      nightLights.nightAlpha = 0.5 + 0.5 * near;
      nightLights.dayAlpha = moon ? n * 0.75 * near : 0;
      // The globe shader multiplies the night side by (ambient 0.3 x light intensity), or by the
      // moonlight close up, then applies exposure 1-exp(-2x). Normalise the layer so the same
      // Black Marble pixel looks the same under any light: warm, crisp lights on a deep navy
      // ground instead of the old over-brightened grey haze.
      const lightK = moon ? this.moon.intensity : 0.3 * this.sun.intensity;
      const comp = Math.pow(clamp(NIGHT_REF_K / Math.max(lightK, 1e-3), 0.25, 10), nightLights.gamma);
      // below ~1500 km the 500 m Black Marble pixels are magnified: tone them down a little so
      // dense cores stay lit texture instead of saturating into one white blob
      const closeTaper = 0.55 + 0.45 * smoothstep(1e5, 1.5e6, camH);
      nightLights.brightness = this.nightBrightness * comp * closeTaper;
      // close to the ground the unlit (navy) background is keyed out so the lights overlay the
      // dimmed satellite ground; from orbit the whole image is the night side (no keyed fringes)
      nightLights.colorToAlphaThreshold = 0.1 * (1 - smoothstep(150000, 1.5e6, camH));
    }
    this.updateShadows(scene, n, camH);
  }

  /** Shadows: the map stays enabled (every enabled flip re-derives the receive/cast shader variants
   *  of everything on screen = a ~1 s hitch at the 25 km / day-night boundaries). Night and altitude
   *  only fade the strength (darkness 1 = invisible); while invisible the cascade range collapses so
   *  the map is "out of view" and Cesium skips the cast passes. Above ~30 km the globe stops
   *  receiving (a command flag, no recompile) so high-altitude terrain variants don't also compile
   *  shadow-receiving twins. Only the user setting (shadowsWanted) turns the map off. */
  updateShadows(scene, n, camH) {
    const sm = scene.shadowMap;
    if (!sm) return;
    if (!this.shadowsWanted) {
      if (sm.enabled) sm.enabled = false;
      this.shadowStrength = 0;
      return;
    }
    if (!sm.enabled) sm.enabled = true;
    const k = (1 - smoothstep(0.45, 0.6, n)) * (1 - smoothstep(18000, 25000, camH));
    this.shadowStrength = k;
    sm.darkness = 1 - (1 - this.shadowDarkness) * k;
    sm.maximumDistance = k > 0.002 ? this.shadowMaxDistance : 1;
    const globe = scene.globe;
    if (globe) {
      const recv = this.globeReceives ? camH < 32000 : camH < 25000;
      if (recv !== this.globeReceives) {
        this.globeReceives = recv;
        globe.shadows = recv ? Cesium.ShadowMode.RECEIVE_ONLY : Cesium.ShadowMode.DISABLED;
      }
    }
  }

  localTimeString() {
    const d = new Date(this.time || Date.now());
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}Z`;
  }
}

const scratch = new Cesium.Cartesian3();
