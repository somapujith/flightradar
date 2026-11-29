// Airport + runway database (compiled from OurAirports by scripts/build-airports.mjs)
import { dist, bearing, step, FT, toLocal } from "../core/geo.js";

export class AirportDB {
  static async load(url = "/data/airports.json") {
    const j = await (await fetch(url)).json();
    return new AirportDB(j);
  }

  constructor(j) {
    this.list = [];
    this.byIcao = new Map();
    this.byIata = new Map();
    this.grid = new Map();
    for (const a of j.airports) {
      const ap = {
        icao: a[0], iata: a[1], name: a[2], city: a[3], country: a[4], lat: a[5], lon: a[6],
        elevFt: a[7], elevM: a[7] * FT, size: a[8], scheduled: !!a[9], runways: [],
      };
      for (const r of a[10]) ap.runways.push(makeRunway(ap, r));
      ap.runways.sort((x, y) => y.lenM - x.lenM);
      ap.mainRunway = ap.runways[0] || null;
      this.list.push(ap);
      this.byIcao.set(ap.icao, ap);
      if (ap.iata) this.byIata.set(ap.iata, ap);
      const k = cellKey(ap.lat, ap.lon);
      if (!this.grid.has(k)) this.grid.set(k, []);
      this.grid.get(k).push(ap);
    }
    this.large = this.list.filter(a => a.size === 3 && a.runways.length);
    this.medium = this.list.filter(a => a.size === 2 && a.runways.length);
  }

  get(code) {
    if (!code) return null;
    code = code.toUpperCase();
    return this.byIcao.get(code) || this.byIata.get(code) || null;
  }

  /** airports within radius (m), nearest first */
  nearby(lat, lon, radius, minSize = 1) {
    const out = [];
    const dLat = Math.ceil(radius / 222000) + 1;
    const cLat = Math.floor(lat / 2), cLon = Math.floor(lon / 2);
    const dLon = Math.min(90, Math.ceil(dLat / Math.max(0.15, Math.cos(lat * Math.PI / 180))));
    for (let i = -dLat; i <= dLat; i++) for (let j = -dLon; j <= dLon; j++) {
      let lonCell = cLon + j;
      if (lonCell < -90) lonCell += 180; else if (lonCell >= 90) lonCell -= 180;
      const cell = this.grid.get(`${cLat + i}:${lonCell}`);
      if (!cell) continue;
      for (const ap of cell) {
        if (ap.size < minSize) continue;
        const d = dist(lat, lon, ap.lat, ap.lon);
        if (d <= radius) out.push({ ap, d });
      }
    }
    out.sort((a, b) => a.d - b.d);
    return out;
  }

  nearest(lat, lon, maxDist = 50000, minSize = 1) {
    const r = this.nearby(lat, lon, maxDist, minSize);
    return r.length ? r[0] : null;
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

const cellKey = (lat, lon) => `${Math.floor(lat / 2)}:${Math.floor(lon / 2)}`;

function makeRunway(ap, r) {
  const [le, he, leLat, leLon, heLat, heLon, widthM, leDisp, heDisp, lighted, paved, hdg, lenM] = r;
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
