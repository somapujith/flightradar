// Atmospheric conditions for the aircraft effects.
//
// Local weather comes from window.__weatherState (sky & weather add-on) when present, else from the
// current weather system (window.__weather), else a mild default. Everything is sanitised here.
// Upper air (contrails) is modelled: ISA temperature with a latitude / local anomaly, the
// Schmidt-Appleman formation threshold (~-40 C), and a smooth, slowly evolving field of relative
// humidity over ice (latitude climatology + ice-supersaturated patches + the local cloud cover) that
// decides between short dissipating trails (dry) and long spreading ones (humid).
import * as Cesium from "cesium";

const D2R = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const flag = v => (typeof v === "boolean" ? (v ? 1 : 0) : num(v, 0));

// ---- deterministic value noise (3D) for the humidity field
function hash3(x, y, z) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise3(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const c = (a, b, d) => hash3(xi + a, yi + b, zi + d);
  const x00 = lerp(c(0, 0, 0), c(1, 0, 0), u), x10 = lerp(c(0, 1, 0), c(1, 1, 0), u);
  const x01 = lerp(c(0, 0, 1), c(1, 0, 1), u), x11 = lerp(c(0, 1, 1), c(1, 1, 1), u);
  return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w);
}

/** ISA temperature (C) at a pressure altitude in feet */
export const isaC = ft => (ft < 36089 ? 15 - 1.98 * ft / 1000 : -56.5);

/** climatological relative humidity over ice at cruise levels by latitude */
function rhiClimate(lat) {
  const a = Math.abs(lat);
  if (a < 10) return 0.92;
  if (a < 22) return lerp(0.92, 0.58, smooth(10, 22, a));
  if (a < 32) return 0.58;
  if (a < 45) return lerp(0.58, 0.97, smooth(32, 45, a));
  if (a < 65) return 0.97;
  return lerp(0.97, 0.85, smooth(65, 80, a));
}

export class Atmo {
  constructor(R) {
    this.R = R;
    // normalised local weather
    this.w = { rain: 0, snow: 0, wet: 0, fog: 0, tempC: 12, windKt: 6, windDir: 240, gustKt: 0, cloudBaseM: 1500, cloudCover: 0.3, thunder: 0, spread: 7, hum: 0.2, known: false };
    this.wetInt = 0; // own wetness integrator (when the weather add-on gives none)
    this.lastT = 0;
    this.wxLat = NaN; this.wxLon = NaN;
    this.moonK = 0; // moon illumination (0 new .. 1 full)
    this._moonT = 0;
    this._jd = new Cesium.JulianDate();
    this.override = null; // debug: forced weather (window.__aircraftfx.weather({...}))
  }

