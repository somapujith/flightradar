// Sky model: everything the sky, light and haze need as a smooth function of the sun elevation at
// the observer (degrees), the moon and the camera height. Pure math, no Cesium: env.js applies it.
//
// Colours are display-space (sRGB-ish 0..1) unless noted. All curves are smoothsteps of the sun
// elevation, so the look changes continuously while the sun moves (no steps, no shader switches).

const D2R = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const mix3 = (a, b, t, o) => { o[0] = lerp(a[0], b[0], t); o[1] = lerp(a[1], b[1], t); o[2] = lerp(a[2], b[2], t); return o; };

// Combined (Rayleigh + aerosol) vertical optical depth per channel, toned for an eye-adapted look:
// noon is white, 10 deg golden, 2 deg deep orange, 0 deg red.
const TAU = [0.03, 0.053, 0.099];

/** Kasten-Young relative air mass (finite at and slightly below the horizon). */
export function airMass(eDeg) {
  const e = Math.max(eDeg, -1.2);
  return 1 / (Math.sin(e * D2R) + 0.50572 * Math.pow(e + 6.07995, -1.6364));
}

/** Direct sunlight colour after the atmosphere at elevation e, normalised so the max channel is 1.
 *  `turbid` > 1 = hazier air (extra aerosol: lower sun gets redder sooner). */
export function sunColor(eDeg, turbid, out) {
  const dm = Math.max(0, airMass(eDeg) - 1);
  const k = 0.85 + 0.15 * turbid;
  let m = 0;
  for (let i = 0; i < 3; i++) { out[i] = Math.exp(-TAU[i] * k * dm); m = Math.max(m, out[i]); }
  for (let i = 0; i < 3; i++) out[i] /= m || 1;
  return out;
}

/** Fraction of the moon's disc that is lit, from the sun and moon directions (unit vectors, ECEF). */
export function moonIllumination(sunDir, moonDir) {
  const c = sunDir.x * moonDir.x + sunDir.y * moonDir.y + sunDir.z * moonDir.z;
  return (1 - c) / 2;
}

const T = [0, 0, 0], A = [0, 0, 0], B = [0, 0, 0], C = [0, 0, 0];
const SKY_FILL = [0.56, 0.68, 0.92]; // blue skylight mixed into the sunlight at low sun
const TW_HI = [0.92, 0.66, 0.74], TW_LO = [0.46, 0.55, 1.0]; // light after sunset: pink -> blue
const MOON_NEW = [0.46, 0.56, 0.92], MOON_FULL = [0.74, 0.82, 1.0];
const TW_BLUE = [0.42, 0.50, 1.0]; // deep-twilight skylight
const GLOW_RED = [0.55, 0.20, 0.12], GLOW_ORANGE = [0.95, 0.50, 0.20], GLOW_GOLD = [1.0, 0.72, 0.42];
const BELT_LO = [0.80, 0.58, 0.68], BELT_HI = [0.98, 0.70, 0.66];

/**
 * Compute the per-frame sky state.
 * @param {object} p  { e: sun elevation at the observer (deg), camH (m), moonIllum 0..1,
 *                      moonElev (deg), haze: weather haze factor (1 = normal, >1 hazier) }
 * @param {object} o  output object (reused)
 */
