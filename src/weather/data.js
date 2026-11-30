// Live local weather: Open-Meteo (primary) -> OpenWeatherMap via our server proxy (fallback),
// enriched with the METAR of the nearby airport (observed cloud bases, visibility, present weather).
// Everything is normalised into one "Wx" object that the effects consume.

const OM_FIELDS = "cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation,rain,showers,snowfall,weather_code,visibility,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day,temperature_2m,dew_point_2m,relative_humidity_2m,snow_depth";
const KMH_TO_KT = 0.539957, MS_TO_KT = 1.943844, SM_TO_M = 1609.34, FT = 0.3048;

// ------------------------------------------------------------------ WMO weather codes
const WMO = {
  0: ["Clear sky", "clear"], 1: ["Mainly clear", "clear"], 2: ["Partly cloudy", "partly"], 3: ["Overcast", "cloud"],
  45: ["Fog", "fog"], 48: ["Freezing fog", "fog"],
  51: ["Light drizzle", "rain"], 53: ["Drizzle", "rain"], 55: ["Heavy drizzle", "rain"], 56: ["Freezing drizzle", "rain"], 57: ["Freezing drizzle", "rain"],
  61: ["Light rain", "rain"], 63: ["Rain", "rain"], 65: ["Heavy rain", "rain"], 66: ["Freezing rain", "rain"], 67: ["Heavy freezing rain", "rain"],
  71: ["Light snow", "snow"], 73: ["Snow", "snow"], 75: ["Heavy snow", "snow"], 77: ["Snow grains", "snow"],
  80: ["Rain showers", "rain"], 81: ["Rain showers", "rain"], 82: ["Violent rain showers", "rain"],
  85: ["Snow showers", "snow"], 86: ["Heavy snow showers", "snow"],
  95: ["Thunderstorm", "storm"], 96: ["Thunderstorm, hail", "storm"], 99: ["Severe thunderstorm, hail", "storm"],
};
// nominal precipitation rate (mm/h) implied by a weather code when the model reports ~0
const CODE_RATE = { 51: 0.3, 53: 0.6, 55: 1.2, 56: 0.4, 57: 1, 61: 1, 63: 3, 65: 8, 66: 1.5, 67: 5, 71: 0.6, 73: 1.5, 75: 3, 77: 0.4, 80: 2, 81: 5, 82: 14, 85: 1, 86: 3, 95: 6, 96: 9, 99: 14 };
const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);

export const COVER = { SKC: 0, CLR: 0, NCD: 0, NSC: 0, CAVOK: 0, FEW: 0.2, SCT: 0.45, BKN: 0.78, OVC: 1, OVX: 1, VV: 1 };

