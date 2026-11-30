// Real-time sun, moon, sky, haze and scene lighting (with an optional time-of-day offset).
//
// Light: the real sun (Cesium SunLight: true direction, so the globe shows the real terminator and
// shadows are exact) whose colour / intensity follow the sky model (src/atmosphere/skyModel.js) by
// the sun elevation at the camera: white by day, golden then orange at low sun (air-mass reddening),
// a pink -> blue glow after sunset. In deep twilight / night close to the ground a DirectionalLight
// from above takes over (twilight skylight, then moonlight whose colour and strength follow the
// moon's phase and height). Same switching rule as before (SunLight = real sun, DirectionalLight =
// light from above, every globe pixel "day"), which the night-lights add-on relies on; the switch is
// brightness-matched so the ground does not jump. Sky dome, sun disc and haze are driven from the
// same model every frame, through uniforms only (no shader recompiles).
//
// Weather cooperation: the values written here are the BASELINE (fog density, sky / atmosphere HSB)
// that the weather add-on modulates; they are also fed into its captured "orig" so its restoreMood()
// and per-frame lerps start from the current sky instead of a stale startup value.
import * as Cesium from "cesium";
import { sunElevation, smoothstep, clamp, lerp } from "./geo.js";
import { quality } from "./quality.js";
import { computeSky } from "../atmosphere/skyModel.js";
import { installSkyShaders } from "../atmosphere/skyShader.js";
import { OceanGlint } from "../atmosphere/glint.js";

const SPACE_SUN = 1.6; // sun intensity seen from orbit (a slightly lower sun keeps the day side contrasty)
const SKY_ENTER_H = 60000, SKY_EXIT_H = 85000; // camera height hysteresis (m) for the light from above
const SKY_ENTER_N = 0.72, SKY_EXIT_N = 0.62; // night factor hysteresis (view focus)
const FOG_BASE = 1.6e-4; // fog density baseline (LOD + haze), weather scales it by visibility
const R2D = 180 / Math.PI, D2R = Math.PI / 180;
// shadow map per quality tier: atlas size (4 cascades) and range
const SHADOW_TIER = [{ size: 1024, dist: 2000 }, { size: 2048, dist: 3000 }, { size: 2048, dist: 4200 }, { size: 4096, dist: 5500 }];

const v3 = () => new Cesium.Cartesian3();
const S = { sunI: v3(), sun: v3(), moonI: v3(), moon: v3(), up: v3(), h: v3(), mh: v3(), a: v3(), b: v3(), c: v3(), d: v3(), m3: new Cesium.Matrix3() };

