// Tileable cloud noise, generated once (in a worker) for the volumetric clouds:
//   shape   S^3 RGBA8  r: Perlin-Worley (cauliflower base shape), g/b/a: Worley fbm at 3 frequencies
//   detail  D^3 RGBA8  r/g/b: Worley fbm at increasing frequency (edge erosion), a: Perlin fbm
//   weather W^2 RGBA8  r: Perlin fbm (cloud fields), g: Worley cells (convective towers),
//                      b: Perlin-Worley (individual cumulus), a: anisotropic fbm (cirrus / fog banks)
// Every 2D channel is histogram-equalised, so "noise > 1 - cover" covers exactly `cover` of the area.
// Pure functions of their arguments: also runs on the main thread if workers are unavailable.

function hash(x, y, z, seed) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const mod = (a, n) => ((a % n) + n) % n;
const fade = t => t * t * t * (t * (t * 6 - 15) + 10);

// gradient table for 3D Perlin noise (12 edge directions)
const G3 = [[1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0], [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1], [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]];

/** periodic 3D Perlin noise in [-1, 1]-ish, period p (lattice cells; py / pz default to p) */
function perlin3(x, y, z, p, seed, py = p, pz = p) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const u = fade(fx), v = fade(fy), w = fade(fz);
  let r = 0;
  for (let c = 0; c < 8; c++) {
    const dx = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1;
    const g = G3[(hash(mod(ix + dx, p), mod(iy + dy, py), mod(iz + dz, pz), seed) * 12) | 0];
    const dot = g[0] * (fx - dx) + g[1] * (fy - dy) + g[2] * (fz - dz);
    r += dot * (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w);
  }
  return r;
}
function perlin2(x, y, p, seed) { return perlin3(x, y, 0.5, p, seed); }

/** feature points for a periodic Worley grid of n^3 cells */
function points3(n, seed) {
  const pts = new Float32Array(n * n * n * 3);
  for (let z = 0, i = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++, i += 3) {
    pts[i] = x + hash(x, y, z, seed); pts[i + 1] = y + hash(x, y, z, seed + 1); pts[i + 2] = z + hash(x, y, z, seed + 2);
  }
  return pts;
}
/** 1 - F1 (distance to the nearest feature point, cell units), periodic; x,y,z in cell units */
function worley3(x, y, z, n, pts) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let best = 9;
  for (let dz = -1; dz <= 1; dz++) {
    const cz = iz + dz, wz = mod(cz, n), oz = cz - wz;
    for (let dy = -1; dy <= 1; dy++) {
      const cy = iy + dy, wy = mod(cy, n), oy = cy - wy;
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ix + dx, wx = mod(cx, n), ox = cx - wx;
        const k = ((wz * n + wy) * n + wx) * 3;
        const ex = pts[k] + ox - x, ey = pts[k + 1] + oy - y, ez = pts[k + 2] + oz - z;
        const d = ex * ex + ey * ey + ez * ez;
        if (d < best) best = d;
      }
    }
  }
  return 1 - Math.min(1, Math.sqrt(best));
}
function points2(n, seed) {
  const pts = new Float32Array(n * n * 2);
  for (let y = 0, i = 0; y < n; y++) for (let x = 0; x < n; x++, i += 2) { pts[i] = x + hash(x, y, 7, seed); pts[i + 1] = y + hash(x, y, 7, seed + 1); }
  return pts;
}
function worley2(x, y, n, pts) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let best = 9;
  for (let dy = -1; dy <= 1; dy++) {
    const cy = iy + dy, wy = mod(cy, n), oy = cy - wy;
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx, wx = mod(cx, n), ox = cx - wx;
      const k = (wy * n + wx) * 2;
      const ex = pts[k] + ox - x, ey = pts[k + 1] + oy - y;
      const d = ex * ex + ey * ey;
      if (d < best) best = d;
    }
  }
  return 1 - Math.min(1, Math.sqrt(best));
}

const remap = (v, a, b, c, d) => c + ((v - a) / (b - a)) * (d - c);
const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

