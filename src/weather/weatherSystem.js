// Live weather orchestration: picks the weather for the area being viewed, drives 3D clouds,
// precipitation, sky/fog/light mood, lightning and the global satellite/radar layers.
import * as Cesium from "cesium";
import { fetchOpenMeteo, fetchOwm, fetchMetar, mergeMetar, describe, coverLabel } from "./data.js";
import { CloudSystem } from "./clouds.js";
import { PrecipSystem } from "./precip.js";
import { GlobalLayers } from "./globalLayers.js";
import { VolumetricClouds } from "./volumetric.js";
import { Lightning } from "./lightning.js";
import { SnowCover } from "./snowCover.js";

const D2R = Math.PI / 180, KT = 0.514444;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d) => (Number.isFinite(v) ? v : d);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function distM(la1, lo1, la2, lo2) {
  const dLa = (la2 - la1) * D2R, dLo = (lo2 - lo1) * D2R;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * D2R) * Math.cos(la2 * D2R) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

const REFETCH_DIST = 25000, REFETCH_AGE = 10 * 60e3, MIN_GAP = 12000;
const PREF_KEY = "wx.prefs";
// self-healing after a render error: rebuild the 3D effect, keep it hidden for a back-off
// (HEAL_BACKOFF * 2^n), give up only after HEAL_MAX failures within HEAL_WINDOW
const HEAL_BACKOFF = 1500, HEAL_BACKOFF_MAX = 20000, HEAL_WINDOW = 60e3, HEAL_MAX = 4;
// a sub-feature whose frame update throws is retried the same way (GUARD_MAX throws per window)
const GUARD_MAX = 3;

export const PRESETS = {
  clear: { label: "Clear", cloud: 0, vis: 30000, wind: 6 },
  cumulus: { label: "Fair cumulus", cloud: 40, base: 1200, vis: 25000, wind: 10 },
  overcast: { label: "Overcast", cloud: 100, base: 700, vis: 9000, wind: 12 },
  rain: { label: "Rain", cloud: 100, base: 500, rain: 5, vis: 5000, wind: 16 },
  storm: { label: "Thunderstorm", cloud: 75, base: 900, rain: 14, thunder: true, vis: 3500, wind: 24 },
  snow: { label: "Snow", cloud: 100, base: 600, snow: 2.5, vis: 2500, wind: 9, temp: -3 },
  fog: { label: "Fog", cloud: 100, base: 90, vis: 400, wind: 3, fog: true },
  // not in the widget (debug / screenshots via __weather.force("name"))
  stratocumulus: { label: "Stratocumulus", cloud: 75, base: 900, vis: 20000, wind: 12 },
  showers: { label: "Showers", cloud: 55, base: 900, rain: 4, showers: true, vis: 12000, wind: 16 },
  virga: { label: "Virga", cloud: 55, base: 3000, vis: 40000, wind: 12, temp: 30, dew: 3 },
  cirrus: { label: "Cirrus", cloud: 0, high: 70, vis: 40000, wind: 10 },
  mist: { label: "Mist", cloud: 30, base: 1500, vis: 2500, wind: 2, mist: true },
};

