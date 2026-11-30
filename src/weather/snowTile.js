// Snow-cover tile painter (shared by the worker and the main-thread fallback).
// Input: the satellite tile's pixels (or null) and the tile address; output: white snow with an alpha
// mask that follows the ground: full on open fields / grass / roofs, a little thinner on forest,
// greyer on roads, none on water, gently broken up by world-anchored noise (drifts, melt patches).
// The ground class is smoothed over a few pixels so the result reads as snow lying on the land
// rather than per-pixel speckle.

function h2(x, y, s) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(s | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vn(x, y, s) {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = h2(ix, iy, s), b = h2(ix + 1, iy, s), c = h2(ix, iy + 1, s), d = h2(ix + 1, iy + 1, s);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}
const sm = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

const HALF = 20037508.342789244; // WebMercator half extent (m)
const N = 256;

/** dst: RGBA Uint8ClampedArray(256*256*4); px: source RGBA or null; cover 0..1 */
export function paintSnow(dst, px, x, y, level, cover) {
  const n = 1 << level, span = (2 * HALF) / n, pxM = span / N;
  const x0 = -HALF + x * span, y0 = HALF - y * span;
  // ground class -> how much snow stays visible (1 open land / roofs .. 0 water)
  const k = new Float32Array(N * N), lum = new Float32Array(N * N);
  for (let i = 0, p = 0; i < N * N; i++, p += 4) {
    if (!px) { k[i] = 1; lum[i] = 0.55; continue; }
    const R = px[p], G = px[p + 1], B = px[p + 2];
    const L = (0.3 * R + 0.59 * G + 0.11 * B) / 255;
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    let c = 1;
    if (B > R + 6 && B >= G - 8 && L < 0.45) c = 0; // water
    else if (L < 0.06) c = 0.35; // deep shadow
    else if (G > R + 5 && G >= B && L < 0.28) c = 0.72; // forest: snow on the canopy, dark trunks
    else if (mx - mn < 14 && L < 0.32) c = 0.6; // asphalt: slushy, partly cleared
    k[i] = c; lum[i] = L;
  }
  // smooth the class (two box passes, radius 3 px) so it follows land use, not pixel noise
  const tmp = new Float32Array(N * N), R = 3;
  for (let pass = 0; pass < 2; pass++) {
    for (let r = 0; r < N; r++) {
      let acc = 0;
      for (let c = -R; c <= R; c++) acc += k[r * N + Math.min(N - 1, Math.max(0, c))];
      for (let c = 0; c < N; c++) {
        tmp[r * N + c] = acc / (2 * R + 1);
        acc += k[r * N + Math.min(N - 1, c + R + 1)] - k[r * N + Math.max(0, c - R)];
      }
    }
    for (let c = 0; c < N; c++) {
      let acc = 0;
      for (let r = -R; r <= R; r++) acc += tmp[Math.min(N - 1, Math.max(0, r)) * N + c];
      for (let r = 0; r < N; r++) {
        k[r * N + c] = acc / (2 * R + 1);
        acc += tmp[Math.min(N - 1, r + R + 1) * N + c] - tmp[Math.max(0, r - R) * N + c];
      }
    }
  }
  // noise octaves from ~1.5 km down to ~8 px (never finer than 2 m), evaluated on a 65 x 65 grid
  // (every 4 px) and interpolated: the same look at ~1/15 of the cost
  const scales = [1500, 520, 180, 60, 20, 7, 2.5].filter(s => s > pxM * 8);
  const G = 64, gs = N / G, grid = new Float32Array((G + 1) * (G + 1));
  for (let gy = 0; gy <= G; gy++) {
    const my = y0 - gy * gs * pxM;
    for (let gx = 0; gx <= G; gx++) {
      const mx = x0 + gx * gs * pxM;
      let f = 0, amp = 0.5, norm = 0;
      for (let o = 0; o < scales.length; o++) { f += amp * vn(mx / scales[o], my / scales[o], 17 + o); norm += amp; amp *= 0.55; }
      grid[gy * (G + 1) + gx] = norm ? f / norm : 0.5;
    }
  }
  const c01 = Math.min(1, cover);
  const thr = 0.62 - 0.6 * c01; // full cover: only rare melt holes
  for (let r = 0, i = 0, p = 0; r < N; r++) {
    const fy = (r + 0.5) / gs, gy = Math.min(G - 1, fy | 0), ty = fy - gy;
    for (let c = 0; c < N; c++, i++, p += 4) {
      const fx = (c + 0.5) / gs, gx = Math.min(G - 1, fx | 0), tx = fx - gx;
      const q = gy * (G + 1) + gx;
      const f = (grid[q] * (1 - tx) + grid[q + 1] * tx) * (1 - ty) + (grid[q + G + 1] * (1 - tx) + grid[q + G + 2] * tx) * ty;
      const m = sm(thr - 0.08, thr + 0.1, f) * k[i];
      // snow keeps a hint of the ground texture (furrows, hedges, tracks); slightly blue in shade
      const s = 0.86 + 0.16 * lum[i];
      dst[p] = Math.min(255, 236 * s); dst[p + 1] = Math.min(255, 241 * s); dst[p + 2] = Math.min(255, 250 * s);
      dst[p + 3] = Math.round(245 * m);
    }
  }
}
