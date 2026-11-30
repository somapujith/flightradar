// Terrain tile meshing (pure math, no Cesium / DOM): shared by the terrain worker and the main
// thread. A tile is a regular lat/lon grid of 65 x 65 vertices (Cesium's geographic tiling scheme),
// decimated to 33 or 17 when that stays well inside the level's geometric error (plains, oceans).
// Outputs Cesium quantized-mesh arrays with oct-encoded per-vertex normals computed from a one
// vertex border, so lighting is continuous across tile edges.
//
// Triangulation: each grid cell is split along the diagonal with the smaller height difference
// (keeps ridges and valleys); interpolateGrid() reproduces exactly the same surface for CPU height
// queries (aircraft ground heights, drone clearance, window.__terrain.sampleHeight).

const D2R = Math.PI / 180;
const RE = 6371008.8;
const WGS_A = 6378137, WGS_E2 = 6.69437999014e-3, WGS_B = 6356752.314245179;

export const NF = 65; // full-resolution grid
/** Cesium's heightmap estimate for 65-sample tiles, 2 root tiles */
export const LEVEL0_ERR = (WGS_A * 2 * Math.PI * 0.25) / (65 * 2);
export const levelError = L => LEVEL0_ERR / 2 ** L;

/** tile rectangle in degrees (GeographicTilingScheme, 2 x 1 root tiles; y counts from the north) */
export function tileRect(x, y, L) {
  const d = 180 / 2 ** L;
  const west = -180 + x * d, north = 90 - y * d;
  return { west, south: north - d, east: west + d, north, d };
}

/**
 * hb: Float32Array (NF+2)^2 scene heights incl. a 1 vertex border (row-major from the south-west
 * border corner), rect: tileRect(); tol: max extra error (m) allowed by decimation (0 = never).
 * Returns transferable arrays for a Cesium QuantizedMeshTerrainData.
 */
export function buildMesh(hb, rect, tol, forceStep = 0) {
  const W = NF + 2;
  const dLon = rect.d / (NF - 1), dLat = rect.d / (NF - 1);
  const dN = dLat * D2R * RE;

  // ---- decimation: largest step whose extra error stays below tol
  let s = forceStep || 1;
  if (!forceStep && tol > 0) {
    for (const cand of [4, 2]) {
      if (gridError(hb, W, cand) <= tol) { s = cand; break; }
    }
  }
  const N = (NF - 1) / s + 1, nv = N * N;

  const heights = new Float32Array(nv);
  let minH = Infinity, maxH = -Infinity;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const h = hb[(j * s + 1) * W + (i * s + 1)];
    heights[j * N + i] = h;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  const range = maxH - minH;

  const verts = new Uint16Array(nv * 3);
  const nrm = new Uint8Array(nv * 2);
  let ax0 = Infinity, ay0 = Infinity, az0 = Infinity, ax1 = -Infinity, ay1 = -Infinity, az1 = -Infinity;
  const pos = new Float64Array(nv * 3);
  for (let j = 0; j < N; j++) {
    const jf = j * s, lat = rect.south + jf * dLat;
    const phi = lat * D2R, sp = Math.sin(phi), cp = Math.cos(phi);
    const dE = dLon * D2R * RE * Math.max(0.01, cp);
    const vq = Math.round((j / (N - 1)) * 32767);
    const nRad = WGS_A / Math.sqrt(1 - WGS_E2 * sp * sp);
    for (let i = 0; i < N; i++) {
      const k = j * N + i, ifull = i * s;
      const lon = rect.west + ifull * dLon, lam = lon * D2R, sl = Math.sin(lam), cl = Math.cos(lam);
      const h = heights[k];
      verts[k] = Math.round((i / (N - 1)) * 32767);
      verts[nv + k] = vq;
      verts[2 * nv + k] = range > 0 ? Math.round(((h - minH) / range) * 32767) : 0;
      // normal from full-resolution central differences (border makes edges seamless)
      const c = (jf + 1) * W + (ifull + 1);
      const gx = (hb[c + 1] - hb[c - 1]) / (2 * dE), gy = (hb[c + W] - hb[c - W]) / (2 * dN);
      let ne = -gx, nn = -gy, nu = 1;
      const il = 1 / Math.sqrt(ne * ne + nn * nn + 1);
      ne *= il; nn *= il; nu *= il;
      // ENU -> ECEF
      const nx = -sl * ne - sp * cl * nn + cp * cl * nu;
      const ny = cl * ne - sp * sl * nn + cp * sl * nu;
      const nz = cp * nn + sp * nu;
      octEncode(nx, ny, nz, nrm, k * 2);
      // ECEF position (bounding volumes)
      const r = (nRad + h) * cp;
      const X = r * cl, Y = r * sl, Z = (nRad * (1 - WGS_E2) + h) * sp;
      pos[k * 3] = X; pos[k * 3 + 1] = Y; pos[k * 3 + 2] = Z;
      if (X < ax0) ax0 = X; if (X > ax1) ax1 = X;
      if (Y < ay0) ay0 = Y; if (Y > ay1) ay1 = Y;
      if (Z < az0) az0 = Z; if (Z > az1) az1 = Z;
    }
  }

  // ---- indices (adaptive diagonal, counter-clockwise seen from above)
  const idx = new Uint16Array((N - 1) * (N - 1) * 6);
  let p = 0;
  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) {
    const a = j * N + i, b = a + 1, d = a + N, c = d + 1;
    if (Math.abs(heights[a] - heights[c]) <= Math.abs(heights[b] - heights[d])) {
      idx[p++] = a; idx[p++] = b; idx[p++] = c;
      idx[p++] = a; idx[p++] = c; idx[p++] = d;
    } else {
      idx[p++] = a; idx[p++] = b; idx[p++] = d;
      idx[p++] = b; idx[p++] = c; idx[p++] = d;
    }
  }

  // ---- bounding sphere (box centre, max distance) and horizon occlusion point
  const cx = (ax0 + ax1) / 2, cy = (ay0 + ay1) / 2, cz = (az0 + az1) / 2;
  let r2 = 0;
  for (let k = 0; k < nv; k++) {
    const dx = pos[k * 3] - cx, dy = pos[k * 3 + 1] - cy, dz = pos[k * 3 + 2] - cz;
    const q = dx * dx + dy * dy + dz * dz;
    if (q > r2) r2 = q;
  }
  const hop = horizonPoint(cx, cy, cz, pos, nv, minH);
  return { N, heights, verts, idx, nrm, minH, maxH, bs: [cx, cy, cz, Math.sqrt(r2)], hop };
}

