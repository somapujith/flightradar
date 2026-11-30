// Airport-relative scene height field. Pure math (no Cesium, no DOM): shared by the main thread
// (src/core/heights.js: aircraft altitudes, ground heights) and the terrain worker (mesh heights),
// so aircraft, airport scenes and the terrain surface always agree to the centimetre.
//
//   scene height = max(MSL, sea floor) + correction(lat, lon), flattened to FLAT_H over aerodromes
//
// correction: -fieldElev at an airport, faded out between 25 and 70 km from it (the existing
// airport-relative altitude model: airports and their scenes are built at ellipsoid height 0).
// Where several airports are within reach the correction is an inverse-distance blend of their
// elevations (distance measured from each aerodrome's flat core), so it is continuous everywhere:
// the old "nearest airport" rule jumped by the elevation difference where the nearest airport
// changed, which would have cut hundred-metre cliffs into the terrain. With a single airport in
// range the result is identical to the old rule.
//
// flatten: each aerodrome (runway bounding box + a margin scaled with the longest runway) is flat
// at exactly FLAT_H, blending back to the real relief over another ~1-2.6 km, so DEM noise never
// pokes through runways, aprons or the diorama table.

export const NEAR_R = 70000; // correction fades out between FADE_R and NEAR_R from the reference point
export const FADE_R = 25000;
/** terrain height under an aerodrome: just below the lowest airport layer (grass at +0.055 m), with
 *  margin for the 12-bit vertex quantisation of steep tiles (up to ~0.2 m) */
export const FLAT_H = -0.3;
/** reach of one airport (correction + flatten) used to bucket airports into cells */
export const REACH = NEAR_R + 1500;

const D2R = Math.PI / 180;
const RE = 6371008.8;
const KY = D2R * RE; // metres per degree of latitude

// packed airport record
export const STRIDE = 10;
const LAT = 0, LON = 1, ELEV = 2, COS = 3, CX = 4, CY = 5, HX = 6, HY = 7, PAD = 8, BLEND = 9;

const smooth01 = t => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const wrapLon = d => (d > 180 ? d - 360 : d < -180 ? d + 360 : d);

/**
 * Packs the airport list (AirportDB.list) into a Float64Array: reference point, elevation and the
 * flat aerodrome core (runway bounding box in ARP-local metres + margin). Same input -> same output
 * on the main thread and in the worker.
 */
export function packAirports(list) {
  const A = new Float64Array(list.length * STRIDE);
  for (let i = 0; i < list.length; i++) {
    const ap = list[i], o = i * STRIDE;
    let x0 = 0, x1 = 0, y0 = 0, y1 = 0, len = 0;
    for (const r of ap.runways || []) {
      for (const p of [r.a, r.b]) {
        if (!p) continue;
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      }
      if (r.lenM > len) len = r.lenM;
    }
    A[o + LAT] = ap.lat; A[o + LON] = ap.lon; A[o + ELEV] = ap.elevM || 0; A[o + COS] = Math.cos(ap.lat * D2R);
    A[o + CX] = (x0 + x1) / 2; A[o + CY] = (y0 + y1) / 2; A[o + HX] = (x1 - x0) / 2; A[o + HY] = (y1 - y0) / 2;
    // margin beyond the runway box: taxiways, aprons, terminals, approach lights (larger airports
    // spread further); small mountain strips keep a tight core so their dramatic setting survives
    A[o + PAD] = len > 0 ? Math.min(1600, Math.max(500, 350 + 0.3 * len)) : 1200;
    A[o + BLEND] = len > 0 ? Math.min(2600, Math.max(1000, 800 + 0.35 * len)) : 1200;
  }
  return A;
}

