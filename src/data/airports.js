// Airport + runway database (compiled from OurAirports by scripts/build-airports.mjs)
//
// public/data/airports.json, format 2: { format: 2, fields, runwayFields, airports: [row] }, one row
// per airport [icao, iata, name, city, country, lat, lon, elevFt, size, scheduled, runways], biggest
// airports first. Each runway is [le, he, dLat1, dLon1, dLat2, dLon2, widthM, leDispM, heDispM,
// lighted, paved, hdgFix, lenFix]: its two ends as integer offsets in 1e-5 degrees from the airport's
// reference point (exactly the 5-decimal coordinates of format 1), and its heading (0.1 deg) and
// length (m) as the small difference to runwayHdg10() / runwayLen() of those ends (mostly 0). Decoded
// values are bit-identical to format 1 (lat/lon/hdg/len as JSON decimals), which is still accepted.
import { dist, bearing, step, FT, toLocal, D2R, R_EARTH } from "../core/geo.js";

const URL_DEFAULT = "/data/airports.json";
// src/startup.js starts this download (and its JSON parse) while the globe bundle is still loading
const PREFETCH = "__aeroscopeAirports";

export class AirportDB {
  static async load(url = URL_DEFAULT) {
    const pre = url === URL_DEFAULT && globalThis[PREFETCH];
    if (pre) {
      delete globalThis[PREFETCH];
      try { return new AirportDB(await pre); } catch (e) { console.warn("[airports] prefetch failed, retrying", e); }
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`airports: HTTP ${res.status}`);
    return new AirportDB(await res.json());
  }

  constructor(j) {
    this.list = [];
    this.byIcao = new Map();
    this.byIata = new Map();
    // 2x2 degree cells in a flat array (numeric index, see cellIndex): lookups allocate nothing
    this.cells = new Array(CELL_ROWS * CELL_COLS).fill(null);
    this.lastDist = Infinity; // distance (m) of the last nearestAp() hit
    const packed = j.format === 2;
    for (const a of j.airports) {
      const ap = {
        icao: a[0], iata: a[1], name: a[2], city: a[3], country: a[4], lat: a[5], lon: a[6],
        elevFt: a[7], elevM: a[7] * FT, size: a[8], scheduled: !!a[9], runways: [],
      };
      if (packed) {
        const la = Math.round(ap.lat * 1e5), lo = Math.round(ap.lon * 1e5);
        for (const r of a[10]) {
          const leLat = (la + r[2]) / 1e5, leLon = (lo + r[3]) / 1e5, heLat = (la + r[4]) / 1e5, heLon = (lo + r[5]) / 1e5;
          ap.runways.push(makeRunway(ap, r[0], r[1], leLat, leLon, heLat, heLon, r[6], r[7], r[8], r[9], r[10],
            (runwayHdg10(leLat, leLon, heLat, heLon) + r[11]) / 10, runwayLen(leLat, leLon, heLat, heLon) + r[12]));
        }
      } else for (const r of a[10]) ap.runways.push(makeRunway(ap, ...r));
      ap.runways.sort((x, y) => y.lenM - x.lenM);
      ap.mainRunway = ap.runways[0] || null;
      this.list.push(ap);
      this.byIcao.set(ap.icao, ap);
      if (ap.iata) this.byIata.set(ap.iata, ap);
      const k = cellIndex(Math.floor(ap.lat / 2), Math.floor(ap.lon / 2));
      (this.cells[k] ||= []).push(ap);
    }
    this.large = this.list.filter(a => a.size === 3 && a.runways.length);
    this.medium = this.list.filter(a => a.size === 2 && a.runways.length);
  }

  get(code) {
    if (!code) return null;
    code = code.toUpperCase();
    return this.byIcao.get(code) || this.byIata.get(code) || null;
  }

  /** airports within radius (m), nearest first (fresh array of fresh {ap, d}: callers may keep it) */
  nearby(lat, lon, radius, minSize = 1) {
    const out = [];
    const dLat = Math.ceil(radius / 222000) + 1;
    const cLat = Math.floor(lat / 2), cLon = Math.floor(lon / 2);
    const dLon = Math.min(90, Math.ceil(dLat / Math.max(0.15, Math.cos(lat * D2R))));
    for (let i = -dLat; i <= dLat; i++) {
      if (cLat + i < CELL_LAT0 || cLat + i >= CELL_LAT0 + CELL_ROWS) continue;
      for (let j = -dLon; j <= dLon; j++) {
        const cell = this.cells[cellIndex(cLat + i, cLon + j)];
        if (!cell) continue;
        for (let k = 0; k < cell.length; k++) {
          const ap = cell[k];
          if (ap.size < minSize) continue;
          const d = dist(lat, lon, ap.lat, ap.lon);
          if (d <= radius) out.push({ ap, d });
        }
      }
    }
    out.sort(byD);
    return out;
  }