export class WeatherSystem {
  constructor(radar) {
    this.radar = radar;
    this.viewer = radar.viewer;
    this.scene = this.viewer.scene;
    this.ctx = radar.ctx;
    this.prefs = Object.assign({ clouds: true, precip: true, mood: true, sat: true, radar: true, fx: true, collapsed: true, hidden: false }, readPrefs());
    this.cache = new Map();
    this.wx = null;
    this.live = null;
    this.forced = null;
    this.lastFetch = null; // {lat, lon, t}
    this.fetching = false;
    this.owmRetryAt = 0;
    this.listeners = new Set();
    this.clouds = new CloudSystem(this.viewer);
    this.precip = new PrecipSystem(this.viewer);
    this.global = new GlobalLayers(this.viewer);
    // volumetric clouds / fog / rain shafts (post stage "aero-10-clouds"); the billboard puffs above
    // are the fallback for the low tier and for GPUs without WebGL2 float targets
    this.vol = new VolumetricClouds(this.viewer);
    this.lightning = new Lightning(this.viewer, this.vol);
    this.snow = new SnowCover(this.viewer);
    // public: light the clouds from inside (lightning, aircraft strobes / beacons in cloud)
    window.__clouds = {
      flash: (cartesian, rgb, intensity, radiusM) => { try { return this.vol.flash(cartesian, rgb, intensity, radiusM); } catch { return false; } },
      get active() { return !!window.__weather?.sys?.vol?.active; },
    };
    // public: conditions at the camera for other effects (wet runways, spray, contrails, snow)
    this.ws = window.__weatherState = { rain: 0, snow: 0, wetness: 0, fog: 0, tempC: 15, windKt: 0, windDir: 0, gustKt: 0, cloudBaseM: null, cloudCover: 0, thunder: false, snowCover: 0, visibilityM: 20000, precipType: null, inCloud: 0, updated: 0 };
    this._wet = null;
    this._errCount = 0;
    this.flash = 0; this.nextFlash = 0; this.flashSeq = [];
    this.lastT = performance.now();
    this.frameMs = 0;
    this.orig = this.captureOriginal();
    this.lightBase = null; this.lightSet = null;
    this.overlay = this.makeOverlay();
    this.applyPrefs();
    this.onPre = () => {
      try { this.update(); }
      catch (e) {
        if (!this._errLogged) { this._errLogged = true; console.error("[weather] frame update failed", e); }
        if (++this._errCount > 30) { this.scene.preUpdate.removeEventListener(this.onPre); this.restoreMood(); console.error("[weather] disabled after repeated errors"); }
      }
    };
    this.scene.preUpdate.addEventListener(this.onPre);
    // Render errors stop Cesium's loop. Find out whether our primitives are the cause (a command of
    // ours with a non-finite bounding volume, or a corrupted particle batch); rebuild the faulty
    // effect, keep the 3D weather hidden for a short back-off and bring it back. If the error repeats
    // while our primitives are hidden it isn't ours: stay out of the way. Only HEAL_MAX failures
    // within a minute switch the 3D weather off for the session.
    this.heal = { fails: [], until: 0, gaveUp: false, rebuilt: 0, last: null };
    this.onRenderError = (scene, err) => this.handleRenderError(scene, err);
    this.scene.renderError.addEventListener(this.onRenderError);
  }

  // ---------------------------------------------------------------- prefs / events
  on(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(this); }
  setPref(k, v) {
    this.prefs[k] = v;
    try { localStorage.setItem(PREF_KEY, JSON.stringify(this.prefs)); } catch { /* private mode */ }
    this.applyPrefs();
    this.emit();
  }
  applyPrefs() {
    const p = this.prefs, fx = p.fx;
    this.clouds.setEnabled(fx && p.clouds);
    this.precip.setEnabled(fx && p.precip);
    this.global.enabled = fx;
    this.global.showClouds = p.sat;
    this.global.showRadar = p.radar;
    if (!(fx && p.mood)) this.restoreMood();
  }

  captureOriginal() {
    const s = this.scene;
    return {
      fog: s.fog.density, fogMinB: s.fog.minimumBrightness,
      sky: s.skyAtmosphere ? { h: s.skyAtmosphere.hueShift, s: s.skyAtmosphere.saturationShift, b: s.skyAtmosphere.brightnessShift } : null,
      atm: s.atmosphere ? { h: s.atmosphere.hueShift, s: s.atmosphere.saturationShift, b: s.atmosphere.brightnessShift } : null,
    };
  }
  restoreMood() {
    const s = this.scene, o = this.orig;
    s.fog.density = o.fog;
    if (o.sky) Object.assign(s.skyAtmosphere, { hueShift: o.sky.h, saturationShift: o.sky.s, brightnessShift: o.sky.b });
    if (o.atm) Object.assign(s.atmosphere, { hueShift: o.atm.h, saturationShift: o.atm.s, brightnessShift: o.atm.b });
    this.overlay.style.opacity = 0;
  }

  makeOverlay() {
    const el = document.createElement("div");
    el.className = "wx-veil";
    el.innerHTML = '<div class="wx-veil-cloud"></div><div class="wx-veil-flash"></div>';
    document.body.appendChild(el);
    return el;
  }

  // ---------------------------------------------------------------- debug / demo override
  /** force({cloud:%, base:m, rain:mm/h, snow:mm/h, thunder, vis:m, wind:kt, windDir, temp, fog}) or force(null) */
  force(o) {
    if (typeof o === "string") o = PRESETS[o] ? { ...PRESETS[o], preset: o } : null;
    this.forced = o ? { ...o } : null;
    this.recompute();
    return this.forced;
  }

