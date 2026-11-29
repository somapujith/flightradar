// Maps reported (MSL) altitudes into the 3D scene. The globe is the WGS84 ellipsoid and
// every airport is built on it at height 0, so altitudes near an airport are expressed
// relative to that field's elevation (blended out with distance so cruise is unaffected).
import { FT, smoothstep } from "./geo.js";

export class HeightModel {
  constructor(airports) { this.airports = airports; }

  nearestAirport(lat, lon) {
    const n = this.airports.nearest(lat, lon, 70000, 1);
    return n || null;
  }
  /** ground height (scene units, m) at a location */
  groundAt() { return 0; }
  /** meters to add to an MSL altitude to obtain scene height */
  correctionAt(lat, lon, near = this.nearestAirport(lat, lon)) {
    if (!near) return 0;
    const w = 1 - smoothstep(25000, 70000, near.d);
    return -near.ap.elevM * w;
  }
  fieldElevFt(ap) { return ap ? ap.elevFt : 0; }
  toMslFt(h, lat, lon) { return (h - this.correctionAt(lat, lon)) / FT; }
}
