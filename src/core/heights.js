// Maps reported (MSL) altitudes into the 3D scene. The globe is the WGS84 ellipsoid and
// every airport is built on it at height 0, so altitudes near an airport are expressed
// relative to that field's elevation (blended out with distance so cruise is unaffected).
// The same field (src/terrain/heightfield.js) shapes the 3D terrain, so the ground under an
// airport is at 0 and true MSL far away, consistent with the aircraft.
import { FT, D2R } from "./geo.js";
import { AirportField, packAirports, NEAR_R, FLAT_H } from "../terrain/heightfield.js";

// per-object cache (correctionCached): redo the nearby-airport search after moving this far...
const REQUERY_M = 2000;
const REQUERY_DEG2 = (REQUERY_M / 111195) ** 2;
// ...or after this many calls (~1 s for an aircraft sampled every frame)
const REQUERY_N = 60;
// ground height cache (groundAt with a cache object): resample after moving this far or this long
const GROUND_DEG2 = (25 / 111195) ** 2;
const GROUND_MS = 2500;
const CAND = 32; // never more than 16 airports within 72 km in the database

/** Per-object state for HeightModel.correctionCached / groundAt (one per aircraft / track). */
export const heightCache = () => ({
  lat: NaN, lon: NaN, cos: 1, n: 0, ap: null, d: Infinity, cand: new Int32Array(CAND), nc: 0,
  gLat: NaN, gLon: NaN, gH: 0, gT: 0,
});

export class HeightModel {
  constructor(airports) {
    this.airports = airports;
    /** shared airport height field (also sent to the terrain worker) */
    this.field = new AirportField(packAirports(airports.list));
    /** (lat, lon) => terrain scene height (m) from loaded tiles, or undefined; set by the terrain add-on */
    this.sampler = null;
  }

  nearestAirport(lat, lon) {
    const ap = this.airports.nearestAp(lat, lon, NEAR_R, 1);
    return ap ? { ap, d: this.airports.lastDist } : null;
  }

  /**
   * Ground height (scene units, m) at a location, synchronous best effort: exactly 0 on an
   * aerodrome (where airport scenes are built), else the loaded terrain surface (0 = sea level /
   * field level when no terrain is loaded there yet). `c` (optional) is a heightCache() that
   * correctionCached() keeps current for this object.
   */
  groundAt(lat, lon, c) {
    const fld = this.field;
    if (c && c.nc >= 0 && Number.isFinite(c.lat)) fld.evalList(lat, lon, c.cand, c.nc);
    else fld.evalAt(lat, lon);
    const F = fld.flat;
    if (F >= 1 || !this.sampler) return 0;
    let g;
    if (c) {
      const dy = lat - c.gLat, dx = (lon - c.gLon) * c.cos, now = performance.now();
      if (dy * dy + dx * dx < GROUND_DEG2 && now - c.gT < GROUND_MS) g = c.gH;
      else {
        g = this.sampler(lat, lon);
        if (g === undefined) return 0;
        c.gLat = lat; c.gLon = lon; c.gH = g; c.gT = now;
      }
    } else {
      g = this.sampler(lat, lon);
      if (g === undefined) return 0;
    }
    // the mesh sits at FLAT_H on the aerodrome: report the airport surface (0) there, smoothly
    return g - FLAT_H * F;
  }

  /** meters to add to an MSL altitude to obtain scene height */
  correctionAt(lat, lon, near) {
    if (near === null) return 0; // explicit "no airport nearby"
    return this.field.evalAt(lat, lon);
  }

  /**
   * correctionAt() for something that moves continuously (sampled every frame): the airports in
   * reach are gathered again only after moving > REQUERY_M or every REQUERY_N calls (the lookup
   * covers NEAR_R + REQUERY_M so nothing entering the 70 km ring is missed); the blend itself is
   * exact on every call. Same result as correctionAt().
   */
  correctionCached(lat, lon, c) {
    const dy = lat - c.lat, dx = (lon - c.lon) * c.cos;
    if (!(dy * dy + dx * dx < REQUERY_DEG2) || ++c.n > REQUERY_N) {
      c.lat = lat; c.lon = lon; c.cos = Math.cos(lat * D2R); c.n = 0;
      const fld = this.field;
      c.nc = fld.gather(lat, lon, NEAR_R + REQUERY_M, c.cand);
      c.ap = fld.nearest >= 0 ? this.airports.list[fld.nearest] : null;
    }
    const corr = this.field.evalList(lat, lon, c.cand, c.nc);
    c.d = c.ap ? Math.hypot((lat - c.ap.lat) * 111195, (lon - c.ap.lon) * 111195 * c.cos) : Infinity;
    return corr;
  }
  fieldElevFt(ap) { return ap ? ap.elevFt : 0; }
  toMslFt(h, lat, lon) { return (h - this.correctionAt(lat, lon)) / FT; }
  /** toMslFt() with a per-object cache (see correctionCached) */
  toMslFtCached(h, lat, lon, c) { return (h - this.correctionCached(lat, lon, c)) / FT; }
}