export class Environment {
  constructor(viewer, layers) {
    this.viewer = viewer;
    this.layers = layers;
    this.offsetHours = 0;
    this.night = 0; // night factor at the view focus (other modules: lights, labels)
    this.sunElev = 0; // sun elevation at the view focus (deg)
    this.sunElevCam = 0; // sun elevation at the camera (deg): drives the sky
    this.lightsEnabled = true;
    this.spaceSun = SPACE_SUN;
    const scene = viewer.scene;
    this.sun = new Cesium.SunLight({ color: new Cesium.Color(1, 1, 1, 1), intensity: 2.2 });
    this.moon = new Cesium.DirectionalLight({ direction: new Cesium.Cartesian3(0, 0, -1), color: new Cesium.Color(0.62, 0.72, 1.0, 1), intensity: 0.5 });
    this.light = this.sun;
    this.moonlit = false; // true while the light from above (twilight sky / moon) is active
    this.lightMode = "sun";
    scene.light = this.sun;
    viewer.clock.shouldAnimate = false;
    this.sky = {}; // sky model output (read-only for other modules: env.sky.golden, .sunK, .nightK ...)
    this.moonIllum = 0; this.moonElev = -90;
    this.sunDirWC = new Cesium.Cartesian3(1, 0, 0);
    this.hazeK = 1;
    // uniforms of the sky / sun shaders
    const c4 = () => new Cesium.Cartesian4();
    this.U = { skyA: c4(), skyB: c4(), skyC: c4(), skyD: c4(), skyE: c4(), sunA: c4(), sunB: c4(), sunC: c4() };
    try { this.shaders = installSkyShaders(Cesium, scene, this.U); }
    catch (e) { console.warn("[env] sky shaders unavailable:", e.message); this.shaders = {}; }
    this.glint = new OceanGlint(scene); // sun glint on the oceans from orbit
    // models / 3D tiles: fog + atmosphere follow the real sun (dark haze at night, not daylight blue)
    if (scene.atmosphere) scene.atmosphere.dynamicLighting = Cesium.DynamicAtmosphereLightingType.SUNLIGHT;
    // the orbit look configured in viewer.js; near the ground the sky model takes over
    const sky = scene.skyAtmosphere;
    this.spaceLook = sky ? {
      intensity: sky.atmosphereLightIntensity, mie: sky.atmosphereMieCoefficient.x, mieG: sky.atmosphereMieAnisotropy,
      hue: sky.hueShift, sat: sky.saturationShift, bright: sky.brightnessShift, groundAtmo: scene.globe.atmosphereLightIntensity,
    } : null;
    this.baseline = { fog: FOG_BASE, sky: { h: 0, s: 0, b: 0 }, atm: { h: 0, s: 0, b: 0 } }; // what weather modulates
    scene.fog.density = FOG_BASE;

    // shadows: tuned for low sun; update() fades them instead of toggling the map
    this.shadowsWanted = true;
    const sm = scene.shadowMap;
    if (sm) {
      sm.fadingEnabled = false; // Cesium fades below ~6 deg sun: golden-hour shadows are handled here
      // flat ground at 3-6 deg sun has n.l ~ 0.05-0.1: Cesium's terrain "normal shading" (0.3) would put
      // the whole ground into shadow darkness. Keep it > 0 (same shader variant), just much tighter.
      if (sm._terrainBias) sm._terrainBias.normalShadingSmooth = 0.035;
      if (sm._primitiveBias) { sm._primitiveBias.normalOffsetScale = 0.2; sm._primitiveBias.normalShadingSmooth = 0.08; }
    }
    this.shadowDarkness = sm?.darkness ?? 0.45;
    this.shadowMaxDistance = sm?.maximumDistance ?? 4000;
    this.shadowStrength = 0;
    this.globeReceives = true;
    this.applyQuality(quality.tier);
    quality.on(t => this.applyQuality(t));
    this._jd = new Cesium.JulianDate();
    this._date = new Date();
  }

  /** shadow resolution / range and sky detail per quality tier (cheap: texture resize, no rebuild) */
  applyQuality(tier) {
    const scene = this.viewer.scene, sm = scene.shadowMap;
    const q = SHADOW_TIER[clamp(tier | 0, 0, 3)];
    if (sm) {
      if (sm.size !== q.size) sm.size = q.size;
      this.shadowMaxDistance = q.dist;
    }
    if (scene.skyAtmosphere) scene.skyAtmosphere.perFragmentAtmosphere = tier >= 1;
  }