/** Airports bucketed into 1 degree cells by their reach (allocation-free queries). */
export class AirportField {
  constructor(packed) {
    this.A = packed;
    this.n = packed.length / STRIDE;
    const cells = new Map();
    for (let i = 0; i < this.n; i++) {
      const o = i * STRIDE, lat = packed[o + LAT], lon = packed[o + LON];
      const dLat = REACH / KY, dLon = Math.min(180, REACH / (KY * Math.max(0.05, packed[o + COS])));
      const r0 = Math.floor(Math.max(-90, lat - dLat)), r1 = Math.floor(Math.min(89.999, lat + dLat));
      const c0 = Math.floor(lon - dLon), c1 = Math.floor(lon + dLon);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const k = cellKey(r, c);
        let a = cells.get(k);
        if (!a) cells.set(k, (a = []));
        if (a[a.length - 1] !== i) a.push(i);
      }
    }
    this.cells = new Map();
    for (const [k, a] of cells) this.cells.set(k, Int32Array.from(a));
  }

  /** airports whose reach may cover (lat, lon) (superset; exact tests happen per evaluation) */
  cell(lat, lon) { return this.cells.get(cellKey(Math.floor(lat), Math.floor(lon))) || EMPTY; }

  /**
   * Fills `out` with the airports within `radius` (m) of (lat, lon), using the cells overlapped by
   * that radius; returns the count (capped at out.length, nearest kept). Also leaves the nearest
   * one in this.nearest / this.nearestD.
   */
  gather(lat, lon, radius, out) {
    const A = this.A;
    const dLat = radius / KY, dLon = Math.min(180, radius / (KY * Math.max(0.05, Math.cos(lat * D2R))));
    const r0 = Math.floor(Math.max(-90, lat - dLat)), r1 = Math.floor(Math.min(89.999, lat + dLat));
    const c0 = Math.floor(lon - dLon), c1 = Math.floor(lon + dLon);
    let n = 0, best = -1, bestD = Infinity;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const cell = this.cells.get(cellKey(r, c));
      if (!cell) continue;
      for (let k = 0; k < cell.length; k++) {
        const i = cell[k], o = i * STRIDE;
        const x = wrapLon(lon - A[o + LON]) * KY * A[o + COS], y = (lat - A[o + LAT]) * KY;
        const d = Math.sqrt(x * x + y * y);
        if (d > radius) continue;
        let dup = false;
        for (let m = 0; m < n; m++) if (out[m] === i) { dup = true; break; }
        if (dup) continue;
        if (d < bestD) { bestD = d; best = i; }
        if (n < out.length) out[n++] = i;
        else {
          // full: replace the farthest (rare: never more than 16 airports within 72 km today)
          let far = 0, farD = -1;
          for (let m = 0; m < n; m++) { const q = out[m] * STRIDE, xx = wrapLon(lon - A[q + LON]) * KY * A[q + COS], yy = (lat - A[q + LAT]) * KY, dd = xx * xx + yy * yy; if (dd > farD) { farD = dd; far = m; } }
          if (d * d < farD) out[far] = i;
        }
      }
    }
    this.nearest = best; this.nearestD = bestD;
    return n;
  }

  /**
   * Evaluates correction (m, scene = MSL + correction) and aerodrome flat weight (0..1) at a point
   * from a candidate list (indices into the packed array). Results in this.corr / this.flat.
   */
  evalList(lat, lon, list, n) {
    const A = this.A;
    let W = 0, num = 0, den = 0, coreE = 1, coreElev = 0, F = 0;
    for (let k = 0; k < n; k++) {
      const o = list[k] * STRIDE;
      const x = wrapLon(lon - A[o + LON]) * KY * A[o + COS], y = (lat - A[o + LAT]) * KY;
      const d = Math.sqrt(x * x + y * y);
      if (d >= NEAR_R) continue;
      const f = 1 - smooth01((d - FADE_R) / (NEAR_R - FADE_R));
      if (f > W) W = f;
      // distance outside the flat aerodrome core (runway box + margin)
      const ex = Math.abs(x - A[o + CX]) - A[o + HX], ey = Math.abs(y - A[o + CY]) - A[o + HY];
      const e = Math.sqrt((ex > 0 ? ex * ex : 0) + (ey > 0 ? ey * ey : 0)) - A[o + PAD];
      if (e <= 0) {
        if (e < coreE) { coreE = e; coreElev = A[o + ELEV]; }
        F = 1;
        continue;
      }
      const fl = 1 - smooth01(e / A[o + BLEND]);
      if (fl > F) F = fl;
      const q = f / (e * e);
      num += q * A[o + ELEV]; den += q;
    }
    this.corr = coreE <= 0 ? -coreElev : den > 0 ? (-W * num) / den : 0;
    this.flat = F;
    return this.corr;
  }

  /** evalList() over the airports of the point's own cell (no cache needed) */
  evalAt(lat, lon) {
    const c = this.cell(lat, lon);
    return this.evalList(lat, lon, c, c.length);
  }

  /**
   * Scene height from an MSL height, after evalList()/evalAt() for the same point: sea floor
   * clamped to sea level (Terrarium carries bathymetry; low-lying airports such as AMS keep their
   * polders), then corrected and flattened.
   */
  sceneFromMsl(msl) {
    const c = this.corr;
    const floor = c > 0 ? -c : 0; // below-sea-level airport (correction > 0): allow down to its field
    const h = (msl < floor ? floor : msl) + c;
    const F = this.flat;
    return F > 0 ? h + (FLAT_H - h) * F : h;
  }
}

const EMPTY = new Int32Array(0);
const cellKey = (r, c) => {
  let cc = c % 360;
  if (cc < 0) cc += 360;
  return (r + 90) * 360 + cc;
};
