// Snow on the ground, drawn by the globe shader itself (GLSL + text patch: src/terrain/shading.js).
// This file feeds it: a handful of vec4 uniforms registered as Cesium *automatic* uniforms, so every
// globe program (all tile variants, shadow / derived programs) reads them without uniform-map hooks
// and nothing is ever recompiled at run time - the values are plain numbers updated per frame.
//
// Model (per fragment, see shading.js):
//   snowline (m MSL) = climatology(latitude, month) [+ dry-plateau lift]  +  local anomaly
//     climatology: per-hemisphere winter / summer snowline by latitude (table below), seasonal cosine
//     local:       near the weather point the snowline follows the measured temperature with a
//                  6.5 C/km lapse rate (daily-mean corrected), blended 70 % into the climatology and
//                  faded out with distance (60 -> 220 km)
//   fresh snow:   window.__weatherState.snowCover (snow depth / snowfall / recent snow at the weather
//                 point) whitens open ground below the snowline too, fading out 35 -> 110 km
//   scene heights are airport-relative (src/terrain/heightfield.js): the shader turns them back into
//   MSL with the field elevations of the 4 airports nearest the camera (same 25 -> 70 km fade).
//
// window.__snow: info(), set(on) (runtime switch, uniform only), patch(on) (compile in / out: A/B),
// force = { snowline (m at the weather point), fresh (0..1), month (0..12) } for tests.
// localStorage.snowGround = "off" disables the shader snow entirely.
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";

const D2R = Math.PI / 180;
const LAPSE = 0.0065; // C per m
const T_LINE = -0.5; // daily-mean temperature (C) at the lower limit of a lasting snow cover
const LOCAL_W = 0.7; // share of the temperature snowline near the weather point
const LOCAL_MAX = 1000; // m: the temperature snowline moves the climatology by at most this much
const LOCAL_R = 220000; // m: reach of the local snowline anomaly
const FRESH_R = 110000; // m: reach of the fresh snow around the weather point
const CELL = 3200; // m: coarsest noise cell (the noise origin snaps to it)
const OFS = 8192; // keeps the integer noise lattice positive
const OCTAVES = [4, 5, 6, 8]; // noise octaves per quality tier (3200 m ... 25 m cells)
const FAR = 1e8;

// snowline (m MSL) every 5 deg of |latitude| (0 .. 90): [winter, summer] per hemisphere (winter =
// late Feb north / late Aug south). Below zero = snow down to sea level with margin, which sets how
// early in autumn / how late in spring the lowlands are white. Alps (46.5 N) late Nov ~1650 m.
const NH_W = [4750, 4700, 4650, 4400, 4000, 3500, 2900, 1900, 1150, 650, 100, -600, -1300, -1900, -2400, -2800, -3000, -3000, -3000];
const NH_S = [4900, 4950, 5000, 5150, 5300, 5500, 5600, 4900, 4100, 3300, 2650, 2100, 1600, 1150, 650, 250, -150, -400, -500];
const SH_W = [4750, 4700, 4700, 4600, 4500, 4200, 3000, 1800, 1100, 700, 400, 100, -400, -1500, -2500, -3000, -3000, -3000, -3000];
const SH_S = [4900, 4950, 5000, 5200, 5600, 5800, 5000, 4000, 2600, 2000, 1500, 1000, 500, -200, -1000, -2000, -3000, -3000, -3000];
const PEAK_N = 7.75, PEAK_S = 1.75; // month (0 = 1 Jan) of the highest snowline

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);

// ---------------------------------------------------------------- uniforms
const U = {
  A: new Cesium.Cartesian4(0, OCTAVES[2], 0, LOCAL_R), // on, octaves, local anomaly (m), its reach (m)
  B: new Cesium.Cartesian4(FAR, FAR, FAR, 0), // weather point - camera, fresh cover
  C: new Cesium.Cartesian4(0, 0, 0, -1e4), // camera - noise origin, lowest fresh-snow altitude (m MSL)
  O: new Cesium.Cartesian4(OFS, OFS, OFS, FRESH_R), // noise origin / CELL + OFS, fresh reach (m)
  Ap: Array.from({ length: 4 }, () => new Cesium.Cartesian4(FAR, FAR, FAR, 0)), // airports - camera, elevation
  Lat: Array.from({ length: 10 }, () => new Cesium.Cartesian4()), // climatological snowline, -90..90 step 5
};
const lat37 = new Float64Array(37);

