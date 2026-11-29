// Maps reported (MSL) altitudes into the 3D scene. The globe is the WGS84 ellipsoid and
// every airport is built on it at height 0, so altitudes near an airport are expressed
// relative to that field's elevation (blended out with distance so cruise is unaffected).
import { FT, D2R, smoothstep, dist } from "./geo.js";

const NEAR_R = 70000; // correction blends out between 25 and 70 km from the nearest airport
// per-object cache (correctionCached): redo the nearest-airport search after moving this far...
const REQUERY_M = 2000;
const REQUERY_DEG2 = (REQUERY_M / 111195) ** 2;
// ...or after this many calls (~1 s for an aircraft sampled every frame)
const REQUERY_N = 60;

const weight = d => 1 - smoothstep(25000, NEAR_R, d);

/** Per-object state for HeightModel.correctionCached (one per aircraft / track). */
export const heightCache = () => ({ lat: NaN, lon: NaN, cos: 1, n: 0, ap: null, d: Infinity });

export class HeightModel {
  constructor(airports) { this.airports = airports; }

  nearestAirport(lat, lon) {
    const ap = this.airports.nearestAp(lat, lon, NEAR_R, 1);
    return ap ? { ap, d: this.airports.lastDist } : null;
  }
  /** ground height (scene units, m) at a location */
  groundAt() { return 0; }
  /** meters to add to an MSL altitude to obtain scene height */
  correctionAt(lat, lon, near) {
    if (near === undefined) {
      // allocation-free default lookup
      const ap = this.airports.nearestAp(lat, lon, NEAR_R, 1);
      return ap ? -ap.elevM * weight(this.airports.lastDist) : 0;
    }
    if (!near) return 0;
    return -near.ap.elevM * weight(near.d);
  }
  /**
   * correctionAt() for something that moves continuously (sampled every frame): the nearest
   * airport is looked up again only after moving > REQUERY_M or every REQUERY_N calls (the
   * lookup covers NEAR_R + REQUERY_M so nothing entering the 70 km ring is missed); the
   * distance to that airport, and so the blend, is exact on every call. Same result as
   * correctionAt() except for <= ~1 s after the nearest airport changes (where correctionAt()
   * itself jumps anyway).
   */
  correctionCached(lat, lon, c) {
    const dy = lat - c.lat, dx = (lon - c.lon) * c.cos;
    if (!(dy * dy + dx * dx < REQUERY_DEG2) || ++c.n > REQUERY_N) {
      c.lat = lat; c.lon = lon; c.cos = Math.cos(lat * D2R); c.n = 0;
      c.ap = this.airports.nearestAp(lat, lon, NEAR_R + REQUERY_M, 1);
    }
    const ap = c.ap;
    if (!ap) { c.d = Infinity; return 0; }
    const d = (c.d = dist(lat, lon, ap.lat, ap.lon));
    return d > NEAR_R ? 0 : -ap.elevM * weight(d);
  }
  fieldElevFt(ap) { return ap ? ap.elevFt : 0; }
  toMslFt(h, lat, lon) { return (h - this.correctionAt(lat, lon)) / FT; }
  /** toMslFt() with a per-object cache (see correctionCached) */
  toMslFtCached(h, lat, lon, c) { return (h - this.correctionCached(lat, lon, c)) / FT; }
}