// ------------------------------------------------------------------ fetch helpers
async function getJson(url, ms = 9000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

export async function fetchOpenMeteo(lat, lon) {
  const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=${OM_FIELDS}&wind_speed_unit=kmh&timezone=GMT`, 15000);
  const c = j.current;
  if (!c) throw new Error("no current block");
  const interval = c.interval || 900;
  const perHour = 3600 / interval;
  const code = c.weather_code ?? 0;
  const snowCmH = (c.snowfall || 0) * perHour;
  const liquid = ((c.rain || 0) + (c.showers || 0)) * perHour;
  let rate = Math.max((c.precipitation || 0) * perHour, liquid + snowCmH);
  if (rate < 0.05 && CODE_RATE[code]) rate = CODE_RATE[code];
  const isSnow = SNOW_CODES.has(code) || (snowCmH > 0.05 && liquid < snowCmH);
  const layers = [];
  const add = (cov, base, kind) => { if (cov > 3) layers.push({ cover: cov / 100, baseM: base, kind, label: `${coverLabel(cov / 100)} ${Math.round(base / FT / 100) * 100} ft` }); };
  // representative bases for the model's low (<2 km), mid (2-6 km) and high (>6 km) decks
  add(c.cloud_cover_low ?? 0, code >= 51 ? 650 : 1100, "low");
  add(c.cloud_cover_mid ?? 0, 3400, "mid");
  add(c.cloud_cover_high ?? 0, 8200, "high");
  return {
    source: "Open-Meteo", time: Date.parse(c.time + "Z") || Date.now(), lat: j.latitude, lon: j.longitude,
    tempC: c.temperature_2m, dewC: c.dew_point_2m, rh: c.relative_humidity_2m, snowDepthM: c.snow_depth ?? 0, windDir: c.wind_direction_10m ?? 0, windKt: (c.wind_speed_10m || 0) * KMH_TO_KT, gustKt: (c.wind_gusts_10m || 0) * KMH_TO_KT,
    visibilityM: c.visibility ?? 20000, cloudCover: c.cloud_cover ?? 0, layers,
    precipRate: rate > 0.05 ? rate : 0, precipType: rate > 0.05 ? (isSnow ? "snow" : "rain") : null,
    thunder: code >= 95, code, isDay: !!c.is_day,
  };
}

export async function fetchOwm(lat, lon) {
  const j = await getJson(`/api/weather/owm?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`);
  if (!j || j.error) throw new Error(j?.error || "owm unavailable");
  const id = j.weatherId ?? 800;
  const snow = j.snow1h || 0, rain = j.rain1h || 0;
  let rate = rain + snow;
  const codeLike = owmToWmo(id);
  if (rate < 0.05 && CODE_RATE[codeLike]) rate = CODE_RATE[codeLike];
  const cov = j.cloudCover ?? 0;
  const layers = cov > 3 ? [{ cover: cov / 100, baseM: rate > 0 ? 700 : 1300, kind: "low", label: `${coverLabel(cov / 100)} (model)` }] : [];
  return {
    source: "OpenWeatherMap", time: j.time || Date.now(), lat: j.lat ?? lat, lon: j.lon ?? lon,
    tempC: j.tempC, windDir: j.windDir ?? 0, windKt: (j.windSpeed || 0) * MS_TO_KT, gustKt: (j.windGust || 0) * MS_TO_KT,
    visibilityM: j.visibility ?? 10000, cloudCover: cov, layers,
    precipRate: rate > 0.05 ? rate : 0, precipType: rate > 0.05 ? (snow > rain || (id >= 600 && id < 700) ? "snow" : "rain") : null,
    thunder: !!j.thunder || (id >= 200 && id < 300), code: codeLike, isDay: j.isDay ?? true, text: cap(j.description || ""),
  };
}

function owmToWmo(id) {
  if (id >= 200 && id < 300) return 95;
  if (id >= 300 && id < 400) return 53;
  if (id === 500) return 61; if (id === 501) return 63; if (id >= 502 && id <= 504) return 65; if (id === 511) return 66; if (id >= 520 && id < 600) return 81;
  if (id === 600) return 71; if (id === 601) return 73; if (id === 602) return 75; if (id >= 611 && id < 620) return 66; if (id >= 620 && id < 700) return 85;
  if (id >= 700 && id < 800) return 45;
  if (id === 800) return 0; if (id === 801) return 1; if (id === 802) return 2; return 3;
}

export async function fetchMetar(icao) {
  const m = await getJson(`/api/metar/${icao}`, 12000);
  if (!m || m.error || !m.raw) throw new Error("no metar");
  return m;
}

// METAR present-weather groups -> precipitation / thunder / obscuration
export function parseMetarWx(raw) {
  const body = String(raw || "").split(/\s(?:TEMPO|BECMG|NOSIG|RMK)\b/)[0];
  const out = { precipType: null, rate: 0, thunder: false, fog: false };
  const re = /(?:^|\s)([+-]|VC)?(MI|PR|BC|DR|BL|SH|TS|FZ)?((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS){1,3})(?=\s|$)/g;
  let m;
  while ((m = re.exec(body))) {
    const [, int, desc, ph] = m;
    if (int === "VC") continue;
    const k = int === "+" ? 2.4 : int === "-" ? 0.45 : 1;
    if (desc === "TS") out.thunder = true;
    if (/FG/.test(ph) && desc !== "MI" && desc !== "BC" && desc !== "PR") out.fog = true;
    if (/BR|HZ|FU/.test(ph)) out.mist = true;
    if (/SN|SG|PL|IC/.test(ph)) { out.precipType = out.precipType === "rain" ? "rain" : "snow"; out.rate = Math.max(out.rate, 1.5 * k); }
    if (/RA|UP|GR|GS/.test(ph)) { out.precipType = "rain"; out.rate = Math.max(out.rate, (desc === "SH" ? 4 : 2.5) * k); }
    if (/DZ/.test(ph)) { out.precipType = out.precipType || "rain"; out.rate = Math.max(out.rate, 0.5 * k); }
  }
  if (/(?:^|\s)[+-]?TS(?:\s|$)/.test(body)) out.thunder = true;
  return out;
}

// merge an observed METAR into model weather (observations win for clouds/visibility/wind/precip)
export function mergeMetar(wx, m, ap) {
  const out = { ...wx, metar: m, metarIcao: m.icao, source: wx.source === "METAR" ? `METAR ${m.icao}` : `${wx.source} + METAR ${m.icao}` };
  if (Array.isArray(m.clouds)) {
    const layers = m.clouds
      .filter(c => COVER[c.cover] > 0 && Number.isFinite(c.base))
      .map(c => ({ cover: COVER[c.cover], baseM: Math.max(60, c.base * FT), kind: c.base * FT < 2000 ? "low" : c.base * FT < 6000 ? "mid" : "high", label: `${c.cover} ${c.base} ft`, observed: true }));
    if (m.clouds.some(c => c.cover === "CAVOK" || c.cover === "SKC" || c.cover === "CLR" || c.cover === "NCD" || c.cover === "NSC") && !layers.length) {
      // observed clear below 12,000 ft: keep only the model's high cloud
      out.layers = wx.layers.filter(l => l.kind === "high");
    } else if (layers.length) {
      out.layers = [...layers, ...wx.layers.filter(l => l.kind === "high" && !layers.some(o => o.baseM > 5500))];
    }
    if (layers.length) out.cloudCover = Math.max(wx.cloudCover * 0.3, Math.max(...layers.map(l => l.cover)) * 100);
  }
  const vis = parseVis(m.visib);
  if (vis != null) out.visibilityM = vis;
  if (Number.isFinite(m.wdir)) out.windDir = m.wdir;
  if (Number.isFinite(m.wspd)) out.windKt = m.wspd;
  if (Number.isFinite(m.wgst)) out.gustKt = m.wgst;
  if (Number.isFinite(m.temp)) out.tempC = m.temp;
  if (Number.isFinite(m.dewp)) out.dewC = m.dewp;
  const pw = parseMetarWx(m.raw);
  if (pw.precipType) { out.precipType = pw.precipType; out.precipRate = Math.max(wx.precipRate * 0.5, pw.rate); }
  if (pw.thunder) out.thunder = true;
  if (pw.fog) out.fog = true;
  if (pw.mist) out.mist = true;
  out.elevM = ap?.elevFt ? ap.elevFt * FT : 0;
  return out;
}

function parseVis(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?\+?$/.test(s)) { const n = parseFloat(s); return s.endsWith("+") || n >= 6 ? Math.max(10000, n * SM_TO_M) : n * SM_TO_M; }
  const frac = s.match(/^(\d+)?\s*(\d+)\/(\d+)$/);
  if (frac) return ((+frac[1] || 0) + (+frac[2] / +frac[3])) * SM_TO_M;
  return null;
}

// ------------------------------------------------------------------ description / icon
export function describe(wx) {
  const code = wx.code ?? 0;
  let [text, icon] = WMO[code] || ["—", "cloud"];
  if (wx.text && wx.source.startsWith("OpenWeatherMap")) text = wx.text;
  if (wx.thunder) { icon = "storm"; if (!/thunder/i.test(text)) text = "Thunderstorm"; }
  else if (wx.precipType === "snow") { icon = "snow"; if (!/snow/i.test(text)) text = wx.precipRate > 2.5 ? "Heavy snow" : "Snow"; }
  else if (wx.precipType === "rain") { icon = "rain"; if (!/rain|drizzle|shower/i.test(text)) text = wx.precipRate > 6 ? "Heavy rain" : wx.precipRate < 0.8 ? "Light rain" : "Rain"; }
  else if (wx.fog || wx.visibilityM < 1000) { icon = "fog"; if (!/fog/i.test(text)) text = "Fog"; }
  else if (wx.mist && wx.visibilityM < 5000) { icon = "fog"; text = "Mist"; }
  else if (wx.metar && wx.layers.length) {
    const max = Math.max(...wx.layers.map(l => l.cover));
    if (max >= 0.95) { text = "Overcast"; icon = "cloud"; } else if (max >= 0.7) { text = "Mostly cloudy"; icon = "cloud"; }
    else if (max >= 0.4) { text = "Partly cloudy"; icon = "partly"; } else if (max > 0) { text = "Few clouds"; icon = "partly"; }
  } else if (wx.metar && !wx.layers.length && code <= 3) { text = "Clear sky"; icon = "clear"; }
  return { text, icon };
}

export const coverLabel = c => (c >= 0.95 ? "OVC" : c >= 0.7 ? "BKN" : c >= 0.35 ? "SCT" : "FEW");
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