// absolute (double) positions, refreshed ~4x/s; camera-relative values are derived every frame
const S = {
  on: false, wanted: true, weather: null, // {x,y,z} ECEF of the weather point
  airports: [], // [{x,y,z,elev}]
  slowT: -1e9, fn: -1, cx: NaN, cy: NaN, cz: NaN,
  info: {}, station: { key: "", msl: NaN }, force: null,
};

function snowlineAt(latDeg) {
  const x = clamp((latDeg + 90) / 5, 0, 35.999), i = Math.floor(x);
  return lat37[i] + (lat37[i + 1] - lat37[i]) * (x - i);
}
/** dry high plateaus (Tibet, Altiplano): too little precipitation for a lasting cover (same as the GLSL) */
function dryLift(lat, lon) {
  const t1 = (lat - 33) / 6, t2 = (lon - 87) / 12, b1 = (lat + 21) / 6, b2 = (lon + 68) / 3.5;
  return 900 * (Math.exp(-(t1 * t1 + t2 * t2)) + Math.exp(-(b1 * b1 + b2 * b2)));
}

function fillClimate(month) {
  const cN = Math.cos((2 * Math.PI * (month - PEAK_N)) / 12), cS = Math.cos((2 * Math.PI * (month - PEAK_S)) / 12);
  const v = (W, Sm, j, c) => (W[j] + Sm[j]) / 2 + ((Sm[j] - W[j]) / 2) * c;
  for (let i = 0; i < 37; i++) {
    const lat = -90 + 5 * i, j = Math.abs(lat) / 5;
    lat37[i] = lat > 0 ? v(NH_W, NH_S, j, cN) : lat < 0 ? v(SH_W, SH_S, j, cS) : (v(NH_W, NH_S, 0, cN) + v(SH_W, SH_S, 0, cS)) / 2;
  }
  for (let i = 0; i < 10; i++) {
    const L = U.Lat[i];
    L.x = lat37[Math.min(36, 4 * i)]; L.y = lat37[Math.min(36, 4 * i + 1)]; L.z = lat37[Math.min(36, 4 * i + 2)]; L.w = lat37[Math.min(36, 4 * i + 3)];
  }
}

const scratchC = new Cesium.Cartesian3();
function ecef(lat, lon, h, out) {
  const c = Cesium.Cartesian3.fromDegrees(lon, lat, h, Cesium.Ellipsoid.WGS84, scratchC);
  out.x = c.x; out.y = c.y; out.z = c.z;
  return out;
}