/** histogram-equalise a Float32Array in place into [0, 1] (256-bin CDF, linear inside a bin) */
function equalise(a) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < a.length; i++) { const v = a[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const B = 1024, hist = new Float64Array(B + 1), span = hi - lo || 1;
  for (let i = 0; i < a.length; i++) hist[Math.min(B - 1, ((a[i] - lo) / span * B) | 0)]++;
  const cdf = new Float64Array(B + 1);
  for (let i = 0, s = 0; i < B; i++) { cdf[i] = s / a.length; s += hist[i]; cdf[i + 1] = s / a.length; }
  for (let i = 0; i < a.length; i++) {
    const f = (a[i] - lo) / span * B, b = Math.min(B - 1, f | 0), t = f - b;
    a[i] = cdf[b] + (cdf[b + 1] - cdf[b]) * t;
  }
  return a;
}

export function makeShape(S = 128, seed = 11) {
  const out = new Uint8Array(S * S * S * 4);
  const W = [4, 8, 16, 32].map((n, i) => ({ n, pts: points3(n, seed + 10 * i) }));
  const pw = new Float32Array(S * S * S);
  for (let z = 0, i = 0; z < S; z++) for (let y = 0; y < S; y++) for (let x = 0; x < S; x++, i++) {
    const u = x / S, v = y / S, w = z / S;
    // Perlin fbm (period 4) dilated by Worley -> billowy "cauliflower" lumps
    let p = 0, amp = 1, f = 4, norm = 0;
    for (let o = 0; o < 4; o++) { p += amp * perlin3(u * f, v * f, w * f, f, seed + 100 + o); norm += amp; amp *= 0.5; f *= 2; }
    p = clamp01(p / norm * 0.9 + 0.5);
    const w4 = worley3(u * 4, v * 4, w * 4, 4, W[0].pts), w8 = worley3(u * 8, v * 8, w * 8, 8, W[1].pts);
    const w16 = worley3(u * 16, v * 16, w * 16, 16, W[2].pts), w32 = worley3(u * 32, v * 32, w * 32, 32, W[3].pts);
    const wf = w4 * 0.625 + w8 * 0.25 + w16 * 0.125;
    pw[i] = remap(p, 0, 1, wf, 1);
    const k = i * 4;
    out[k + 1] = Math.round(255 * clamp01(wf));
    out[k + 2] = Math.round(255 * clamp01(w8 * 0.625 + w16 * 0.25 + w32 * 0.125));
    out[k + 3] = Math.round(255 * clamp01(w16 * 0.625 + w32 * 0.375));
  }
  equalise(pw);
  for (let i = 0; i < pw.length; i++) out[i * 4] = Math.round(255 * pw[i]);
  return out;
}

export function makeDetail(D = 32, seed = 77) {
  const out = new Uint8Array(D * D * D * 4);
  const W = [2, 4, 8, 16].map((n, i) => points3(n, seed + 10 * i));
  for (let z = 0, i = 0; z < D; z++) for (let y = 0; y < D; y++) for (let x = 0; x < D; x++, i++) {
    const u = x / D, v = y / D, w = z / D;
    const a = worley3(u * 2, v * 2, w * 2, 2, W[0]), b = worley3(u * 4, v * 4, w * 4, 4, W[1]);
    const c = worley3(u * 8, v * 8, w * 8, 8, W[2]), d = worley3(u * 16, v * 16, w * 16, 16, W[3]);
    let p = 0, amp = 1, f = 4, norm = 0;
    for (let o = 0; o < 3; o++) { p += amp * perlin3(u * f, v * f, w * f, f, seed + 50 + o); norm += amp; amp *= 0.5; f *= 2; }
    const k = i * 4;
    out[k] = Math.round(255 * clamp01(a * 0.625 + b * 0.25 + c * 0.125));
    out[k + 1] = Math.round(255 * clamp01(b * 0.625 + c * 0.25 + d * 0.125));
    out[k + 2] = Math.round(255 * clamp01(c * 0.75 + d * 0.25));
    out[k + 3] = Math.round(255 * clamp01(p / norm * 0.9 + 0.5));
  }
  return out;
}

export function makeWeather(N = 512, seed = 31) {
  const ch = [0, 1, 2, 3].map(() => new Float32Array(N * N));
  const cells = points2(6, seed + 1), cum = points2(24, seed + 2), cum2 = points2(48, seed + 3);
  for (let y = 0, i = 0; y < N; y++) for (let x = 0; x < N; x++, i++) {
    const u = x / N, v = y / N;
    // r: large cloud fields (fbm, period 3 -> 3 clumps per tile)
    let p = 0, amp = 1, f = 3, norm = 0;
    for (let o = 0; o < 5; o++) { p += amp * perlin2(u * f, v * f, f, seed + o); norm += amp; amp *= 0.5; f *= 2; }
    ch[0][i] = p / norm;
    // g: convective cells - sparse round blobs (Worley) with a ragged edge
    const wc = worley2(u * 6, v * 6, 6, cells);
    ch[1][i] = wc + 0.12 * perlin2(u * 24, v * 24, 24, seed + 9);
    // b: individual cumulus heaps (Perlin-Worley, period 24 -> clouds ~1/24 of a tile apart)
    let q = 0; amp = 1; f = 24; norm = 0;
    for (let o = 0; o < 3; o++) { q += amp * perlin2(u * f, v * f, f, seed + 20 + o); norm += amp; amp *= 0.5; f *= 2; }
    q = clamp01(q / norm * 0.9 + 0.5);
    const wq = worley2(u * 24, v * 24, 24, cum) * 0.7 + worley2(u * 48, v * 48, 48, cum2) * 0.3;
    ch[2][i] = remap(q, 0, 1, wq, 1) * 0.75 + 0.25 * (p / norm + 0.5);
    // a: streaky fbm (stretched 1:6 along x) for cirrus and fog banks
    let s = 0; amp = 1; norm = 0;
    for (let o = 0; o < 5; o++) { const fx = 2 << o, fy = 12 << o; s += amp * perlin3(u * fx, v * fy, 0.5, fx, seed + 40 + o, fy, 1); norm += amp; amp *= 0.55; }
    ch[3][i] = s / norm;
  }
  const out = new Uint8Array(N * N * 4);
  for (let c = 0; c < 4; c++) { equalise(ch[c]); for (let i = 0; i < N * N; i++) out[i * 4 + c] = Math.round(255 * ch[c][i]); }
  return out;
}