  update(now, lat, lon, camH) {
    const t = now + this.offsetHours * 3600e3;
    const scene = this.viewer.scene;
    this._date.setTime(t);
    const jd = Cesium.JulianDate.fromDate(this._date, this._jd);
    this.viewer.clock.currentTime = jd;
    this.time = t;
    this.sunElev = sunElevation(t, lat, lon);
    this.night = smoothstep(3, -8, this.sunElev);

    // ---- sun + moon directions (same transform as Cesium's czm_sunDirectionWC)
    const M = S.m3;
    const CFT = Cesium.CelestialFrameTransforms;
    if (!(CFT?.computeIcrfToCentralBodyFixedMatrix?.(jd, M)) && !Cesium.Transforms.computeIcrfToFixedMatrix(jd, M)) Cesium.Transforms.computeTemeToPseudoFixedMatrix(jd, M);
    const P = Cesium.Simon1994PlanetaryPositions;
    Cesium.Matrix3.multiplyByVector(M, P.computeSunPositionInEarthInertialFrame(jd, S.sunI), S.sun);
    const sunDir = Cesium.Cartesian3.normalize(S.sun, this.sunDirWC);
    Cesium.Matrix3.multiplyByVector(M, P.computeMoonPositionInEarthInertialFrame(jd, S.moonI), S.moon);
    const camP = scene.camera.positionWC;
    const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(camP, S.up);
    const eCam = Math.asin(clamp(Cesium.Cartesian3.dot(up, sunDir), -1, 1)) * R2D;
    this.sunElevCam = eCam;
    const moonGeo = Cesium.Cartesian3.normalize(S.moon, S.a);
    this.moonIllum = (1 - Cesium.Cartesian3.dot(moonGeo, sunDir)) / 2;
    const moonObs = Cesium.Cartesian3.normalize(Cesium.Cartesian3.subtract(S.moon, camP, S.b), S.b);
    this.moonElev = Math.asin(clamp(Cesium.Cartesian3.dot(up, moonObs), -1, 1)) * R2D;

    // ---- weather haze: the weather add-on scales fog.density by visibility (read last frame's);
    // humid air (small temperature / dew-point spread) is hazier too. Visual only (no LOD change).
    const dio = window.__diorama?.on;
    const wx = window.__weather?.sys?.wx;
    const spread = wx && Number.isFinite(wx.tempC) && Number.isFinite(wx.dewC) ? wx.tempC - wx.dewC : 10;
    const humid = 1 + 0.45 * smoothstep(9, 1.5, spread) * (1 - smoothstep(25000, 120000, camH));
    const wxK = dio ? 1 : clamp(scene.fog.density / FOG_BASE, 1, 3) * humid;
    this.hazeK += (wxK - this.hazeK) * 0.05;

    const sky = computeSky({ e: eCam, camH, moonIllum: this.moonIllum, moonElev: this.moonElev, haze: this.hazeK }, this.sky);
    const space = smoothstep(60000, 2.5e6, camH); // light: 0 near the ground .. 1 from orbit
    const groundSky = 1 - smoothstep(20000, 110000, camH); // sky dome: ground look .. orbit look

    // ---- light: the real sun, or (deep twilight / night near the ground) light from above
    const n = this.night;
    const fromAbove = this.moonlit ? camH < SKY_EXIT_H && n > SKY_EXIT_N : camH < SKY_ENTER_H && n > SKY_ENTER_N;
    this.moonlit = fromAbove;
    this.lightMode = fromAbove ? "sky" : "sun";
    const Lc = sky.light, sp = this.spaceSun;
    let r, g, b;
    if (!fromAbove) {
      if (scene.light !== this.sun) scene.light = this.sun;
      this.light = this.sun;
      // near the ground the model's light; from orbit the real sun lights the day hemisphere fully
      r = lerp(Lc[0], sp, space); g = lerp(Lc[1], sp, space); b = lerp(Lc[2], sp * 0.98, space);
    } else {
      if (scene.light !== this.moon) scene.light = this.moon;
      this.light = this.moon;
      // direction: twilight skylight from the sunset side, then the moon (or overhead), never grazing
      const H = horizontal(sunDir, up, S.h);
      const dir = Cesium.Cartesian3.multiplyByScalar(lift(H, up, sky.twElev, S.c), 1 - sky.nightK, S.d);
      const mh = horizontal(moonObs, up, S.mh);
      const dm = lift(mh, up, Math.max(this.moonElev, sky.moonLift), S.c);
      Cesium.Cartesian3.lerp(up, dm, 0.85 * sky.moonUp, dm); // moon below the horizon: from overhead
      addScaled(dir, Cesium.Cartesian3.normalize(dm, dm), sky.nightK);
      Cesium.Cartesian3.negate(Cesium.Cartesian3.normalize(dir, dir), this.moon.direction);
      // brightness match at the switch: under the sun the globe's night side shows 0.3 x the
      // (max-normalised) light; from above it shows the light itself. Ease to the sky target below.
      // (imagery: nightAlpha on the night side vs dayAlpha under the light from above)
      const mx = Math.max(Lc[0], Lc[1], Lc[2], 1);
      const k = (0.3 * (0.9 - 0.62 * space)) / (mx * (1 - 0.25 * n));
      const w = smoothstep(-4.2, -7, eCam);
      const Ls = sky.skyLight;
      r = lerp(k * Lc[0], Ls[0], w); g = lerp(k * Lc[1], Ls[1], w); b = lerp(k * Lc[2], Ls[2], w);
    }
    const I = Math.max(r, g, b, 1e-4);
    const col = this.light.color;
    col.red = r / I; col.green = g / I; col.blue = b / I;
    this.light.intensity = I;

    // ---- sky dome (blend the orbit look in with height)
    const sa = scene.skyAtmosphere, L = this.spaceLook;
    const base = this.baseline;
    if (sa && L) {
      sa.atmosphereLightIntensity = lerp(L.intensity, sky.skyIntensity, groundSky);
      const mie = lerp(L.mie, sky.skyMie, groundSky);
      const mc = sa.atmosphereMieCoefficient;
      if (mc.x !== mie) { mc.x = mie; mc.y = mie; mc.z = mie; }
      sa.atmosphereMieAnisotropy = lerp(L.mieG, sky.skyMieG, groundSky);
      base.sky.h = L.hue;
      // never exactly 0: COLOR_CORRECT stays defined (no sky program switch)
      base.sky.s = lerp(L.sat, sky.skySat, groundSky) || 1e-4;
      base.sky.b = lerp(L.bright, sky.skyBright, groundSky);
      sa.hueShift = base.sky.h; sa.saturationShift = base.sky.s; sa.brightnessShift = base.sky.b;
    }
    const U = this.U, gs = groundSky;
    U.skyA.x = gs; U.skyA.y = sky.stars; U.skyA.z = sky.belt; U.skyA.w = sky.glow;
    U.skyB.x = sky.glowColor[0]; U.skyB.y = sky.glowColor[1]; U.skyB.z = sky.glowColor[2]; U.skyB.w = eCam * D2R;
    U.skyC.x = sky.nightColor[0]; U.skyC.y = sky.nightColor[1]; U.skyC.z = sky.nightColor[2]; U.skyC.w = sky.zenith;
    // moon: aureole in the sky dome; the disc itself brighter with the phase (a uniform of its material)
    U.skyE.x = sky.moonK * (1 - smoothstep(-2, 6, eCam)) * gs;
    U.skyE.y = sky.horizonFix * gs;
    const mm = scene.moon?._ellipsoidPrimitive?.material?.uniforms;
    if (mm) {
      const mk = 1.25 + 0.9 * sky.moonK * sky.nightK;
      const mcol = mm.color || (mm.color = new Cesium.Color(1, 1, 1, 1));
      mcol.red = mk; mcol.green = mk; mcol.blue = mk * 1.04; mcol.alpha = 1;
    }
    U.skyD.x = sky.beltColor[0]; U.skyD.y = sky.beltColor[1]; U.skyD.z = sky.beltColor[2]; U.skyD.w = sky.shadowTop * D2R;
    // sun disc
    const sun = scene.sun;
    const rTS = sun?._radiusTS || 0.5 / (1 + 10 * (sun?.glowFactor ?? 1));
    U.sunA.x = sky.sunDisc[0]; U.sunA.y = sky.sunDisc[1]; U.sunA.z = sky.sunDisc[2]; U.sunA.w = rTS * sky.discScale;
    U.sunB.x = sky.coronaColor[0]; U.sunB.y = sky.coronaColor[1]; U.sunB.z = sky.coronaColor[2]; U.sunB.w = sky.corona * lerp(1, 0.6, space);
    U.sunC.x = sky.coronaR; U.sunC.y = sky.haloR; U.sunC.z = sky.halo * lerp(1, 0.35, space); U.sunC.w = lerp(sky.sunVis, 1, space);

    // ---- haze / ground atmosphere (fog.density baseline is FOG_BASE; weather scales it)
    const fog = scene.fog;
    if (!dio) fog.visualDensityScalar = sky.fogVisual; // the diorama owns it while on (clear air)
    fog.minimumBrightness = sky.fogMinBright;
    const near = 1 - smoothstep(30000, 400000, camH);
    const globe = scene.globe;
    globe.atmosphereLightIntensity = lerp(L?.groundAtmo ?? 6.5, sky.groundAtmo, near);
    const gm = lerp(21e-6, sky.hazeMie, near), gmc = globe.atmosphereMieCoefficient;
    if (gmc.x !== gm) { gmc.x = gm; gmc.y = gm; gmc.z = gm; }
    const atm = scene.atmosphere;
    if (atm) {
      atm.lightIntensity = sky.groundAtmo;
      const amc = atm.mieCoefficient;
      if (amc.x !== sky.hazeMie) { amc.x = sky.hazeMie; amc.y = sky.hazeMie; amc.z = sky.hazeMie; }
    }
    this.syncWeather(scene);

    // ---- imagery: in sunlight the globe picks day/night alpha per pixel from the light angle; under
    // the moon / twilight light every pixel counts as "day", so the night dimming goes via dayAlpha
    const { base: layer } = this.layers;
    if (layer) {
      layer.dayAlpha = fromAbove ? 1 - 0.25 * n : 1;
      // night side: readable dimmed ground close up, near-black from space
      layer.nightAlpha = layer._styleNight ?? (0.9 - 0.62 * space);
    }
    this.updateShadows(scene, sky, camH);
    this.glint.update(camH);
  }