  synth(o) {
    const base = o.base ?? 900;
    const cov = clamp((o.cloud ?? 0) / 100, 0, 1);
    const layers = [];
    if (cov > 0.02) layers.push({ cover: cov, baseM: base, kind: base < 2000 ? "low" : base < 6000 ? "mid" : "high", label: `${coverLabel(cov)} ${Math.round(base / 0.3048 / 100) * 100} ft` });
    if (cov >= 0.6 && (o.rain || o.snow || o.thunder)) layers.push({ cover: cov * 0.7, baseM: Math.max(base + 2200, 3000), kind: "mid", label: `${coverLabel(cov * 0.7)} ${Math.round(Math.max(base + 2200, 3000) / 0.3048 / 100) * 100} ft` });
    if (o.high) layers.push({ cover: o.high / 100, baseM: 8200, kind: "high", label: `${coverLabel(o.high / 100)} 27000 ft` });
    const live = this.live;
    const rate = o.rain || o.snow || 0;
    const tempC = o.temp ?? (o.snow ? -2 : live?.tempC ?? 15);
    return {
      source: "Demo override", time: Date.now(), lat: live?.lat, lon: live?.lon,
      tempC, dewC: o.dew ?? (rate || o.fog || o.mist ? tempC - 0.8 : tempC - 6), snowDepthM: o.snowDepth ?? (o.snow ? 0.08 : 0),
      windDir: o.windDir ?? live?.windDir ?? 240, windKt: o.wind ?? live?.windKt ?? 8, gustKt: o.thunder ? (o.wind ?? 10) * 1.6 : 0,
      visibilityM: o.vis ?? (rate ? 6000 : 20000), cloudCover: cov * 100, layers,
      precipRate: rate, precipType: o.snow ? "snow" : o.rain ? "rain" : null, thunder: !!o.thunder, fog: !!o.fog, mist: !!o.mist,
      code: o.thunder ? 95 : o.showers ? 81 : o.snow ? 73 : o.rain ? 63 : o.fog ? 45 : cov > 0.9 ? 3 : cov > 0.3 ? 2 : 0, isDay: true, forced: true, place: live?.place,
    };
  }

  recompute() {
    const wx = this.forced ? this.synth(this.forced) : this.live;
    this.wx = wx;
    if (!wx) { this.emit(); return; }
    Object.assign(wx, describe(wx));
    // consolidate layers that are too close to render separately (e.g. BKN002 BKN003)
    const layers = [];
    const valid = (wx.layers || []).filter(l => Number.isFinite(l.cover) && Number.isFinite(l.baseM));
    if (!Array.isArray(wx.layers) || valid.length !== wx.layers.length) wx.layers = valid;
    for (const l of valid.map(l => ({ ...l, cover: clamp(l.cover, 0, 1), baseM: clamp(l.baseM, 30, 15000) })).sort((a, b) => a.baseM - b.baseM)) {
      const prev = layers.at(-1);
      if (prev && prev.kind === l.kind && l.baseM - prev.baseM < 300) prev.cover = Math.min(1, Math.max(prev.cover, l.cover) + 0.1 * Math.min(prev.cover, l.cover));
      else layers.push({ ...l });
    }
    const convective = wx.thunder || /shower/i.test(wx.text || "") || [80, 81, 82, 85, 86].includes(wx.code);
    this.clouds.setWeather(layers, { convective, storm: wx.thunder, precip: !!wx.precipType });
    try { this.vol.setWeather(layers, { convective, storm: wx.thunder }, wx); this.vol.visM = wx.visibilityM; }
    catch (e) { console.warn("[weather] volumetric layers", e); }
    this.snow.setWeather(wx);
    // precipitation needs a cloud to fall from: invent a low deck if the model reports rain with no layer
    this.precip.setWeather(wx.precipType, wx.precipRate);
    const rainLayers = layers.filter(l => l.kind !== "high");
    this.ceiling = rainLayers.length ? rainLayers[0].baseM : 2500;
    this.emit();
  }

  // ---------------------------------------------------------------- data
  focusInfo() {
    const fp = this.ctx.apMgr?.focusPoint;
    if (!fp) return null;
    const st = this.radar.state;
    let ap = st.focusAirport;
    if (ap && distM(ap.lat, ap.lon, fp.lat, fp.lon) > 40000) ap = null;
    if (!ap && fp.camH < 400000 && this.ctx.airports?.nearest) {
      const n = this.ctx.airports.nearest(fp.lat, fp.lon, 35000, 2) || this.ctx.airports.nearest(fp.lat, fp.lon, 20000, 1);
      if (n?.ap) ap = n.ap;
    }
    return { fp, ap };
  }

