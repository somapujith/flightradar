// Global surface weather state shared by every airport scene (wet film, puddles, rain, snow cover,
// sky colours for reflections), updated once per frame by AirportManager.update. Source: the sky &
// weather add-on (window.__weatherState, else window.__weather.sys.wx). Debug: window.__airportWx.
import * as Cesium from "cesium";
import { clamp, smoothstep } from "../core/geo.js";

const { Cartesian3 } = Cesium;

// ------------------------------------------------------------------ global surface state
export const SURF = {
  t: NaN, wet: 0, puddle: 0, rain: 0, snow: 0, snowFall: 0, time: 0, night: 0, overcast: 0,
  skyZen: new Cartesian3(0.2, 0.38, 0.7), skyHor: new Cartesian3(0.66, 0.74, 0.84), sunCol: new Cartesian3(1, 0.95, 0.85),
  source: "none", force: null,
};
const fin = (v, d = null) => (Number.isFinite(v) ? v : d);
/** precipitation value -> 0..1 intensity (values > 1 are read as mm/h) */
const inten = v => { v = +v || 0; return v <= 0 ? 0 : v <= 1 ? v : clamp(0.35 + v / 12, 0, 1); };

function readWeather() {
  const ws = globalThis.__weatherState;
  if (ws && typeof ws === "object") {
    return {
      src: "weatherState",
      rain: inten(ws.rain ?? ws.rainRate), snow: inten(ws.snow ?? ws.snowRate),
      wet: fin(ws.wetness), cover: fin(ws.snowCover ?? ws.snowDepth ?? ws.groundSnow),
      cloud: fin(ws.cloud ?? ws.cloudCover), temp: fin(ws.tempC),
    };
  }
  const wx = globalThis.__weather?.sys?.wx;
  if (wx) {
    const r = inten(wx.precipRate);
    let cloud = 0;
    for (const l of wx.layers || []) cloud = Math.max(cloud, l.cover || 0);
    return { src: "wx", rain: wx.precipType === "snow" ? 0 : r, snow: wx.precipType === "snow" ? r : 0, wet: null, cover: null, cloud, temp: fin(wx.tempC) };
  }
  return { src: "none", rain: 0, snow: 0, wet: null, cover: null, cloud: null, temp: null };
}

const towards = (v, target, upRate, downRate, dt) => (target > v ? Math.min(target, v + upRate * dt) : Math.max(target, v - downRate * dt));
const set3 = (c, r, g, b) => { c.x = r; c.y = g; c.z = b; };
const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** once per frame (AirportManager.update): weather -> wetness / puddles / snow, sky colours */
export function updateSurface(now, night) {
  if (now === SURF.t) return;
  const dt = Number.isFinite(SURF.t) ? clamp((now - SURF.t) / 1000, 0, 0.5) : 0;
  SURF.t = now;
  SURF.time = now / 1000;
  SURF.night = night;
  const w = readWeather();
  SURF.source = w.src;
  const f = SURF.force;
  const rain = f?.rain ?? w.rain;
  const snowFall = f?.snowFall ?? w.snow;
  const warm = w.temp == null || w.temp > 0.5;
  // water film: wets within ~1 min of rain, dries over ~6 min; puddles fill over ~2 min and stay
  // ~20 min. Melting snow on a warm surface keeps the pavement wet.
  const wetTarget = Math.max(rain > 0.01 ? 0.75 + 0.25 * rain : 0, snowFall > 0.01 && warm ? 0.7 : 0);
  if (w.wet != null) SURF.wet = clamp(w.wet, 0, 1);
  else SURF.wet = towards(SURF.wet, wetTarget, (0.4 + rain) / 45, 1 / 360, dt);
  const pudTarget = smoothstep(0.45, 1, SURF.wet) * (rain > 0.01 || w.wet != null ? 1 : 0.0);
  SURF.puddle = towards(SURF.puddle, Math.max(pudTarget, w.wet != null ? smoothstep(0.5, 1, SURF.wet) : 0), (0.3 + rain) / 100, 1 / 1200, dt);
  SURF.rain = towards(SURF.rain, rain, 0.5, 0.5, dt);
  // snow cover: builds while it snows, melts slowly above freezing
  if (w.cover != null) SURF.snow = clamp(w.cover, 0, 1);
  else SURF.snow = towards(SURF.snow, snowFall > 0.01 && !warm ? 1 : snowFall > 0.01 ? 0.35 : 0, (0.2 + snowFall) / 240, warm ? 1 / 900 : 1 / 7200, dt);
  SURF.snowFall = snowFall;
  if (f) {
    if (f.wet != null) SURF.wet = f.wet;
    if (f.puddle != null) SURF.puddle = f.puddle;
    if (f.snow != null) SURF.snow = f.snow;
  }
  // sky colours for reflections: sun elevation + cloud cover
  const env = globalThis.__radar?.ctx?.env;
  const el = fin(env?.sunElev, 35);
  const oc = clamp(f?.cloud ?? (w.cloud != null ? w.cloud : 0) * 0.85 + (rain > 0.01 || snowFall > 0.01 ? 0.5 : 0), 0, 1);
  SURF.overcast = oc;
  const day = smoothstep(-7, 9, el);
  const low = (1 - smoothstep(1, 16, el)) * smoothstep(-6, 0, el);
  let zen = mix3([0.008, 0.012, 0.028], [0.17, 0.33, 0.66], day);
  let hor = mix3([0.025, 0.03, 0.05], [0.62, 0.71, 0.82], day);
  hor = mix3(hor, [0.96, 0.6, 0.36], low * 0.75);
  zen = mix3(zen, [0.32, 0.3, 0.42], low * 0.35);
  const grey = mix3([0.05, 0.045, 0.042], [0.5, 0.53, 0.57], day);
  zen = mix3(zen, mix3(grey, [0.44, 0.47, 0.51], day), oc);
  hor = mix3(hor, mix3([0.07, 0.06, 0.05], [0.6, 0.62, 0.65], day), oc);
  // follow the weather / atmosphere mood of the rendered sky (gloom darkens and desaturates it)
  const sa = globalThis.__radar?.viewer?.scene?.skyAtmosphere;
  const moodK = clamp(1 + 1.5 * fin(sa?.brightnessShift, 0), 0.3, 1.3), desat = clamp(-fin(sa?.saturationShift, 0), 0, 1);
  const mood = c => { const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]; return c.map(v => (v + (l - v) * desat) * moodK); };
  zen = mood(zen); hor = mood(hor);
  SURF.moodK = moodK;
  set3(SURF.skyZen, ...zen);
  set3(SURF.skyHor, ...hor);
  const sun = (1 - oc * 0.92) * smoothstep(-2, 4, el);
  const sc = mix3([1, 0.62, 0.32], [1, 0.95, 0.86], smoothstep(2, 22, el));
  set3(SURF.sunCol, sc[0] * sun * moodK, sc[1] * sun * moodK, sc[2] * sun * moodK);
}

/** debug / demo handle: __airportWx.force({ wet, puddle, rain, snow, snowFall, cloud }) | force(null) */
if (typeof window !== "undefined") {
  window.__airportWx = {
    force(o) { SURF.force = o ? { ...o } : null; return SURF.force; },
    stats: () => ({ source: SURF.source, wet: +SURF.wet.toFixed(3), puddle: +SURF.puddle.toFixed(3), rain: +SURF.rain.toFixed(2), snow: +SURF.snow.toFixed(3), overcast: +SURF.overcast.toFixed(2), force: SURF.force }),
    SURF,
  };
}