  /** Feed the baseline into the weather add-on (its "orig" is what restoreMood / the mood lerps use)
   *  and write it directly for when weather mood is off. Weather runs after this in preUpdate. */
  syncWeather(scene) {
    const B = this.baseline;
    scene.fog.density = B.fog;
    const o = window.__weather?.sys?.orig;
    if (o) {
      o.fog = B.fog;
      if (o.sky) { o.sky.h = B.sky.h; o.sky.s = B.sky.s; o.sky.b = B.sky.b; }
      if (o.atm) { o.atm.h = B.atm.h; o.atm.s = B.atm.s; o.atm.b = B.atm.b; }
    }
    const atm = scene.atmosphere;
    if (atm) { atm.hueShift = B.atm.h; atm.saturationShift = B.atm.s; atm.brightnessShift = B.atm.b; }
  }

  /** Shadows: the map stays enabled (every enabled flip re-derives the receive/cast shader variants
   *  of everything on screen = a ~1 s hitch at the 25 km / day-night boundaries). Sun height and
   *  altitude only fade the strength (darkness 1 = invisible); while invisible the cascade range
   *  collapses so the map is "out of view" and Cesium skips the cast passes. Above ~30 km the globe
   *  stops receiving (a command flag, no recompile). Only the user setting turns the map off. */
  updateShadows(scene, sky, camH) {
    const sm = scene.shadowMap;
    if (!sm) return;
    if (!this.shadowsWanted) {
      if (sm.enabled) sm.enabled = false;
      this.shadowStrength = 0;
      return;
    }
    if (!sm.enabled) sm.enabled = true;
    const k = sky.shadow * (1 - smoothstep(18000, 25000, camH));
    this.shadowStrength = k;
    sm.darkness = 1 - (1 - sky.shadowDark) * k;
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

/** unit horizontal component of v at `up` (any horizontal vector if v is vertical) */
function horizontal(v, up, out) {
  const d = Cesium.Cartesian3.dot(v, up);
  Cesium.Cartesian3.subtract(v, Cesium.Cartesian3.multiplyByScalar(up, d, out), out);
  if (Cesium.Cartesian3.magnitudeSquared(out) < 1e-10) {
    Cesium.Cartesian3.cross(up, Cesium.Cartesian3.UNIT_Z, out);
    if (Cesium.Cartesian3.magnitudeSquared(out) < 1e-10) Cesium.Cartesian3.clone(Cesium.Cartesian3.UNIT_X, out);
  }
  return Cesium.Cartesian3.normalize(out, out);
}
/** unit vector at elevation `elevDeg` above the horizon along horizontal direction h */
function lift(h, up, elevDeg, out) {
  const e = elevDeg * D2R, c = Math.cos(e), s = Math.sin(e);
  out.x = h.x * c + up.x * s; out.y = h.y * c + up.y * s; out.z = h.z * c + up.z * s;
  return out;
}
function addScaled(acc, v, k) { acc.x += v.x * k; acc.y += v.y * k; acc.z += v.z * k; return acc; }