  maybeFetch(now) {
    if (this.fetching) return;
    const info = this.focusInfo();
    if (!info) return;
    const { fp, ap } = info;
    const lat = ap ? ap.lat : fp.lat, lon = ap ? ap.lon : fp.lon;
    const L = this.lastFetch;
    const far = !L || distM(L.lat, L.lon, lat, lon) > (fp.camH > 2e6 ? 250000 : REFETCH_DIST);
    const old = L && now - L.t > REFETCH_AGE;
    const apChanged = L && (ap?.icao || null) !== L.icao;
    if (!(far || old || apChanged)) return;
    if (L && now - L.t < MIN_GAP && !old) return;
    this.lastFetch = { lat, lon, t: now, icao: ap?.icao || null };
    this.fetching = true;
    this.load(lat, lon, ap).catch(e => console.debug("[weather] load failed", e.message)).finally(() => { this.fetching = false; });
  }

  async load(lat, lon, ap) {
    const t0 = performance.now();
    const key = `${lat.toFixed(2)},${lon.toFixed(2)},${ap?.icao || ""}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.t < REFETCH_AGE) { this.setLive(hit.wx); return; }
    let wx = null, err = [];
    const metarP = ap && /^[A-Z0-9]{4}$/.test(ap.icao) ? fetchMetar(ap.icao).catch(() => null) : Promise.resolve(null);
    try { wx = await fetchOpenMeteo(lat, lon); }
    catch (e) { err.push(`Open-Meteo: ${e.message}`); }
    if (!wx && Date.now() >= this.owmRetryAt) {
      try { wx = await fetchOwm(lat, lon); }
      catch (e) { err.push(`OWM: ${e.message}`); this.owmRetryAt = Date.now() + 15 * 60e3; }
    }
    const metar = await metarP;
    if (!wx && metar) wx = metarOnly(metar, lat, lon);
    if (!wx) { this.error = err.join(" · ") || "weather unavailable"; this.emit(); return; }
    if (metar) wx = mergeMetar(wx, metar, ap);
    wx.place = ap ? { icao: ap.icao, iata: ap.iata, name: ap.name, city: ap.city } : null;
    wx.lat = lat; wx.lon = lon;
    wx.fetched = Date.now();
    this.error = null;
    this.cache.set(key, { t: Date.now(), wx });
    if (this.cache.size > 60) this.cache.delete(this.cache.keys().next().value);
    this.loadMs = Math.round(performance.now() - t0);
    this.setLive(wx);
  }

  setLive(wx) { this.live = wx; this.recompute(); }

  // ---------------------------------------------------------------- frame
  update() {
    const t0 = performance.now();
    const dt = clamp(fin((t0 - this.lastT) / 1000, 0), 0, 0.5);
    this.lastT = t0;
    const now = Date.now();
    this.maybeFetch(now);
    const cam = this.scene.camera;
    const carto = cam.positionCartographic;
    const camH = carto.height, camLat = carto.latitude / D2R, camLon = carto.longitude / D2R;
    const env = this.ctx.env || {};
    const night = env.night ?? 0;
    const wx = this.wx;
    const fx = this.prefs.fx;

    // how much the local weather applies to the current view (none from orbit)
    const local = 1 - smooth(25000, 140000, camH);
    // gloom: overcast + precipitation, felt fully only below the main deck
    let gloom = 0, below = 1, lowCover = 0;
    if (wx) {
      const decks = wx.layers.filter(l => l.kind !== "high");
      lowCover = decks.length ? Math.max(...decks.map(l => l.cover)) : 0;
      const top = decks.filter(l => l.cover >= 0.6).reduce((m, l) => Math.max(m, l.baseM + 700), 0);
      below = top ? 1 - smooth(top - 300, top + 400, camH) : 1;
      gloom = clamp(smooth(0.45, 1, lowCover) * 0.65 + smooth(0, 8, fin(wx.precipRate, 0)) * 0.35 + (wx.thunder ? 0.2 : 0) + (wx.fog ? 0.3 : 0), 0, 1);
    }
    const G = gloom * below * local;

    // volumetric mode: the raymarched stage replaces the billboard puffs / deck sheets
    const volMode = this.vol.usable && !this.disabled3d;
    this.volMode = volMode;

    // lightning
    this.updateLightning(dt, now, wx && wx.thunder && fx && camH < 60000);
    // with volumetric clouds most of the flash is drawn inside the cloud: the global light pulse
    // (whole scene) stays gentler
    const flash = this.flash * (volMode && this.vol.active ? 0.55 : 1);
    this._wasFlash = this._flashPrev > 0.01; this._flashPrev = flash;

    // light: env.js sets scene.light.intensity absolutely each frame before us; scale it (idempotently)
    const light = this.scene.light;
    if (light && "intensity" in light) {
      if (light !== this.lightRef || light.intensity !== this.lightSet) this.lightBase = light.intensity;
      this.lightRef = light;
      const k = fx && this.prefs.mood ? (1 - 0.55 * G - 0.12 * lowCover * local * (1 - G)) * (1 + 2.5 * flash) : 1;
      light.intensity = this.lightBase * k;
      this.lightSet = light.intensity;
    }

    // sky / atmosphere / fog
    if (fx && this.prefs.mood && wx) {
      const s = this.scene, o = this.orig;
      const vis = clamp(fin(wx.visibilityM, 20000), 50, 100000);
      // fog follows the reported visibility only (not cloud cover). Above 1500 m visibility it is
      // capped so an airport 1-15 km away stays clearly visible; only genuinely low-visibility
      // reports (< 1500 m) are allowed to really close in.
      const fogK = vis >= 1500
        ? clamp(Math.pow(10000 / vis, 0.7), 1, 1.9)
        : clamp(Math.pow(10000 / Math.max(100, vis), 0.9), 1.9, 9);
      s.fog.density = lerp(o.fog, o.fog * fogK, local);
      if (s.skyAtmosphere) {
        s.skyAtmosphere.saturationShift = o.sky.s - 0.6 * G;
        s.skyAtmosphere.brightnessShift = o.sky.b - 0.32 * G + 0.35 * flash;
        s.skyAtmosphere.hueShift = o.sky.h;
      }
      if (s.atmosphere && o.atm) {
        s.atmosphere.saturationShift = o.atm.s - 0.5 * G;
        s.atmosphere.brightnessShift = o.atm.b - 0.25 * G + 0.2 * flash;
      }
    }

    // cloud look: white puffs by day, golden at low sun, grey under storms, dim blue at night
    const sunElev = env.sunElev ?? 30;
    const golden = smooth(14, 1, sunElev) * (1 - night);
    const look = this.look || (this.look = { puff: new Cesium.Color(), deckBelow: new Cesium.Color(), deckAbove: new Cesium.Color(), bright: 1 });
    const storm = gloom;
    const day = [lerp(1, 0.62, storm), lerp(1, 0.64, storm), lerp(1, 0.69, storm)];
    const gold = [1, 0.8, 0.62];
    const nite = [0.16, 0.18, 0.24];
    const mixc = (d, gk, nk, out, a) => {
      out.red = lerp(lerp(d[0], d[0] * gold[0], gk), nite[0], nk) + flash * 0.6;
      out.green = lerp(lerp(d[1], d[1] * gold[1], gk), nite[1], nk) + flash * 0.6;
      out.blue = lerp(lerp(d[2], d[2] * gold[2], gk), nite[2], nk) + flash * 0.65;
      out.alpha = a;
      return out;
    };
    mixc(day, golden, night, look.puff, 1);
    mixc(day.map(v => v * lerp(0.74, 0.55, storm)), golden * 0.5, night * 0.97, look.deckBelow, 1);
    mixc([0.98, 0.98, 1], golden, night * 0.92, look.deckAbove, 1);
    look.bright = clamp(1 - 0.25 * storm - 0.55 * night + flash, 0.15, 1);

    // sanitised at the source: these feed particle velocities, emitter matrices and cloud drift
    const windDir = fin(wx?.windDir, 240), windMs = clamp(fin(wx?.windKt, 6), 0, 150) * KT;
    // keep the focused airport visible from above: clearing in decks/puffs around it
    let hole = null;
    const fap = this.radar.state?.focusAirport;
    if (fap && camH < 40000) {
      const dAp = distM(camLat, camLon, fap.lat, fap.lon);
      if (dAp < 30000) { const r = clamp(2500 + 0.25 * Math.hypot(dAp, camH), 2500, 7000); hole = { lat: fap.lat, lon: fap.lon, r, key: `${fap.icao}|${Math.round(r / 250)}` }; }
    }
    this.tickHeal();
    if (!this.quarantined && !this.disabled3d) this.guard("clouds", () => this.clouds.update({ camLat, camLon, camH, dt, windDir, windMs, look, now, hole, flashing: flash > 0.01 || this._wasFlash, suppress: volMode }));
    if (!this.quarantined && !this.disabled3d) this.guard("precip", () => this.precip.update({ dt, camH, windDir, windMs, ceilingM: this.ceiling, night: night > 0.5 }));
    this.guard("vol", () => {
      this.vol.enabled = !!(fx && this.clouds.enabled);
      this.vol.hole = hole;
      if (now - (this._groundAt || 0) > 2000) { this._groundAt = now; this.vol.groundH = this.lightning.groundH = this.groundHeight(camLat, camLon); }
      this.vol.tick({ dt, camH, camLon, windDir, windMs, env, gloom: G, flash: this.flash });
    });
    this.guard("snow", () => this.snow.update({ dt, camH, night }));
    this.guard("global", () => this.global.update(camH, dt, volMode && this.vol.want ? 30000 : 9000));
    if (now - (this._wsAt || 0) > 250) { this._wsAt = now; this.guard("state", () => this.updateState(dt, camLat, camLon, camH)); }

    // inside-cloud whiteout + lightning veil
    if (fx) {
      const inside = volMode ? 0 : this.clouds.inside * (this.clouds.enabled ? 1 : 0);
      const veil = this.overlay;
      const c = veil.firstChild, f = veil.lastChild;
      const op = clamp(inside, 0, 0.92);
      if (Math.abs(op - (this._veilOp ?? -1)) > 0.01) {
        this._veilOp = op;
        c.style.opacity = op.toFixed(3);
        const n = Math.round(lerp(232, 40, night)), nb = Math.round(lerp(238, 52, night));
        c.style.setProperty("--wx-veil", `${n},${n + 2},${nb}`);
      }
      const fo = clamp(flash * (camH < (this.ceiling || 3000) + 800 ? 0.32 : 0.18), 0, 0.4);
      if (Math.abs(fo - (this._flashOp ?? -1)) > 0.01) { this._flashOp = fo; f.style.opacity = fo.toFixed(3); }
    }
    this.frameMs = this.frameMs * 0.95 + (performance.now() - t0) * 0.05;
  }

  // a failing sub-feature is reset and retried after a back-off (logged once); only repeated
  // failures within a minute switch it off, so one bad frame never breaks the render loop
  guard(name, fn) {
    const b = (this.broken ||= {})[name];
    const now = performance.now();
    if (b && (b.off || now < b.until)) return;
    try { fn(); }
    catch (e) {
      const st = this.broken[name] ||= { fails: [] };
      st.fails = st.fails.filter(t => now - t < HEAL_WINDOW);
      st.fails.push(now);
      st.off = st.fails.length >= GUARD_MAX;
      st.until = now + Math.min(HEAL_BACKOFF_MAX, HEAL_BACKOFF * 2 ** (st.fails.length - 1));
      if (st.off) console.error(`[weather] ${name} disabled after repeated errors`, e);
      else console.warn(`[weather] ${name} update failed — rebuilding, retry in ${Math.round((st.until - now) / 1000)} s`, e);
      try {
        if (name === "clouds") { this.clouds.rebuild(); this.lightning.rebuild(); }
        else if (name === "precip") this.precip.rebuild();
        else if (name === "global" && st.off) this.global.destroy();
        else if (name === "vol" && st.off) this.vol.fail(e, "frame update");
        else if (name === "snow" && st.off) this.snow.destroy();
      } catch { /* best effort */ }
    }
  }

  quarantine(on) {
    this.quarantined = on;
    if (on) this.clouds.inside = 0;
    try {
      this.clouds.coll.show = !on;
      for (const L of this.clouds.layers) this.clouds.hideDecks(L);
      for (const ps of Object.values(this.precip.systems)) ps.show = false;
      this.lightning.hideBolt();
      this.snow.setHidden(on);
    } catch { /* ignore */ }
    try { this.vol.setHidden(on); } catch { /* ignore */ }
  }
  restartRender() {
    setTimeout(() => {
      document.querySelectorAll(".cesium-widget-errorPanel").forEach(e => e.remove());
      this.viewer.useDefaultRenderLoop = true;
    }, 30);
  }

  /** which of our 3D effects hold a command with a non-finite bounding volume (or corrupt state) */
  faultyEffects(scene) {
    const out = new Set();
    const ok = v => !v || (Number.isFinite(v.center?.x + v.center?.y + v.center?.z) && (v.radius === undefined || Number.isFinite(v.radius)));
    try {
      for (const c of scene.frameState?.commandList || []) {
        if (ok(c.boundingVolume)) continue;
        if (this.precip.owns(c.owner)) out.add("precip");
        else if (this.clouds.owns(c.owner) || this.lightning.owns(c.owner) || this.snow.owns(c.owner)) out.add("clouds");
        else out.add("other");
      }
    } catch { /* diagnostics only */ }
    try { if (this.precip.isCorrupt()) out.add("precip"); } catch { /* ignore */ }
    return out;
  }

  handleRenderError(scene, err) {
    const h = this.heal, now = performance.now();
    const culprits = this.faultyEffects(scene);
    const ours = culprits.has("precip") || culprits.has("clouds");
    h.last = { t: Date.now(), msg: String(err?.message || err), culprits: [...culprits] };
    if (this.disabled3d) return;
    if (!ours && culprits.has("other")) {
      // a non-finite bound in somebody else's primitive: not ours to count or rebuild. Restart the
      // render loop at most once a minute and otherwise leave Cesium's error handling alone.
      console.warn("[weather] render error caused by a non-weather primitive", err?.message || err);
      if (!h.otherAt || now - h.otherAt > HEAL_WINDOW) { h.otherAt = now; this.restartRender(); }
      return;
    }
    if (this.quarantined && !ours) {
      // failed again with our 3D weather hidden: not caused by us -> show it again, keep out of the way
      this.quarantine(false); h.until = 0;
      console.warn("[weather] render error with 3D weather hidden — not caused by weather", err?.message || err);
      return;
    }
    h.fails = h.fails.filter(t => now - t < HEAL_WINDOW);
    h.fails.push(now);
    if (h.fails.length >= HEAL_MAX) {
      h.gaveUp = true; this.disabled3d = true; this.quarantine(true);
      console.error(`[weather] 3D weather effects caused ${h.fails.length} render errors within a minute — disabled`, err);
      this.restartRender();
      return;
    }
    // rebuild the effect that broke (both if we can't tell), hide 3D weather for a back-off, restart
    const which = ours ? [...culprits].filter(c => c !== "other") : ["precip", "clouds"];
    for (const name of which) {
      try {
        if (name === "precip") this.precip.rebuild();
        else { this.clouds.rebuild(); this.lightning.rebuild(); }
        h.rebuilt++;
      } catch (e) { console.warn(`[weather] ${name} rebuild failed`, e); }
    }
    const backoff = Math.min(HEAL_BACKOFF_MAX, HEAL_BACKOFF * 2 ** (h.fails.length - 1));
    h.until = now + backoff;
    this.quarantine(true);
    console.warn(`[weather] render error (${which.join("+")}${ours ? "" : ", cause unknown"}) — rebuilt, 3D weather back in ${(backoff / 1000).toFixed(1)} s`, err?.message || err);
    this.restartRender();
  }
  tickHeal() {
    const h = this.heal;
    if (this.quarantined && !this.disabled3d && h.until && performance.now() >= h.until) { h.until = 0; this.quarantine(false); }
  }

  updateLightning(dt, now, active) {
    this.lightning.update(now);
    if (!active) { this.flash = Math.max(0, this.flash - dt * 6); this.flashSeq.length = 0; return; }
    if (!this.nextFlash) this.nextFlash = now + 2000 + Math.random() * 5000;
    if (now >= this.nextFlash) {
      // a stroke = 2-4 quick pulses, placed in a storm cell (volumetric clouds light up from inside)
      const n = 2 + Math.floor(Math.random() * 3);
      let t = now;
      for (let i = 0; i < n; i++) { t += 40 + Math.random() * 110; this.flashSeq.push([t, 0.55 + Math.random() * 0.45]); }
      this.nextFlash = now + (this.wx?.code >= 96 ? 2500 : 4000) + Math.random() * 9000;
      this.lastStrike = now;
      try { this.lightning.strike(now); } catch (e) { console.debug("[weather] strike", e.message); }
    }
    while (this.flashSeq.length && this.flashSeq[0][0] <= now) {
      const k = this.flashSeq.shift()[1];
      this.flash = Math.max(this.flash, k);
      try { this.lightning.pulse(k, now); } catch { /* cosmetic */ }
    }
    this.flash = Math.max(0, this.flash - dt * 7);
  }

  /** ground height (scene metres) for fog: lowest of a few terrain samples around the camera */
  groundHeight(lat, lon) {
    const T = window.__terrain;
    if (typeof T?.sampleHeight !== "function") return 0;
    let lo = Infinity;
    for (const [dy, dx] of [[0, 0], [0.03, 0], [-0.03, 0], [0, 0.045], [0, -0.045]]) {
      try { const h = T.sampleHeight(lat + dy, lon + dx); if (Number.isFinite(h)) lo = Math.min(lo, h); } catch { /* not ready */ }
    }
    return Number.isFinite(lo) ? clamp(lo, -500, 6000) : 0;
  }

  /** window.__weatherState for other effects: conditions where the camera is */
  updateState(dt, lat, lon, camH) {
    const ws = this.ws, wx = this.wx;
    if (!wx) return;
    const now = Date.now();
    const rate = fin(wx.precipRate, 0);
    const rain = wx.precipType === "rain" ? clamp(rate / 8, 0, 1) : 0;
    const snow = wx.precipType === "snow" ? clamp(rate / 3, 0, 1) : 0;
    const vis = clamp(fin(wx.visibilityM, 20000), 0, 100000);
    // wetness: quick to soak, slow to dry (~40 min); recent rain (METAR RE..) keeps it damp
    const recent = /\bRE(?:SH|TS)?(?:RA|DZ)\b/.test(wx.metar?.raw || "");
    const target = Math.max(rain > 0 ? 0.55 + 0.45 * Math.sqrt(rain) : 0, recent ? 0.5 : 0, wx.precipType === "snow" && fin(wx.tempC, 0) > 0 ? 0.6 : 0);
    const key = `${wx.place?.icao || ""}|${wx.forced ? "f" : ""}|${wx.lat?.toFixed?.(1)},${wx.lon?.toFixed?.(1)}`;
    if (this._wet === null || key !== this._wetKey) { this._wet = target; this._wetKey = key; }
    const sec = Math.max(dt, (now - (ws.updated || now)) / 1000);
    this._wet += (target - this._wet) * (target > this._wet ? Math.min(1, sec / 60) : Math.min(1, sec / 2400));
    const decks = (wx.layers || []).filter(l => l.kind !== "high");
    const ceil = decks.find(l => l.cover >= 0.55) || decks[0];
    Object.assign(ws, {
      rain, snow, wetness: clamp(this._wet, 0, 1),
      fog: clamp(wx.fog ? Math.max(0.6, 1 - vis / 1000) : 1 - (vis - 1000) / 7000, 0, 1),
      tempC: fin(wx.tempC, 15), windKt: fin(wx.windKt, 0), windDir: fin(wx.windDir, 0), gustKt: fin(wx.gustKt, 0),
      cloudBaseM: ceil ? Math.round(ceil.baseM) : null,
      cloudCover: clamp(fin(wx.cloudCover, 0) / 100, 0, 1),
      thunder: !!wx.thunder, snowCover: clamp(fin(this.snow.cover, 0), 0, 1), visibilityM: vis, precipType: wx.precipType || null,
      inCloud: clamp(fin(this.vol.inCloud?.(), 0), 0, 1),
      local: 1 - smooth(25000, 140000, camH), lat: wx.lat, lon: wx.lon, updated: now,
    });
  }

  stats() {
    return {
      wx: this.wx && { source: this.wx.source, text: this.wx.text, layers: this.wx.layers, precip: [this.wx.precipType, this.wx.precipRate], vis: this.wx.visibilityM, wind: [this.wx.windDir, this.wx.windKt] },
      puffs: this.clouds.puffCount, precip: { ...this.precip.level }, inside: this.clouds.inside,
      global: { ...this.global.status }, frameMs: +this.frameMs.toFixed(2), loadMs: this.loadMs, place: this.wx?.place?.icao, light: this.scene.light?.intensity,
      heal: { fails: this.heal.fails.length, rebuilt: this.heal.rebuilt, hidden: !!this.quarantined, off: !!this.disabled3d, last: this.heal.last },
      vol: this.vol.info(), snow: this.snow.info(), state: { ...this.ws },
    };
  }

  destroy() {
    this.scene.preUpdate.removeEventListener(this.onPre);
    this.scene.renderError.removeEventListener(this.onRenderError);
    this.restoreMood();
    this.clouds.destroy(); this.precip.destroy(); this.global.destroy();
    this.vol.destroy(); this.lightning.destroy(); this.snow.destroy();
    if (window.__clouds) delete window.__clouds;
    this.overlay.remove();
  }
}

function metarOnly(m, lat, lon) {
  return {
    source: "METAR", time: Date.parse(m.time) || Date.now(), lat, lon, tempC: m.temp, windDir: m.wdir || 0, windKt: m.wspd || 0, gustKt: m.wgst || 0,
    visibilityM: 10000, cloudCover: 0, layers: [], precipRate: 0, precipType: null, thunder: false, code: 0, isDay: true,
  };
}

function readPrefs() {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || "{}"); } catch { return {}; }
}