/** max |full-res height - decimated mesh height| over the omitted vertices (step s) */
function gridError(hb, W, s) {
  let err = 0;
  const n = (NF - 1) / s;
  for (let J = 0; J < n; J++) for (let I = 0; I < n; I++) {
    const h00 = hb[(J * s + 1) * W + I * s + 1], h10 = hb[(J * s + 1) * W + (I + 1) * s + 1];
    const h01 = hb[((J + 1) * s + 1) * W + I * s + 1], h11 = hb[((J + 1) * s + 1) * W + (I + 1) * s + 1];
    const ac = Math.abs(h00 - h11) <= Math.abs(h10 - h01);
    for (let jj = 0; jj <= s; jj++) for (let ii = 0; ii <= s; ii++) {
      if ((ii === 0 || ii === s) && (jj === 0 || jj === s)) continue;
      const u = ii / s, v = jj / s;
      const m = triInterp(h00, h10, h11, h01, u, v, ac);
      const e = Math.abs(hb[(J * s + jj + 1) * W + I * s + ii + 1] - m);
      if (e > err) err = e;
    }
  }
  return err;
}

/** height on the cell's two triangles; ac = split along the 00-11 diagonal */
export function triInterp(h00, h10, h11, h01, u, v, ac) {
  if (ac) return u >= v ? h00 + u * (h10 - h00) + v * (h11 - h10) : h00 + u * (h11 - h01) + v * (h01 - h00);
  return u + v <= 1 ? h00 + u * (h10 - h00) + v * (h01 - h00) : h11 + (1 - u) * (h01 - h11) + (1 - v) * (h10 - h11);
}

/** height of a tile grid (heights N x N from the south-west corner) at (lat, lon), same surface as the mesh */
export function interpolateGrid(g, lat, lon) {
  const N = g.N, h = g.h;
  let fi = ((lon - g.west) / g.d) * (N - 1), fj = ((lat - g.south) / g.d) * (N - 1);
  fi = fi < 0 ? 0 : fi > N - 1 ? N - 1 : fi;
  fj = fj < 0 ? 0 : fj > N - 1 ? N - 1 : fj;
  let i = Math.floor(fi), j = Math.floor(fj);
  if (i > N - 2) i = N - 2;
  if (j > N - 2) j = N - 2;
  const u = fi - i, v = fj - j, a = j * N + i;
  const h00 = h[a], h10 = h[a + 1], h01 = h[a + N], h11 = h[a + N + 1];
  return triInterp(h00, h10, h11, h01, u, v, Math.abs(h00 - h11) <= Math.abs(h10 - h01));
}

function octEncode(x, y, z, out, o) {
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  let ox = x / l1, oy = y / l1;
  if (z < 0) {
    const tx = ox, ty = oy;
    ox = (1 - Math.abs(ty)) * (tx < 0 ? -1 : 1);
    oy = (1 - Math.abs(tx)) * (ty < 0 ? -1 : 1);
  }
  out[o] = Math.round((Math.max(-1, Math.min(1, ox)) * 0.5 + 0.5) * 255);
  out[o + 1] = Math.round((Math.max(-1, Math.min(1, oy)) * 0.5 + 0.5) * 255);
}

/** Cesium EllipsoidalOccluder.computeHorizonCullingPointPossiblyUnderEllipsoid (WGS84) */
function horizonPoint(cx, cy, cz, pos, nv, minH) {
  let rx = WGS_A, ry = WGS_A, rz = WGS_B;
  if (minH < 0 && WGS_B > -minH) { rx += minH; ry += minH; rz += minH; }
  // scaled-space direction to the sphere centre
  let dx = cx / rx, dy = cy / ry, dz = cz / rz;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(dl > 0)) return null;
  dx /= dl; dy /= dl; dz /= dl;
  let best = 0;
  for (let k = 0; k < nv; k++) {
    const px = pos[k * 3] / rx, py = pos[k * 3 + 1] / ry, pz = pos[k * 3 + 2] / rz;
    let m2 = px * px + py * py + pz * pz;
    let m = Math.sqrt(m2);
    const ux = px / m, uy = py / m, uz = pz / m;
    m2 = Math.max(1, m2); m = Math.max(1, m);
    const cosA = ux * dx + uy * dy + uz * dz;
    const cxx = uy * dz - uz * dy, cyy = uz * dx - ux * dz, czz = ux * dy - uy * dx;
    const sinA = Math.sqrt(cxx * cxx + cyy * cyy + czz * czz);
    const cosB = 1 / m, sinB = Math.sqrt(m2 - 1) * cosB;
    const mag = 1 / (cosA * cosB - sinA * sinB);
    if (mag < 0) return null;
    if (mag > best) best = mag;
  }
  if (!(best > 0) || !Number.isFinite(best)) return null;
  return [dx * best, dy * best, dz * best];
}