export function computeSky(p, o) {
  const e = p.e, camH = p.camH, haze = p.haze ?? 1;
  const moonUp = smooth(-1, 12, p.moonElev ?? -90);
  const moonK = (p.moonIllum ?? 0) * moonUp; // how much moonlight there is
  o.moonUp = moonUp; o.moonK = moonK;

  // ---- regimes (by sun elevation at the observer)
  const sunK = smooth(-1.6, 1.2, e); // direct sun above the horizon
  const nightK = smooth(-5.5, -11, e); // nautical twilight end -> night
  const twK = (1 - sunK) * (1 - nightK); // civil / nautical twilight
  o.sunK = sunK; o.twK = twK; o.nightK = nightK;
  const golden = smooth(16, 3, e) * sunK; // 0 by day .. 1 at golden hour / sunset
  o.golden = golden;

  // ---- "sun" light (Cesium SunLight: true sun direction). HDR colour x intensity; below the
  // horizon it is the twilight glow lighting the ground (the globe shows 0.3 x it on its night side)
  sunColor(e, haze, T);
  const fill = 0.12 + 0.16 * smooth(20, 0, e); // skylight share of the light at low sun
  for (let i = 0; i < 3; i++) A[i] = T[i] * (1 - fill) + SKY_FILL[i] * fill;
  let m = Math.max(A[0], A[1], A[2]);
  for (let i = 0; i < 3; i++) A[i] /= m;
  const iSun = lerp(1.25, 2.3, smooth(0, 16, e));
  mix3(TW_LO, TW_HI, smooth(-5, -0.3, e), B);
  const iTw = lerp(1.0, 1.2, smooth(-4, 0, e));
  const sk = smooth(-1.2, 0.6, e);
  const L = o.light || (o.light = [0, 0, 0]);
  for (let i = 0; i < 3; i++) L[i] = sk * iSun * A[i] + (1 - sk) * iTw * B[i];

  // ---- "sky" light (DirectionalLight from above, deep twilight / night): blue skylight -> moon
  const mc = mix3(MOON_NEW, MOON_FULL, moonK, C);
  const iMoon = 0.30 + 0.33 * Math.pow(moonK, 1.3);
  const iTwB = lerp(0.30, 0.36, smooth(-9, -5, e));
  const n2 = smooth(-6, -11, e);
  const Ls = o.skyLight || (o.skyLight = [0, 0, 0]);
  for (let i = 0; i < 3; i++) Ls[i] = (1 - n2) * iTwB * TW_BLUE[i] + n2 * iMoon * mc[i];
  o.iMoon = iMoon;
  o.twElev = 36; // twilight skylight: from the bright sky over the sunset
  o.moonLift = 28; // moonlight never grazes lower than this (soft, readable)

  // ---- shadows: strong at golden hour, fade with the direct sun
  o.shadow = smooth(0.6, 3.2, e);
  o.shadowDark = lerp(0.42, 0.36, golden); // golden hour: deeper, longer shadows

  // ---- sky dome (SkyAtmosphere) near the ground; env blends towards the orbit look with height
  // the scattering is over-exposed into a white dome at low sun: lower the gain as the sun drops
  o.skyIntensity = lerp(lerp(24, 40, smooth(2, 22, e)), 19, smooth(-1, -7, e));
  o.skyMie = lerp(12e-6, 8e-6, golden);
  o.skyMieG = lerp(0.92, 0.945, golden);
  o.skySat = 0.08 + 0.10 * golden;
  o.skyBright = -0.02 * golden;

  // custom sky terms (see skyShader.js)
  // twilight glow on the sun side (multiple scattering that the single-scattering model lacks)
  o.glow = smooth(-13, -3.5, e) * (1 - smooth(1, 9, e)) * (0.55 + 0.25 * (1 - sunK));
  const gc = o.glowColor || (o.glowColor = [0, 0, 0]);
  mix3(GLOW_RED, GLOW_ORANGE, smooth(-10, -4, e), gc); // deep red .. orange
  mix3(gc, GLOW_GOLD, smooth(-3, 2, e), gc); // .. golden while the sun is up
  // deep-blue zenith during civil/nautical twilight
  o.zenith = smooth(-14, -4, e) * (1 - smooth(-1.5, 4, e));
  // Earth's shadow + Belt of Venus on the anti-solar horizon
  o.belt = smooth(4.5, 0.5, e) * smooth(-8.5, -3, e);
  o.shadowTop = Math.max(-e, 0) * 1.1 + 1.2; // deg above the horizon
  const bc = o.beltColor || (o.beltColor = [0, 0, 0]);
  mix3(BELT_LO, BELT_HI, smooth(-3, 2, e), bc);
  // night sky: faint airglow, brighter (and bluer) under a moon
  const nc = o.nightColor || (o.nightColor = [0, 0, 0]);
  nc[0] = 0.010 + 0.040 * moonK; nc[1] = 0.014 + 0.060 * moonK; nc[2] = 0.030 + 0.110 * moonK;
  // star visibility: twilight fade, washed out by moonlight; stars come out earlier at altitude
  const high = smooth(6000, 40000, camH);
  o.stars = Math.max(smooth(-4.5, -12, e), high * smooth(1, -7, e)) * (1 - 0.45 * moonK * (1 - high));

  // ---- sun disc + corona (display colours; the disc may exceed 1 before clamping)
  const sd = o.sunDisc || (o.sunDisc = [0, 0, 0]);
  sunColor(e + 0.3, haze * 1.25, T);
  const hot = smooth(0, 25, e);
  // the disc is added on top of the sky (additive): bright and saturated at the horizon, white high up
  for (let i = 0; i < 3; i++) sd[i] = lerp(T[i], 1, 0.15 + 0.85 * hot) * lerp(1.4, 2.4, hot);
  const cc = o.coronaColor || (o.coronaColor = [0, 0, 0]);
  for (let i = 0; i < 3; i++) cc[i] = lerp(T[i] * 0.9 + 0.1 * T[0], 1, 0.15 + 0.6 * hot);
  o.corona = lerp(0.75, 0.45, hot); // tight bright corona around the disc
  o.coronaR = lerp(1.3, 0.8, hot); // falloff (in disc radii)
  o.halo = lerp(0.32, 0.12, hot); // wide soft halo
  o.haloR = lerp(8, 5, hot);
  o.sunVis = smooth(-1.2, 1.0, e + 0.6) * lerp(0.85, 1, hot) / Math.sqrt(haze);
  o.discScale = lerp(1.75, 1.35, hot); // slightly enlarged disc (reads as "the sun" at 60 deg fov)

  // ---- aerial perspective (Cesium fog look; the weather add-on scales fog.density on top)
  // haze is warm and luminous at golden hour, bright by day, dark and thin at night
  // (Cesium fog: haze = 1 - exp(-k (s + 1) s (1 + k)), s = distance x density(camera height); k here)
  o.fogVisual = lerp(lerp(lerp(1.0, 1.1, golden), 0.8, twK), 0.42, nightK) * Math.min(2.6, Math.pow(haze, 1.25));
  o.fogMinBright = lerp(lerp(lerp(0.9, 0.7, golden), 0.3, twK), 0.04 + 0.05 * moonK, nightK);
  o.hazeMie = lerp(lerp(7e-6, 16e-6, golden), 10e-6, twK); // haze scattering: blue-grey by day, golden at low sun
  o.horizonFix = 0.75 * smooth(3, 12, e) * (1 - 0.7 * golden);
  o.groundAtmo = lerp(lerp(lerp(8, 9, golden), 8, twK), 6, nightK); // haze/fog brightness near the ground
  return o;
}