const gatherBuf = new Int32Array(32);
/** the slow part: season, local weather, airports near the camera (~4x/s) */
function slow() {
  const R = window.__radar, ws = window.__weatherState;
  const env = R?.ctx?.env;
  const style = env?.layers?.style ?? "satellite";
  S.on = S.wanted && style === "satellite";
  U.A.x = S.on ? 1 : 0;
  U.A.y = OCTAVES[clamp(quality.tier | 0, 0, 3)];
  const off = fin(env?.offsetHours, fin(R?.state?.timeOffset, 0));
  const now = new Date(Date.now() + off * 3600e3);
  const dim = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  let month = now.getUTCMonth() + (now.getUTCDate() - 1 + now.getUTCHours() / 24) / dim;
  if (Number.isFinite(S.force?.month)) month = S.force.month;
  fillClimate(month);

  // ---- local weather (published 4x/s by the weather add-on)
  const fresh0 = S.force && Number.isFinite(S.force.fresh) ? S.force.fresh : null;
  let anomaly = 0, fresh = 0, rainLine = -1e4, stationMsl = NaN, tMean = NaN, sT = NaN;
  const live = ws && Number.isFinite(ws.lat) && Number.isFinite(ws.lon) && Date.now() - fin(ws.updated, 0) < 120000;
  if (live) {
    S.weather = ecef(ws.lat, ws.lon, 0, S.weather || {});
    stationMsl = stationHeight(R, ws.lat, ws.lon);
    const forced = !!window.__weather?.sys?.forced;
    const lying = clamp(fin(ws.snowCover, 0), 0, 1); // snow on the ground at the weather point
    // daily mean from the current reading (taken now, whatever the app's time shift): a lasting
    // snow cover doesn't follow the afternoon high
    const real = new Date();
    const hSolar = (real.getUTCHours() + real.getUTCMinutes() / 60 + ws.lon / 15 + 48) % 24;
    const amp = forced ? 0 : 4 * (1 - 0.6 * clamp(fin(ws.cloudCover, 0), 0, 1));
    const T = fin(ws.tempC, NaN);
    if (Number.isFinite(T)) {
      tMean = T - amp * Math.cos((2 * Math.PI * (hSolar - 15)) / 24);
      const base = Number.isFinite(stationMsl) ? stationMsl : 0;
      sT = base + (tMean - T_LINE) / LAPSE;
      // the station's own snow report anchors it (cold alone makes no snow): bare ground there ->
      // the snowline is above the station; a full cover -> at or below it
      if (Number.isFinite(stationMsl)) {
        if (lying < 0.2) sT = Math.max(sT, stationMsl + 300 * (1 - lying / 0.2));
        else if (lying > 0.5) sT = Math.min(sT, stationMsl);
      }
      const clim = snowlineAt(ws.lat) + dryLift(ws.lat, ws.lon);
      // a warm reading (lowland summer, tropics) says little about snow kilometres higher up: the
      // temperature snowline takes over as the station gets cold
      const w = LOCAL_W * (1 - clamp((tMean - 6) / 8, 0, 1));
      anomaly = clamp(w * (sT - clim), -LOCAL_MAX, LOCAL_MAX);
      // fresh snow lies down to where it rained instead (~ +1 C), never above the station itself
      rainLine = Math.min(base, base + (T - 1) / LAPSE);
    }
    // traces (a millimetre of modelled depth) are no snow cover: nothing changes below ~0.06
    fresh = lying * clamp((lying - 0.05) / 0.1, 0, 1) * clamp(fin(ws.local, 1), 0, 1);
    if (Number.isFinite(S.force?.snowline)) anomaly = S.force.snowline - (snowlineAt(ws.lat) + dryLift(ws.lat, ws.lon));
  } else S.weather = null;
  if (fresh0 !== null) fresh = fresh0;
  U.A.z = S.weather ? anomaly : 0;
  U.B.w = S.weather ? fresh : 0;
  U.C.w = rainLine;

  // ---- airports near the camera: scene height -> MSL in the shader
  S.airports.length = 0;
  const fld = R?.ctx?.heights?.field, cam = R?.viewer?.scene?.camera?.positionCartographic;
  if (fld && cam && cam.height < 400000) {
    const lat = cam.latitude / D2R, lon = cam.longitude / D2R;
    const n = fld.gather(lat, lon, 140000, gatherBuf);
    const A = fld.A, list = [];
    const cl = Math.cos(lat * D2R);
    for (let k = 0; k < n; k++) {
      const o = gatherBuf[k] * 10;
      let dl = A[o + 1] - lon; if (dl > 180) dl -= 360; if (dl < -180) dl += 360;
      const dx = dl * cl, dy = A[o] - lat;
      list.push({ d: dx * dx + dy * dy, lat: A[o], lon: A[o + 1], elev: A[o + 2] });
    }
    list.sort((a, b) => a.d - b.d);
    for (const a of list.slice(0, 4)) S.airports.push({ ...ecef(a.lat, a.lon, 0, {}), elev: a.elev });
  }

  S.info = {
    on: S.on, month: +month.toFixed(2), octaves: U.A.y, snowlineCam: cam ? Math.round(snowlineAt(cam.latitude / D2R) + dryLift(cam.latitude / D2R, cam.longitude / D2R) + (S.weather ? anomaly : 0)) : null,
    anomaly: Math.round(U.A.z), fresh: +U.B.w.toFixed(2), stationMsl: Number.isFinite(stationMsl) ? Math.round(stationMsl) : null,
    tMean: Number.isFinite(tMean) ? +tMean.toFixed(1) : null, tempSnowline: Number.isFinite(sT) ? Math.round(sT) : null,
    rainLine: Math.round(rainLine), airports: S.airports.map(a => Math.round(a.elev)),
  };
}

/** MSL height of the weather point (terrain sample - airport correction), cached per location */
function stationHeight(R, lat, lon) {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  if (S.station.key === key && Number.isFinite(S.station.msl)) return S.station.msl;
  let msl = NaN;
  try {
    const fld = R?.ctx?.heights?.field;
    const g = window.__terrain?.sampleHeight?.(lat, lon);
    if (Number.isFinite(g) && fld) msl = g - fld.evalAt(lat, lon);
    else if (fld) {
      // no terrain tile yet: the nearest airport's field elevation
      const n = fld.gather(lat, lon, 15000, gatherBuf);
      if (n > 0 && fld.nearest >= 0) msl = fld.A[fld.nearest * 10 + 2];
    }
  } catch { /* terrain not ready */ }
  S.station = { key, msl };
  return msl;
}