  /**
   * Nearest airport within maxDist (m) or null; its distance is left in `this.lastDist`.
   * Allocation-free (hot path: altitude correction). Same result as nearby()[0]: same scan
   * order, first of equal distances wins.
   */
  nearestAp(lat, lon, maxDist = 50000, minSize = 1) {
    const dLat = Math.ceil(maxDist / 222000) + 1;
    const cLat = Math.floor(lat / 2), cLon = Math.floor(lon / 2);
    const dLon = Math.min(90, Math.ceil(dLat / Math.max(0.15, Math.cos(lat * D2R))));
    let best = null, bestD = Infinity, lim = maxDist;
    for (let i = -dLat; i <= dLat; i++) {
      if (cLat + i < CELL_LAT0 || cLat + i >= CELL_LAT0 + CELL_ROWS) continue;
      for (let j = -dLon; j <= dLon; j++) {
        const cell = this.cells[cellIndex(cLat + i, cLon + j)];
        if (!cell) continue;
        for (let k = 0; k < cell.length; k++) {
          const ap = cell[k];
          if (ap.size < minSize) continue;
          // great-circle distance >= the latitude arc: cheap exact reject before the haversine
          const dl = (ap.lat - lat) * D2R * R_EARTH;
          if (dl > lim || -dl > lim) continue;
          const d = dist(lat, lon, ap.lat, ap.lon);
          if (d <= maxDist && d < bestD) { best = ap; bestD = d; lim = d; }
        }
      }
    }
    this.lastDist = bestD;
    return best;
  }

  nearest(lat, lon, maxDist = 50000, minSize = 1) {
    const ap = this.nearestAp(lat, lon, maxDist, minSize);
    return ap ? { ap, d: this.lastDist } : null;
  }

  search(q, limit = 8) {
    q = q.trim().toUpperCase();
    if (!q) return [];
    const exact = this.get(q);
    const res = exact ? [exact] : [];
    for (const ap of this.list) {
      if (res.length >= limit) break;
      if (ap === exact) continue;
      if (ap.icao.startsWith(q) || ap.iata.startsWith(q) || ap.name.toUpperCase().includes(q) || ap.city.toUpperCase().includes(q)) res.push(ap);
    }
    return res;
  }
}

// cell row = floor(lat / 2) in -46..45, column = floor(lon / 2) wrapped to 0..179
const CELL_LAT0 = -46, CELL_ROWS = 92, CELL_COLS = 180;
const cellIndex = (cLat, cLon) => {
  let j = cLon % CELL_COLS;
  if (j < 0) j += CELL_COLS;
  return (cLat - CELL_LAT0) * CELL_COLS + j;
};
const byD = (a, b) => a.d - b.d;

// Runway heading in tenths of a degree / length in metres from its end points: the database's
// stored values are these (from the unrounded source coordinates) rounded; format 2 keeps only the
// difference to the values from its rounded coordinates. Same arithmetic as the generator: change both
// together (scripts/build-airports.mjs imports these).
const RW_R = 6371008.8, RW_D2R = Math.PI / 180;
export function runwayHdg10(la1, lo1, la2, lo2) {
  const p1 = la1 * RW_D2R, p2 = la2 * RW_D2R, dl = (lo2 - lo1) * RW_D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return Math.round(((Math.atan2(y, x) / RW_D2R + 360) % 360) * 10);
}
export function runwayLen(la1, lo1, la2, lo2) {
  const p1 = la1 * RW_D2R, p2 = la2 * RW_D2R;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * RW_D2R / 2) ** 2;
  return Math.round(2 * RW_R * Math.asin(Math.sqrt(a)));
}

function makeRunway(ap, le, he, leLat, leLon, heLat, heLon, widthM, leDisp, heDisp, lighted, paved, hdg, lenM) {
  const rw = { ap, le, he, widthM, lighted: !!lighted, paved: !!paved, lenM, hdg };
  const hdgRev = (hdg + 180) % 360;
  // ends: threshold (landing) incl. displacement; start = physical runway end (takeoff start)
  const thrLE = leDisp > 0 ? step(leLat, leLon, hdg, leDisp) : [leLat, leLon];
  const thrHE = heDisp > 0 ? step(heLat, heLon, hdgRev, heDisp) : [heLat, heLon];
  rw.ends = [
    { rw, key: "le", ident: le, hdg, startLat: leLat, startLon: leLon, thrLat: thrLE[0], thrLon: thrLE[1], disp: leDisp, farLat: heLat, farLon: heLon },
    { rw, key: "he", ident: he, hdg: hdgRev, startLat: heLat, startLon: heLon, thrLat: thrHE[0], thrLon: thrHE[1], disp: heDisp, farLat: leLat, farLon: leLon },
  ];
  rw.ends[0].opposite = rw.ends[1];
  rw.ends[1].opposite = rw.ends[0];
  rw.cLat = (leLat + heLat) / 2;
  rw.cLon = (leLon + heLon) / 2;
  // local coordinates (airport frame)
  rw.a = toLocal(ap.lat, ap.lon, leLat, leLon);
  rw.b = toLocal(ap.lat, ap.lon, heLat, heLon);
  const L = Math.hypot(rw.b[0] - rw.a[0], rw.b[1] - rw.a[1]) || 1;
  rw.u = [(rw.b[0] - rw.a[0]) / L, (rw.b[1] - rw.a[1]) / L];
  rw.v = [-rw.u[1], rw.u[0]]; // left of LE->HE
  rw.lenLocal = L;
  // ALS class
  rw.als = !rw.lighted ? "none" : ap.size === 3 && lenM >= 2400 && widthM >= 40 ? "alsf2" : (ap.size >= 2 && lenM >= 1800) ? "malsr" : "reil";
  return rw;
}

export function runwayBearing(rw) { return bearing(rw.ends[0].startLat, rw.ends[0].startLon, rw.ends[1].startLat, rw.ends[1].startLon); }