  /** refresh the local weather (cheap, call ~2x per second) */
  update(nowMs) {
    const dt = this.lastT ? clamp((nowMs - this.lastT) / 1000, 0, 5) : 0;
    this.lastT = nowMs;
    const S = this.override || globalThis.__weatherState;
    const W = this.w;
    let src = null;
    if (S && typeof S === "object") {
      src = {
        rain: num(S.rain, 0), snow: num(S.snow, 0), wet: S.wetness, fog: flag(S.fog), tempC: num(S.tempC, NaN),
        windKt: num(S.windKt, NaN), windDir: num(S.windDir, NaN), gustKt: num(S.gustKt, 0),
        cloudBaseM: num(S.cloudBaseM, NaN), cloudCover: num(S.cloudCover, NaN), thunder: flag(S.thunder),
        dew: num(S.dewPointC ?? S.dewpointC ?? S.dewC, NaN), hum: num(S.humidity ?? S.rh, NaN), lat: num(S.lat, NaN), lon: num(S.lon, NaN),
      };
    } else {
      const wx = globalThis.__weather?.sys?.wx;
      if (wx) {
        const rate = num(wx.precipRate, 0);
        src = {
          rain: wx.precipType === "rain" ? rate : 0, snow: wx.precipType === "snow" ? rate : 0, wet: undefined,
          fog: wx.fog || num(wx.visibilityM, 20000) < 1000 ? 1 : 0, tempC: num(wx.tempC, NaN),
          windKt: num(wx.windKt, NaN), windDir: num(wx.windDir, NaN), gustKt: num(wx.gustKt, 0),
          cloudBaseM: num(wx.layers?.[0]?.baseM, NaN), cloudCover: num(wx.cloudCover, NaN), thunder: wx.thunder ? 1 : 0,
          dew: num(wx.dewPointC, NaN), hum: num(wx.humidity, NaN), lat: num(wx.lat, NaN), lon: num(wx.lon, NaN),
        };
      }
    }
    if (src) {
      W.known = true;
      // rain / snow: 0..1 intensity, or mm/h when > 1
      W.rain = clamp(src.rain > 1 ? src.rain / 8 : src.rain, 0, 1);
      W.snow = clamp(src.snow > 1 ? src.snow / 4 : src.snow, 0, 1);
      W.fog = clamp(src.fog, 0, 1);
      W.tempC = num(src.tempC, W.tempC);
      W.windKt = clamp(num(src.windKt, W.windKt), 0, 150);
      W.windDir = ((num(src.windDir, W.windDir) % 360) + 360) % 360;
      W.gustKt = clamp(src.gustKt, 0, 200);
      W.cloudBaseM = clamp(num(src.cloudBaseM, 3000), 0, 15000);
      W.cloudCover = clamp(src.cloudCover > 1 ? src.cloudCover / 100 : num(src.cloudCover, 0.3), 0, 1);
      W.thunder = clamp(src.thunder, 0, 1);
      this.wxLat = src.lat; this.wxLon = src.lon;
      // wetness: given, else integrated from the rain (dries over ~25 min)
      const precip = Math.max(W.rain, W.snow * 0.6);
      this.wetInt = clamp(this.wetInt + dt * (precip > 0.02 ? precip * 0.05 : -1 / 1500), 0, 1);
      if (precip > 0.05) this.wetInt = Math.max(this.wetInt, 0.35 + 0.5 * precip);
      W.wet = clamp(src.wet === undefined || src.wet === null ? this.wetInt : num(src.wet > 1 ? src.wet / 100 : src.wet, this.wetInt), 0, 1);
      // dew-point spread near the ground
      let spread;
      if (Number.isFinite(src.dew) && Number.isFinite(W.tempC)) spread = W.tempC - src.dew;
      else if (Number.isFinite(src.hum)) { const rh = src.hum > 1 ? src.hum : src.hum * 100; spread = (100 - clamp(rh, 1, 100)) / 5; }
      else if (W.fog > 0.3) spread = 0.3;
      else if (W.rain > 0.05 || W.snow > 0.05) spread = 1.2 - 0.8 * W.rain;
      else if (W.cloudCover > 0.3 && W.cloudBaseM < 3000) spread = W.cloudBaseM / 125 + 0.5;
      else spread = 7 + 6 * (1 - W.cloudCover);
      W.spread = clamp(spread, 0, 30);
      // condensation readiness of the air near the ground: 0 dry .. 1 saturated / rain / fog
      W.hum = clamp(Math.max(smooth(4.5, 0.6, W.spread), W.fog, W.rain * 0.9, W.snow * 0.7), 0, 1);
    } else {
      W.known = false;
      this.wetInt = Math.max(0, this.wetInt - dt / 1500);
      W.rain = 0; W.snow = 0; W.fog = 0; W.wet = this.wetInt; W.spread = 7; W.hum = 0.05; W.thunder = 0;
    }
    this.updateMoon(nowMs);
    return W;
  }

  /** moon illumination from the Earth-Sun-Moon geometry (once a minute) */
  updateMoon(nowMs) {
    if (nowMs - this._moonT < 60000 && this._moonT) return;
    this._moonT = nowMs;
    try {
      const jd = this.R.viewer.clock.currentTime || Cesium.JulianDate.fromDate(new Date(nowMs), this._jd);
      const P = Cesium.Simon1994PlanetaryPositions;
      const m = P.computeMoonPositionInEarthInertialFrame(jd), s = P.computeSunPositionInEarthInertialFrame(jd);
      const c = Cesium.Cartesian3.dot(Cesium.Cartesian3.normalize(m, m), Cesium.Cartesian3.normalize(s, s));
      this.moonK = clamp((1 - c) / 2, 0, 1);
    } catch { this.moonK = 0.5; }
  }