/** per frame (first globe draw of the frame): camera-relative positions from the exact camera */
function refresh(us) {
  const fn = us.frameState?.frameNumber ?? 0;
  const iv = us.inverseView;
  const cx = iv[12], cy = iv[13], cz = iv[14];
  if (fn === S.fn && cx === S.cx && cy === S.cy && cz === S.cz) return;
  if (fn !== S.fn) {
    const t = performance.now();
    if (t - S.slowT > 250) { S.slowT = t; try { slow(); } catch (e) { if (!S.warned) { S.warned = true; console.warn("[snow] update", e); } } }
  }
  S.fn = fn; S.cx = cx; S.cy = cy; S.cz = cz;
  const ox = Math.floor(cx / CELL), oy = Math.floor(cy / CELL), oz = Math.floor(cz / CELL);
  U.C.x = cx - ox * CELL; U.C.y = cy - oy * CELL; U.C.z = cz - oz * CELL;
  U.O.x = ox + OFS; U.O.y = oy + OFS; U.O.z = oz + OFS;
  const W = S.weather;
  if (W) { U.B.x = W.x - cx; U.B.y = W.y - cy; U.B.z = W.z - cz; } else { U.B.x = U.B.y = U.B.z = FAR; }
  for (let i = 0; i < 4; i++) {
    const a = S.airports[i], u = U.Ap[i];
    if (a) { u.x = a.x - cx; u.y = a.y - cy; u.z = a.z - cz; u.w = a.elev; } else { u.x = u.y = u.z = FAR; u.w = 0; }
  }
}

let registered = null;
/** registers the czm_aeroSnow* automatic uniforms; false if this Cesium build doesn't allow it */
export function registerSnowUniforms() {
  if (registered !== null) return registered;
  registered = false;
  try {
    const AU = Cesium.AutomaticUniforms, WGL = Cesium.WebGLConstants;
    const proto = AU && AU.czm_viewport && Object.getPrototypeOf(AU.czm_viewport);
    if (!proto || typeof proto.getDeclaration !== "function" || !WGL) throw new Error("AutomaticUniforms unavailable");
    const add = (name, size, get) => {
      if (AU[name]) return;
      const u = Object.create(proto);
      u._size = size; u._datatype = WGL.FLOAT_VEC4;
      u.getValue = us => { refresh(us); return get(); };
      AU[name] = u;
    };
    add("czm_aeroSnowA", 1, () => U.A);
    add("czm_aeroSnowB", 1, () => U.B);
    add("czm_aeroSnowC", 1, () => U.C);
    add("czm_aeroSnowO", 1, () => U.O);
    add("czm_aeroSnowAp", 4, () => U.Ap);
    add("czm_aeroSnowLat", 10, () => U.Lat);
    fillClimate(10.9);
    registered = true;
  } catch (e) { console.warn("[snow] ground snow unavailable:", e.message); }
  return registered;
}

/** false when the user switched the ground snow off (localStorage.snowGround = "off") */
export function snowWanted() {
  try { return localStorage.getItem("snowGround") !== "off"; } catch { return true; }
}

/** window.__snow debug / test handle; `ctl` = { patched, patch(on) } from the shader installer */
export function exposeSnow(ctl) {
  if (typeof window === "undefined") return;
  window.__snow = {
    get on() { return S.on; },
    get patched() { return ctl.patched; },
    get force() { return S.force; },
    set force(v) { S.force = v && typeof v === "object" ? { ...v } : null; S.slowT = -1e9; },
    /** runtime switch (uniform only, no recompile) */
    set(on) { S.wanted = !!on; S.slowT = -1e9; },
    /** compile the snow code in / out of the globe programs (A/B; recompiles) */
    patch(on) { return ctl.patch(!!on); },
    info() { return { ...S.info, patched: ctl.patched }; },
  };
}

/** snowline (m MSL) the shader uses at a latitude / longitude right now (tests) */
export function climateSnowline(lat, lon) { return snowlineAt(lat) + dryLift(lat, lon); }

