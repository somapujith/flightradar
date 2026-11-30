// Ground under the city tiles. With the plain WGS84 globe (no terrain) the ground is height 0 (the
// airport-relative scene convention, see core/heights.js). With terrain, each tile samples a
// GRID x GRID height lattice once (window.__terrain.sampleHeights when the terrain add-on is up,
// else Cesium's sampleTerrainMostDetailed on the viewer's provider + the airport-relative
// correction) and every building gets the bilinear height at its label point plus a "sink" so its
// walls reach the lowest corner of its footprint on slopes.
import * as Cesium from "cesium";

export const GRID = 25;

export class Ground {
  constructor(viewer, ctx) {
    this.viewer = viewer;
    this.ctx = ctx;
    this.version = 0;
    this.sig = this.signature();
    this.busy = 0;
  }

  /** identity of the current height source; a change re-grounds every resident tile */
  signature() {
    const t = window.__terrain;
    if (t && typeof t.sampleHeights === "function" && t.active !== false) return "terrain";
    const p = this.viewer.terrainProvider;
    if (!p || p instanceof Cesium.EllipsoidTerrainProvider) return "flat";
    return `provider:${p.constructor?.name || "?"}:${p.availability ? 1 : 0}`;
  }

  /** call ~1/s: bumps `version` when the height source changed */
  poll() {
    const s = this.signature();
    if (s !== this.sig) { this.sig = s; this.version++; }
    return this.version;
  }

  get flat() { return this.sig === "flat"; }

  /** quick scene ground height under a point (loaded terrain tiles), clamped; prev when unknown */
  heightAt(lat, lon, prev = 0) {
    const t = window.__terrain;
    let h = typeof t?.sampleHeight === "function" ? t.sampleHeight(lat, lon) : undefined;
    if (!Number.isFinite(h)) h = this.viewer.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lon, lat));
    return Number.isFinite(h) && h > -500 && h < 9000 ? h : prev ?? 0;
  }

  /**
   * Height lattice over a tile: tile = { enu (Matrix4), half }. -> Float32Array(GRID*GRID) (row-major,
   * x east fastest, from -half to +half) or null when the ground is the flat ellipsoid.
   */
  async sampleTile(tile) {
    if (this.flat) return null;
    const N = GRID, half = tile.half, cartos = [], lls = [];
    const p = new Cesium.Cartesian3();
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = -half + (2 * half * i) / (N - 1), y = -half + (2 * half * j) / (N - 1);
      Cesium.Matrix4.multiplyByPoint(tile.enu, Cesium.Cartesian3.fromElements(x, y, 0, p), p);
      const c = Cesium.Cartographic.fromCartesian(p);
      c.height = 0;
      cartos.push(c);
      lls.push([c.latitude * 180 / Math.PI, c.longitude * 180 / Math.PI]);
    }
    this.busy++;
    try {
      const out = new Float32Array(N * N);
      const t = window.__terrain;
      if (t && typeof t.sampleHeights === "function" && t.active !== false) {
        const r = await t.sampleHeights(cartos);
        const arr = Array.isArray(r) || ArrayBuffer.isView(r) ? r : cartos;
        for (let k = 0; k < N * N; k++) {
          const v = arr[k];
          const h = typeof v === "number" ? v : v?.height ?? cartos[k].height;
          out[k] = Number.isFinite(h) ? h : 0;
        }
        return out;
      }
      const prov = this.viewer.terrainProvider;
      await Cesium.sampleTerrainMostDetailed(prov, cartos);
      const hm = this.ctx?.heights;
      for (let k = 0; k < N * N; k++) {
        const h = cartos[k].height;
        // raw provider heights are MSL-ish; the scene puts each airport at 0 (blended out over 25-70 km)
        out[k] = (Number.isFinite(h) ? h : 0) + (hm ? hm.correctionAt(lls[k][0], lls[k][1]) : 0);
      }
      return out;
    } finally { this.busy--; }
  }
}

/** bilinear lookup in a GRID lattice (tile-local metres) */
export function gridAt(g, half, x, y) {
  const N = GRID, s = (N - 1) / (2 * half);
  const fx = Math.min(N - 1.001, Math.max(0, (x + half) * s)), fy = Math.min(N - 1.001, Math.max(0, (y + half) * s));
  const i = Math.floor(fx), j = Math.floor(fy), tx = fx - i, ty = fy - j;
  const a = g[j * N + i], b = g[j * N + i + 1], c = g[(j + 1) * N + i], d = g[(j + 1) * N + i + 1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}