  /** proximity weight of the local weather report for a location */
  localWeight(lat, lon, camLat, camLon) {
    const la = Number.isFinite(this.wxLat) ? this.wxLat : camLat, lo = Number.isFinite(this.wxLon) ? this.wxLon : camLon;
    const dy = (lat - la) * 111.2, dx = (lon - lo) * 111.2 * Math.cos(lat * D2R);
    const dKm = Math.sqrt(dx * dx + dy * dy);
    return this.w.known ? 1 - smooth(150, 450, dKm) : 0;
  }

  /** relative humidity over ice at cruise (0.3..1.5) */
  rhi(lat, lon, ft, tHours, wLocal) {
    const cl = Math.cos(lat * D2R);
    const n1 = vnoise3(lon * cl / 4.2, lat / 3.6, tHours / 7);
    const n2 = vnoise3(lon * cl / 1.4 + 17.3, lat / 1.2 - 5.1, tHours / 3 + 3.3);
    const layer = vnoise3(ft / 1900 + n1 * 2.2, lon * cl / 9 + 2.1, lat / 9 - 0.7);
    let r = rhiClimate(lat) + 0.42 * (n1 - 0.5) + 0.22 * (n2 - 0.5) + 0.34 * (layer - 0.5);
    if (wLocal > 0) {
      const W = this.w;
      r += wLocal * (0.16 * smooth(0.55, 1, W.cloudCover) + 0.08 * Math.max(W.rain, W.snow) + 0.12 * W.thunder - 0.08 * smooth(0.15, 0, W.cloudCover));
    }
    return clamp(r, 0.3, 1.5);
  }

  /** temperature (C) at a flight level, with a latitude climate and the local anomaly */
  tempAt(lat, ft, wLocal) {
    const a = Math.abs(lat);
    let dev = lerp(-6, 6, smooth(68, 12, a));
    if (wLocal > 0 && this.w.known) {
      const surfClimate = lerp(-6, 27, smooth(70, 10, a));
      dev += wLocal * clamp((this.w.tempC - surfClimate) * 0.3, -4, 4);
    }
    return isaC(ft) + dev;
  }

  /**
   * Contrail at a point: out = { s (formation 0..1), life (s), spread (m/s), opacity, rhi }.
   * Dry air: short, quickly dissipating trails; ice-supersaturated air: long spreading trails.
   */
  contrail(lat, lon, ft, tHours, wLocal, out) {
    const T = this.tempAt(lat, ft, wLocal);
    const rhi = this.rhi(lat, lon, ft, tHours, wLocal);
    const Tcrit = -40.5 + 3.0 * clamp(rhi - 0.45, 0, 1);
    const s = smooth(Tcrit + 1.2, Tcrit - 3.2, T);
    out.s = s;
    out.rhi = rhi;
    const persist = smooth(0.98, 1.22, rhi);
    out.life = 3 + 24 * smooth(0.42, 0.98, rhi) + 760 * Math.pow(persist, 1.4);
    out.spread = 0.12 + 3.1 * smooth(1.0, 1.32, rhi);
    out.opacity = 0.62 + 0.2 * persist;
    out.T = T;
    return out;
  }

  /** upper-level wind (east, north m/s): subtropical / polar jet climatology + the local wind */
  upperWind(lat, wLocal, out) {
    const a = Math.abs(lat);
    let u = 24 * Math.exp(-(((a - 40) / 13) ** 2)) + 6 * Math.exp(-(((a - 60) / 10) ** 2)) - 4 * Math.exp(-((a / 12) ** 2));
    let v = 0;
    if (wLocal > 0 && this.w.known) {
      const to = (this.w.windDir + 180) * D2R, ms = this.w.windKt * 0.514444 * 2.6;
      u = lerp(u, u * 0.6 + Math.sin(to) * ms, wLocal);
      v = lerp(v, Math.cos(to) * ms, wLocal);
    }
    out.e = clamp(u, -80, 80); out.n = clamp(v, -80, 80);
    return out;
  }

  /** surface wind (east, north m/s), gust-modulated */
  surfaceWind(t, out) {
    const W = this.w;
    const to = (W.windDir + 180) * D2R;
    const g = W.gustKt > W.windKt ? (W.gustKt - W.windKt) * (0.5 + 0.5 * Math.sin(t * 0.9) * Math.sin(t * 0.37 + 1)) : 0;
    const ms = (W.windKt + Math.max(0, g)) * 0.514444;
    out.e = Math.sin(to) * ms; out.n = Math.cos(to) * ms;
    return out;
  }
}
