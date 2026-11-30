// City tile geometry (runs in the worker): OpenMapTiles `building` features of one z14 tile ->
// one packed, interleaved vertex buffer + index buffer in the tile's local east-north-up frame.
//
//   * rings are clipped to the exact tile square (MVT tiles carry a buffer: without clipping every
//     building on a tile edge would be drawn twice and z-fight)
//   * positions are exact (WGS84 -> ECEF -> ENU of the tile centre); the shader folds the earth
//     curvature into z and adds the per-building ground height (separate dynamic buffer)
//   * unknown heights (OpenMapTiles' default render_height 5) are inferred from the local built-up
//     density, the footprint size and nearby mapped heights, with a regional prior
//   * per building: a facade style, floor height, window-bay grid (an integer number of bays per
//     facade, so windows never get cut at corners), wall / roof colours, hipped / gabled roofs on
//     small houses, rooftop plant boxes on bigger flat roofs
//   * buildings are emitted largest first; `prefix` holds the index count of every size class so
//     distant tiles draw only a prefix of the index buffer (the shader fades the cut-off sizes)
//
// Vertex layout (20 bytes, interleaved; per-building values live in a small float texture):
//   0  int16 x4   x, y, z (0.05 m; z above the building bottom), u (window-bay coordinate x 32)
//   8  int8  x4   normal xyz (x127), spare
//   12 uint8 x4   colour rgb, seed
//   16 uint16     building index (texel of the tile's data texture: ground, sink, height, radius + zone)
//   18 uint8 x2   style | variant << 4, floor height (x20)
// Indices are 16 bit, relative to their chunk (<= 65535 vertices per chunk; chunks in draw order).
import earcut from "earcut";
import { STRIDE, Q, UQ, SIZES, tileCenter } from "./tiles.js";

export { SIZES, STRIDE };

export const STYLE = { plain: 0, house: 1, resid: 2, office: 3, glass: 4, industrial: 5, historic: 6, roof: 7 };

const D2R = Math.PI / 180;
const WA = 6378137.0, WE2 = 6.69437999014e-3;

// ------------------------------------------------------------------ tile frame
function ecef(latR, lonR, out) {
  const s = Math.sin(latR), c = Math.cos(latR);
  const N = WA / Math.sqrt(1 - WE2 * s * s);
  out[0] = N * c * Math.cos(lonR); out[1] = N * c * Math.sin(lonR); out[2] = N * (1 - WE2) * s;
  return out;
}

/** projector: MVT tile pixel -> [east, north] metres in the ENU frame of the tile centre */
function projector(z, x, y, extent) {
  const n = 2 ** z, c = tileCenter(z, x, y);
  const la = c.lat * D2R, lo = c.lon * D2R;
  const O = ecef(la, lo, [0, 0, 0]);
  const sl = Math.sin(la), cl = Math.cos(la), so = Math.sin(lo), co = Math.cos(lo);
  const E = [-so, co, 0], Nn = [-sl * co, -sl * so, cl];
  const P = [0, 0, 0];
  return (px, py) => {
    const lon = ((x + px / extent) / n) * 2 * Math.PI - Math.PI;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + py / extent)) / n)));
    ecef(lat, lon, P);
    const dx = P[0] - O[0], dy = P[1] - O[1], dz = P[2] - O[2];
    return [dx * E[0] + dy * E[1] + dz * E[2], dx * Nn[0] + dy * Nn[1] + dz * Nn[2]];
  };
}

// ------------------------------------------------------------------ polygon helpers
/** Sutherland-Hodgman clip of a flat ring [x0,y0,...] to the square [0, ext] */
function clipRing(r, ext) {
  let pts = r;
  for (let e = 0; e < 4; e++) {
    const out = [];
    const n = pts.length;
    if (n < 6) return null;
    const inside = (x, y) => (e === 0 ? x >= 0 : e === 1 ? x <= ext : e === 2 ? y >= 0 : y <= ext);
    const cut = (ax, ay, bx, by) => {
      let t;
      if (e === 0) t = (0 - ax) / (bx - ax); else if (e === 1) t = (ext - ax) / (bx - ax);
      else if (e === 2) t = (0 - ay) / (by - ay); else t = (ext - ay) / (by - ay);
      return [ax + (bx - ax) * t, ay + (by - ay) * t];
    };
    let px = pts[n - 2], py = pts[n - 1], pin = inside(px, py);
    for (let i = 0; i < n; i += 2) {
      const cx = pts[i], cy = pts[i + 1], cin = inside(cx, cy);
      if (cin) {
        if (!pin) out.push(...cut(px, py, cx, cy));
        out.push(cx, cy);
      } else if (pin) out.push(...cut(px, py, cx, cy));
      px = cx; py = cy; pin = cin;
    }
    pts = out;
  }
  return pts.length >= 6 ? pts : null;
}

function signedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return a / 2;
}

/** dedupe close points, drop collinear / spike vertices; [[x,y],...] or null */
function cleanRing(p, minSeg) {
  const out = [];
  for (const q of p) {
    if (out.length && Math.hypot(out[out.length - 1][0] - q[0], out[out.length - 1][1] - q[1]) < minSeg) continue;
    out.push(q);
  }
  while (out.length > 3 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < minSeg) out.pop();
  for (let pass = 0; pass < 2 && out.length > 3; pass++) {
    for (let i = 0; i < out.length && out.length > 3;) {
      const a = out[(i - 1 + out.length) % out.length], b = out[i], c = out[(i + 1) % out.length];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
      const lu = Math.hypot(ux, uy) || 1, lv = Math.hypot(vx, vy) || 1;
      const cross = (ux * vy - uy * vx) / (lu * lv), dot = (ux * vx + uy * vy) / (lu * lv);
      // nearly straight (< ~3 deg) or a spike: remove the middle vertex
      if ((Math.abs(cross) < 0.05 && dot > 0) || dot < -0.97) out.splice(i, 1); else i++;
    }
  }
  return out.length >= 3 ? out : null;
}

function pointInRings(x, y, rings) {
  let inside = false;
  for (const poly of rings) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** minimum-area rectangle aligned with one of the ring's edges (long axis = u) */
function obb(ring) {
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.8) continue;
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of ring) { const u = x * ca + y * sa, v = -x * sa + y * ca; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { ca, sa, u0, u1, v0, v1, area };
  }
  if (!best) return null;
  if (best.v1 - best.v0 > best.u1 - best.u0) { // rotate so u is the long axis
    const { ca, sa, u0, u1, v0, v1, area } = best;
    best = { ca: -sa, sa: ca, u0: v0, u1: v1, v0: -u1, v1: -u0, area };
  }
  const uc = (best.u0 + best.u1) / 2, vc = (best.v0 + best.v1) / 2;
  best.ox = uc * best.ca - vc * best.sa; best.oy = uc * best.sa + vc * best.ca;
  best.L = best.u1 - best.u0; best.W = best.v1 - best.v0;
  best.toW = (u, v) => [best.ox + u * best.ca - v * best.sa, best.oy + u * best.sa + v * best.ca];
  return best;
}

// ------------------------------------------------------------------ deterministic noise
function hash32(a, b) {
  let h = Math.imul((a | 0) ^ 0x27d4eb2d, 0x165667b1) ^ Math.imul((b | 0) + 0x3c6ef372, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 13; h = Math.imul(h, 0x27d4eb2f); h ^= h >>> 16;
  return h >>> 0;
}
function rng(seed) {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// ------------------------------------------------------------------ regional look
// Palettes are byte colours. walls: [weight, rgb]; roofs for pitched / flat roofs; glass tint.
const W = (w, r, g, b) => [w, [r, g, b]];
const REGIONS = {
  uk: { // London stock / red brick, Portland stone, stucco; slate and tile roofs, pale flat roofs
    walls: [W(5, 176, 162, 136), W(3, 150, 116, 100), W(4, 214, 208, 194), W(3, 226, 222, 212), W(2, 170, 168, 162), W(2, 136, 108, 96), W(1, 196, 184, 164)],
    pitched: [W(5, 112, 114, 120), W(3, 146, 104, 88), W(2, 130, 126, 122)], flat: [W(4, 176, 174, 166), W(3, 150, 150, 146), W(2, 196, 192, 182), W(2, 128, 130, 132), W(1, 126, 142, 104)],
    floors: [1.6, 3.6], historic: 0.35,
  },
  europe: {
    walls: [W(4, 226, 216, 192), W(3, 212, 194, 160), W(3, 236, 232, 222), W(2, 198, 178, 150), W(2, 200, 196, 186), W(1, 170, 128, 104)],
    pitched: [W(6, 164, 96, 72), W(3, 136, 86, 70), W(2, 108, 108, 114)], flat: [W(4, 170, 168, 160), W(2, 140, 140, 136), W(1, 126, 142, 104)],
    floors: [1.8, 4.5], historic: 0.3,
  },
  na: {
    walls: [W(3, 160, 110, 92), W(3, 200, 188, 166), W(3, 216, 212, 202), W(2, 150, 144, 136), W(2, 186, 166, 142), W(1, 128, 96, 82)],
    pitched: [W(4, 110, 106, 104), W(3, 128, 116, 104), W(2, 88, 90, 96)], flat: [W(3, 160, 160, 156), W(3, 184, 182, 176), W(2, 124, 126, 128)],
    floors: [1.2, 3.0], historic: 0.12,
  },
  latam: {
    walls: [W(4, 230, 226, 214), W(3, 214, 206, 188), W(2, 196, 192, 186), W(2, 222, 206, 176), W(1, 196, 174, 156), W(1, 186, 198, 200)],
    pitched: [W(5, 172, 104, 78), W(2, 146, 96, 78), W(2, 130, 128, 124)], flat: [W(4, 172, 170, 164), W(2, 146, 144, 138), W(1, 190, 184, 174)],
    floors: [1.6, 4.2], historic: 0.05,
  },
  mideast: {
    walls: [W(5, 226, 214, 188), W(3, 236, 230, 218), W(3, 212, 194, 164), W(2, 198, 190, 176), W(1, 240, 240, 236)],
    pitched: [W(3, 172, 128, 100), W(2, 156, 152, 144)], flat: [W(4, 210, 202, 184), W(3, 192, 186, 172), W(1, 170, 164, 154)],
    floors: [1.3, 3.2], historic: 0.03,
  },
  southasia: {
    walls: [W(4, 212, 206, 192), W(3, 190, 186, 176), W(2, 218, 202, 172), W(2, 200, 178, 166), W(1, 184, 196, 182), W(1, 222, 212, 160), W(2, 168, 166, 160)],
    pitched: [W(3, 152, 104, 84), W(2, 128, 128, 126)], flat: [W(4, 166, 162, 154), W(3, 140, 138, 132), W(1, 110, 136, 162), W(2, 182, 176, 164)],
    floors: [2.0, 6.5], historic: 0.05,
  },
  eastasia: {
    walls: [W(4, 222, 220, 214), W(3, 200, 198, 192), W(2, 210, 202, 186), W(2, 178, 176, 170), W(1, 230, 226, 212), W(1, 164, 156, 148)],
    pitched: [W(4, 98, 102, 112), W(2, 86, 98, 116), W(2, 128, 120, 110)], flat: [W(4, 172, 172, 170), W(3, 146, 148, 150), W(1, 120, 138, 120)],
    floors: [1.8, 4.2], historic: 0.03,
  },
  default: {
    walls: [W(4, 210, 204, 192), W(3, 192, 188, 180), W(2, 226, 222, 212), W(2, 180, 166, 148)],
    pitched: [W(3, 156, 102, 80), W(3, 114, 114, 118)], flat: [W(3, 164, 162, 156), W(2, 136, 136, 134)],
    floors: [1.5, 3.8], historic: 0.1,
  },
};
const GLASS_WALLS = [[160, 178, 192], [136, 160, 180], [112, 132, 146], [176, 184, 186], [130, 156, 152], [196, 200, 202], [128, 118, 108]];

export function regionOf(lat, lon) {
  if (lat > 49.8 && lat < 61 && lon > -11 && lon < 2) return "uk";
  if (lat > 34 && lat < 72 && lon > -11 && lon < 45) return "europe";
  if (lat > 14 && lat < 72 && lon > -170 && lon < -50) return "na";
  if (lat > -56 && lat <= 14 && lon > -120 && lon < -30) return "latam";
  if (lat > 12 && lat < 42 && lon >= 25 && lon < 63) return "mideast";
  if (lat > 5 && lat < 37 && lon >= 63 && lon < 93) return "southasia";
  if (lat > 18 && lat < 47 && lon >= 100 && lon < 146) return "eastasia";
  return "default";
}

function wpick(r, list) {
  let tot = 0;
  for (const [w] of list) tot += w;
  let x = r() * tot;
  for (const [w, v] of list) { x -= w; if (x <= 0) return v; }
  return list[list.length - 1][1];
}
const shade = (c, k) => [Math.min(255, Math.round(c[0] * k)), Math.min(255, Math.round(c[1] * k)), Math.min(255, Math.round(c[2] * k))];
const mixc = (a, b, t) => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];

const NAMED = {
  white: [236, 236, 232], grey: [150, 150, 150], gray: [150, 150, 150], silver: [190, 192, 196], black: [60, 60, 62], red: [170, 70, 56],
  brown: [130, 92, 66], light_brown: [176, 140, 104], "yellow-brown": [184, 150, 96], blue: [92, 118, 160], green: [96, 130, 84], yellow: [222, 204, 130],
  beige: [214, 200, 172], darkgrey: [92, 94, 98], darkgray: [92, 94, 98], lightgrey: [204, 204, 202], lightgray: [204, 204, 202], "off white": [232, 228, 216],
  cream: [236, 226, 196], orange: [210, 130, 70], pink: [220, 170, 166], tan: [196, 170, 130], maroon: [120, 50, 44], ivory: [238, 234, 218],
};
function cssBytes(s) {
  if (typeof s !== "string") return null;
  const k = s.trim().toLowerCase();
  if (NAMED[k]) return NAMED[k];
  const m = k.match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split("").map(c => c + c).join("");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// ------------------------------------------------------------------ vertex writer
class Writer {
  constructor(cap = 4096) {
    this.n = 0; this.ni = 0;
    this.allocV(cap); this.idx = new Uint32Array(cap * 2);
  }
  allocV(cap) {
    const buf = new ArrayBuffer(cap * STRIDE);
    if (this.buf) new Uint8Array(buf).set(new Uint8Array(this.buf, 0, this.n * STRIDE));
    this.buf = buf; this.capV = cap;
    this.i16 = new Int16Array(buf); this.i8 = new Int8Array(buf); this.u8 = new Uint8Array(buf);
  }
  /** building constants for the following vertices (bi = building index into the tile's data texture) */
  set(col, seed, style, fh, bi) { this.col = col; this.seed = seed; this.style = style; this.fhq = Math.min(255, Math.round(fh * 20)); this.bi = bi; }
  v(x, y, z, u, nx, ny, nz, col = this.col) {
    if (this.n >= this.capV) this.allocV(this.capV * 2);
    const k = this.n, s = k * 10, b = k * STRIDE;
    const i16 = this.i16, i8 = this.i8, u8 = this.u8;
    i16[s] = clamp16(x * Q); i16[s + 1] = clamp16(y * Q); i16[s + 2] = clamp16(z * Q); i16[s + 3] = clamp16(u * UQ);
    i8[b + 8] = Math.round(nx * 127); i8[b + 9] = Math.round(ny * 127); i8[b + 10] = Math.round(nz * 127); i8[b + 11] = 0;
    u8[b + 12] = col[0]; u8[b + 13] = col[1]; u8[b + 14] = col[2]; u8[b + 15] = this.seed;
    u8[b + 16] = this.bi & 255; u8[b + 17] = this.bi >> 8; u8[b + 18] = this.style; u8[b + 19] = this.fhq;
    return this.n++;
  }
  tri(a, b, c) {
    if (this.ni + 3 > this.idx.length) { const i = new Uint32Array(this.idx.length * 2); i.set(this.idx); this.idx = i; }
    this.idx[this.ni++] = a; this.idx[this.ni++] = b; this.idx[this.ni++] = c;
  }
  /** vertical wall a->b (outward normal on the right of the direction of travel) */
  wall(ax, ay, bx, by, z0, z1, bays, col) {
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    if (!(L > 0.05) || !(z1 > z0 + 0.05)) return;
    const nx = dy / L, ny = -dx / L;
    const a = this.v(ax, ay, z0, 0, nx, ny, 0, col), b = this.v(bx, by, z0, bays, nx, ny, 0, col);
    const c = this.v(bx, by, z1, bays, nx, ny, 0, col), d = this.v(ax, ay, z1, 0, nx, ny, 0, col);
    this.tri(a, b, c); this.tri(a, c, d);
  }
  /** flat cap of rings (outer CCW + holes) from a precomputed earcut triangulation */
  cap(flat, tris, z, col, down) {
    const base = this.n;
    for (let i = 0; i < flat.length; i += 2) this.v(flat[i], flat[i + 1], z, 0, 0, 0, down ? -1 : 1, col);
    for (let k = 0; k < tris.length; k += 3) {
      const a = tris[k], b = tris[k + 1], c = tris[k + 2];
      const ar = (flat[b * 2] - flat[a * 2]) * (flat[c * 2 + 1] - flat[a * 2 + 1]) - (flat[c * 2] - flat[a * 2]) * (flat[b * 2 + 1] - flat[a * 2 + 1]);
      if ((ar > 0) !== !!down) this.tri(base + a, base + b, base + c); else this.tri(base + a, base + c, base + b);
    }
  }
  quad(p0, p1, p2, p3, n, col, u = [0, 0, 0, 0]) {
    const a = this.v(p0[0], p0[1], p0[2], u[0], n[0], n[1], n[2], col), b = this.v(p1[0], p1[1], p1[2], u[1], n[0], n[1], n[2], col);
    const c = this.v(p2[0], p2[1], p2[2], u[2], n[0], n[1], n[2], col), d = this.v(p3[0], p3[1], p3[2], u[3], n[0], n[1], n[2], col);
    this.tri(a, b, c); this.tri(a, c, d);
  }
  triangle(p0, p1, p2, n, col) {
    const a = this.v(p0[0], p0[1], p0[2], 0, n[0], n[1], n[2], col), b = this.v(p1[0], p1[1], p1[2], 0, n[0], n[1], n[2], col), c = this.v(p2[0], p2[1], p2[2], 0, n[0], n[1], n[2], col);
    this.tri(a, b, c);
  }
  /** oriented box (no bottom) */
  box(cx, cy, ca, sa, hu, hv, z0, z1, col, top) {
    const P = (u, v) => [cx + u * ca - v * sa, cy + u * sa + v * ca];
    const c = [P(-hu, -hv), P(hu, -hv), P(hu, hv), P(-hu, hv)];
    for (let k = 0; k < 4; k++) { const a = c[k], b = c[(k + 1) % 4]; this.wall(a[0], a[1], b[0], b[1], z0, z1, 0, col); }
    this.quad([...c[0], z1], [...c[1], z1], [...c[2], z1], [...c[3], z1], [0, 0, 1], top || col);
  }
}
const clamp16 = v => (v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v));

// ------------------------------------------------------------------ main entry
/**
 * layer: decoded MVT building layer; t: { z, x, y }.
 * -> { verts (ArrayBuffer), idx (Uint16Array | Uint32Array), nv, ni, prefix (Uint32Array, SIZES),
 *      meta (Float32Array: lx, ly, x0, y0, x1, y1, H, r per building), ranges (Uint32Array vStart, vEnd),
 *      nb, maxH, half, stats }
 */
export function buildTile(layer, t) {
  const t0 = performance.now();
  const ext = layer.extent || 4096;
  const proj = projector(t.z, t.x, t.y, ext);
  const c = tileCenter(t.z, t.x, t.y);
  const region = REGIONS[regionOf(c.lat, c.lon)];
  // half size of the tile in metres (for the density grid / bounds)
  const half = Math.max(Math.abs(proj(0, 0)[0]), Math.abs(proj(ext, ext)[0]), Math.abs(proj(0, 0)[1]), Math.abs(proj(ext, ext)[1]));

  // ---- 1. features -> cleaned buildings in metres
  const blds = [];
  let hidden = 0;
  for (const f of layer.features) {
    const p = f.props;
    if (p.hide_3d) { hidden++; continue; }
    let H = Number(p.render_height), minH = Math.max(0, Number(p.render_min_height) || 0);
    if (!Number.isFinite(H)) H = 5;
    if (!(H > minH + 0.5)) continue; // inverted / empty parts
    const unknown = H === 5 && minH === 0;
    const colour = cssBytes(p.colour);
    for (const poly of f.polys) {
      const rings = [];
      for (let k = 0; k < poly.length; k++) {
        const cr = clipRing(poly[k], ext);
        if (!cr) { if (k === 0) break; continue; }
        const pts = [];
        for (let i = 0; i < cr.length; i += 2) pts.push(proj(cr[i], cr[i + 1]));
        const ring = cleanRing(pts, 0.35);
        if (!ring) { if (k === 0) break; continue; }
        const a = signedArea(ring);
        if (k === 0) { if (!(Math.abs(a) > 6)) break; if (a < 0) ring.reverse(); } // outer CCW
        else { if (!(Math.abs(a) > 2)) continue; if (a > 0) ring.reverse(); } // holes CW
        rings.push(ring);
      }
      if (!rings.length) continue;
      const outer = rings[0];
      let A = signedArea(outer);
      for (let k = 1; k < rings.length; k++) A += signedArea(rings[k]);
      if (!(A > 6)) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, cx = 0, cy = 0;
      for (const [x, y] of outer) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; cx += x; cy += y; }
      cx /= outer.length; cy /= outer.length;
      blds.push({ rings, A, H, minH, unknown, colour, x0, y0, x1, y1, cx, cy, id: f.id });
    }
  }

  // ---- 2. density grid (built-up coverage + mapped heights) -> inferred heights
  const G = 8, cell = (2 * half) / G;
  const cov = new Float32Array(G * G), known = Array.from({ length: G * G }, () => []);
  const gi = (x, y) => Math.min(G - 1, Math.max(0, Math.floor((x + half) / cell))) + G * Math.min(G - 1, Math.max(0, Math.floor((y + half) / cell)));
  for (const b of blds) {
    const k = gi(b.cx, b.cy);
    cov[k] += b.A;
    if (!b.unknown && b.minH === 0 && b.H >= 3) known[k].push(b.H);
  }
  for (let k = 0; k < G * G; k++) cov[k] /= cell * cell;
  const near = (b) => {
    const i = Math.min(G - 1, Math.max(0, Math.floor((b.cx + half) / cell))), j = Math.min(G - 1, Math.max(0, Math.floor((b.cy + half) / cell)));
    let cs = 0, cn = 0;
    const hs = [];
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const a = i + di, bb = j + dj;
      if (a < 0 || bb < 0 || a >= G || bb >= G) continue;
      const w = di === 0 && dj === 0 ? 2 : 1;
      cs += cov[a + G * bb] * w; cn += w;
      for (const h of known[a + G * bb]) hs.push(h);
    }
    return { cov: cs / cn, hs };
  };
  let inferred = 0;
  for (const b of blds) {
    b.seed = hash32(Math.round(b.cx * 10), Math.round(b.cy * 10)) ^ (t.x * 7919 + t.y * 104729);
    if (!b.unknown) continue;
    inferred++;
    const r = rng(b.seed ^ 0x51ed);
    const { cov: cv, hs } = near(b);
    const dens = smooth(0.1, 0.5, cv);
    let floors = region.floors[0] + (region.floors[1] - region.floors[0]) * dens;
    // footprint: sheds / kiosks stay low; big footprints in dense cores are blocks
    const A = b.A;
    if (A < 40) floors = Math.min(floors, 1.2);
    else if (A < 90) floors = Math.min(floors, 1 + 2.2 * dens);
    else if (A > 2500) floors = dens > 0.5 ? floors * 1.1 : Math.min(floors, 2.2); // sparse + huge: warehouse
    // mapped neighbours (towers excluded): pull toward their median
    if (hs.length >= 4) {
      hs.sort((p, q) => p - q);
      const med = Math.min(45, hs[hs.length >> 1]);
      floors = floors * 0.45 + (med / 3.3) * 0.55;
    }
    floors *= 0.72 + 0.56 * r();
    floors = Math.max(1, Math.min(14, Math.round(floors)));
    b.H = floors * (A > 2500 && dens < 0.5 ? 4.4 : 3.2) + 0.6 + r() * 0.8;
    b.inferred = true;
  }

  // ---- 3. style, palette, ordering
  for (const b of blds) {
    const r = rng(b.seed);
    b.r = r;
    const H = b.H, A = b.A;
    b.req = Math.min(127, Math.sqrt(A / Math.PI));
    b.size = Math.max(H, 1.6 * b.req);
    let style;
    if (A < 22 || H < 2.6) style = STYLE.plain;
    else if (H >= 58 || (H >= 36 && A > 700 && r() < 0.55)) style = r() < 0.78 ? STYLE.glass : STYLE.office;
    else if (A > 2600 && H < 17) style = STYLE.industrial;
    else if (H >= 13) style = r() < region.historic && H < 40 ? STYLE.historic : r() < 0.45 ? STYLE.office : STYLE.resid;
    else if (A < 320 && H <= 11) style = STYLE.house;
    else style = r() < region.historic * 0.6 ? STYLE.historic : STYLE.resid;
    if (b.minH > 0 && H - b.minH < 6 && style !== STYLE.glass) style = STYLE.plain; // podium decks / skybridges
    b.style = style;
  }
  // tall, paper-thin slabs are structures mapped as buildings (observation wheels, masts, screens)
  let dropped = 0;
  for (let i = blds.length - 1; i >= 0; i--) {
    const b = blds[i];
    if (!(b.H > 70) || b.rings.length > 1) continue;
    const o = obb(b.rings[0]);
    if (o && o.W < Math.min(14, 0.07 * b.H) && o.L > 0.8 * b.H) { blds.splice(i, 1); dropped++; }
  }
  // party walls: a wall shared with a neighbour (same two corners, opposite direction) is only
  // visible above the neighbour's roof (terraces, perimeter blocks): no hidden wall geometry, no
  // windows peeking through the seam
  const ekey = (a, b) => `${Math.round(a[0] * 20)},${Math.round(a[1] * 20)},${Math.round(b[0] * 20)},${Math.round(b[1] * 20)}`;
  const emap = new Map();
  for (const b of blds) for (const ring of b.rings) for (let i = 0; i < ring.length; i++) emap.set(ekey(ring[i], ring[(i + 1) % ring.length]), b);
  let party = 0;
  for (const b of blds) {
    b.wallFrom = b.rings.map(ring => {
      let arr = null;
      for (let i = 0; i < ring.length; i++) {
        const nb = emap.get(ekey(ring[(i + 1) % ring.length], ring[i]));
        if (!nb || nb === b || nb.minH > b.minH + 0.5) continue;
        if (!arr) { arr = new Float32Array(ring.length); arr.fill(-1); }
        arr[i] = nb.H; party++;
      }
      return arr;
    });
  }
  blds.sort((a, b) => b.size - a.size);

  // ---- 4. geometry
  const est = blds.reduce((s, b) => s + b.rings.reduce((q, rg) => q + rg.length, 0) * 5 + 16, 0);
  const w = new Writer(Math.max(1024, est));
  const nb = blds.length;
  const meta = new Float32Array(nb * 8), ranges = new Uint32Array(nb * 2);
  const prefix = new Uint32Array(SIZES.length);
  const chunks = []; // [vStart, vCount, iStart, iCount]
  let si = 0, maxH = 0, pitchedN = 0, boxes = 0, cv = 0, ci = 0, kept = 0;
  for (let bi = 0; bi < nb && bi < 65535; bi++) {
    const b = blds[bi];
    while (si < SIZES.length && b.size < SIZES[si]) prefix[si++] = w.ni;
    const vStart = w.n, iStart = w.ni;
    try {
      const r = emitBuilding(w, b, region, bi);
      pitchedN += r & 1; boxes += r >> 1;
    } catch { w.n = vStart; w.ni = iStart; } // degenerate footprint: drop what it emitted
    if (w.n - vStart > 60000) { w.n = vStart; w.ni = iStart; } // (never in practice) cannot fit a 16-bit chunk
    // 16-bit chunks: a building that would overflow the current chunk starts the next one
    if (w.n - cv > 65535) { chunks.push([cv, vStart - cv, ci, iStart - ci]); cv = vStart; ci = iStart; }
    ranges[bi * 2] = vStart; ranges[bi * 2 + 1] = w.n;
    const m = bi * 8;
    meta[m] = b.lx ?? b.cx; meta[m + 1] = b.ly ?? b.cy; meta[m + 2] = b.x0; meta[m + 3] = b.y0; meta[m + 4] = b.x1; meta[m + 5] = b.y1; meta[m + 6] = b.H; meta[m + 7] = b.req;
    if (w.n > vStart) { kept++; if (b.H > maxH) maxH = b.H; }
  }
  while (si < SIZES.length) prefix[si++] = w.ni;
  if (w.n > cv) chunks.push([cv, w.n - cv, ci, w.ni - ci]);
  const nv = w.n, ni = w.ni;
  const verts = w.buf.slice(0, nv * STRIDE);
  const idx = new Uint16Array(ni);
  for (const [v0, , i0, icount] of chunks) for (let k = i0; k < i0 + icount; k++) idx[k] = w.idx[k] - v0;
  return {
    verts, idx, nv, ni, prefix, meta, ranges, nb: Math.min(nb, 65535), maxH, half, chunks,
    stats: { buildings: kept, hidden, dropped, party, inferred, pitched: pitchedN, boxes, verts: nv, tris: ni / 3, chunks: chunks.length, ms: Math.round(performance.now() - t0) },
  };
}

// ------------------------------------------------------------------ one building
/** returns bit0 = pitched roof, bits 1.. = rooftop boxes */
function emitBuilding(w, b, region, bi) {
  const r = b.r, { rings, style } = b;
  const H = b.H, z0 = b.minH;
  const seed = (b.seed >>> 8) & 255;
  // colours
  let wall;
  if (style === STYLE.glass) wall = GLASS_WALLS[Math.floor(r() * GLASS_WALLS.length)];
  else if (style === STYLE.industrial) wall = wpick(r, [W(3, 200, 204, 202), W(2, 170, 176, 178), W(2, 140, 150, 156), W(1, 190, 178, 160), W(1, 120, 128, 136)]);
  else if (style === STYLE.historic) wall = wpick(r, [W(4, 216, 206, 182), W(3, 200, 184, 156), W(2, 176, 120, 92), W(1, 228, 222, 206)]);
  else wall = wpick(r, region.walls);
  if (b.colour) wall = mixc(wall, b.colour, style === STYLE.glass ? 0.35 : 0.65);
  wall = shade(wall, 0.92 + 0.16 * r());
  let roof = style === STYLE.glass || style === STYLE.office ? wpick(r, [W(3, 150, 152, 152), W(3, 176, 176, 172), W(2, 124, 126, 130), W(1, 126, 142, 104)]) : wpick(r, region.flat);
  if (style === STYLE.industrial) roof = wpick(r, [W(4, 214, 218, 218), W(3, 196, 200, 202), W(2, 176, 180, 182), W(1, 150, 154, 158), W(1, 206, 202, 194)]);
  roof = shade(roof, 0.9 + 0.2 * r());

  // floor grid
  const fhBase = style === STYLE.office ? 3.7 : style === STYLE.glass ? 3.9 : style === STYLE.historic ? 3.9 : style === STYLE.industrial ? 6 : style === STYLE.house ? 2.9 : 3.1;
  const gf = style === STYLE.house || style === STYLE.plain || style === STYLE.industrial ? 0 : H >= 12 ? 4.4 : 0;
  const nf = Math.max(1, Math.round((H - gf) / fhBase));
  const fh = Math.min(12, Math.max(2.4, (H - gf) / nf));
  const variant = Math.floor(r() * 16);
  w.set(wall, seed, style | (variant << 4), fh, bi);
  const bw = style === STYLE.glass ? 3.0 + r() * 0.6 : style === STYLE.office ? 2.8 + r() * 1.3 : style === STYLE.industrial ? 7 + r() * 3
    : style === STYLE.historic ? 3.3 + r() * 0.7 : style === STYLE.house ? 2.8 + r() * 0.8 : 2.9 + r() * 0.9;

  // label point (centroid if inside, else the centre of the largest roof triangle)
  const flat = [], holes = [];
  for (let k = 0; k < rings.length; k++) {
    if (k) holes.push(flat.length / 2);
    for (const [x, y] of rings[k]) flat.push(x, y);
  }
  const tris = earcut(flat, holes.length ? holes : null, 2);
  if (pointInRings(b.cx, b.cy, rings)) { b.lx = b.cx; b.ly = b.cy; }
  else {
    let best = -1, bx = b.cx, by = b.cy;
    for (let k = 0; k < tris.length; k += 3) {
      const a = tris[k] * 2, bb = tris[k + 1] * 2, cc = tris[k + 2] * 2;
      const ar = Math.abs((flat[bb] - flat[a]) * (flat[cc + 1] - flat[a + 1]) - (flat[cc] - flat[a]) * (flat[bb + 1] - flat[a + 1]));
      if (ar > best) { best = ar; bx = (flat[a] + flat[bb] + flat[cc]) / 3; by = (flat[a + 1] + flat[bb + 1] + flat[cc + 1]) / 3; }
    }
    b.lx = bx; b.ly = by;
  }

  // pitched roofs on small, simple houses
  const outer = rings[0];
  let o = null;
  if ((style === STYLE.house || (style === STYLE.resid && H < 13 && b.A < 420)) && rings.length === 1 && outer.length <= 8 && z0 === 0) {
    o = obb(outer);
    if (o && b.A / o.area > 0.84 && o.W > 4 && o.W < 18 && o.L < 40) {
      const rh = Math.min(o.W * (0.32 + 0.12 * r()), 5.5, H * 0.42);
      const eave = H - rh;
      if (eave > 2.2) {
        const wf = b.wallFrom?.[0];
        for (let i = 0; i < outer.length; i++) {
          const zs = wf && wf[i] > 0 ? wf[i] : 0;
          if (zs > eave - 0.3) continue;
          const a = outer[i], c = outer[(i + 1) % outer.length], L = Math.hypot(c[0] - a[0], c[1] - a[1]);
          w.wall(a[0], a[1], c[0], c[1], zs, eave, bays(L, bw), wall);
        }
        const pr = wpick(r, region.pitched);
        pitchedRoof(w, o, eave, H, shade(pr, 0.9 + 0.2 * r()), wall, o.L / o.W < 1.5 || r() < 0.45);
        return 1;
      }
    }
  }

  // walls (outer + courtyards; party walls only above the neighbour)
  for (let k = 0; k < rings.length; k++) {
    const ring = rings[k], wf = b.wallFrom?.[k];
    for (let i = 0; i < ring.length; i++) {
      const zs = wf && wf[i] > z0 ? wf[i] : z0;
      if (zs > H - 0.3) continue;
      const a = ring[i], c = ring[(i + 1) % ring.length], L = Math.hypot(c[0] - a[0], c[1] - a[1]);
      w.wall(a[0], a[1], c[0], c[1], zs, H, bays(L, bw), wall);
    }
  }
  // flat roof (+ underside of raised parts)
  w.cap(flat, tris, H, roof, false);
  if (z0 > 0.5) w.cap(flat, tris, z0, shade(wall, 0.55), true);

  // rooftop plant / stair boxes on bigger flat roofs
  let nbx = 0;
  if (b.A > 260 && H > 7 && style !== STYLE.industrial && style !== STYLE.plain) {
    o = o || obb(outer);
    if (o && o.W > 8) {
      const tower = H > 45 && b.A > 500;
      const n = tower ? 1 + (r() < 0.5 ? 1 : 0) : r() < 0.6 ? 1 : 0;
      const boxCol = shade(mixc(wall, [150, 152, 150], 0.5), 0.92), boxTop = shade(roof, 0.85);
      for (let k = 0; k < n; k++) {
        const hu = tower ? o.L * (0.18 + 0.14 * r()) : Math.min(4, 1.2 + r() * 2.5), hv = tower ? o.W * (0.16 + 0.14 * r()) : Math.min(3, 1 + r() * 1.6);
        const u = (r() - 0.5) * Math.max(0, o.L - 2 * hu - 2) * (tower ? 0.4 : 1), v = (r() - 0.5) * Math.max(0, o.W - 2 * hv - 2) * (tower ? 0.4 : 1);
        const [x, y] = o.toW(u, v);
        // all four corners must lie on the roof
        let ok = true;
        for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const [qx, qy] = o.toW(u + su * (hu + 0.6), v + sv * (hv + 0.6)); if (!pointInRings(qx, qy, rings)) { ok = false; break; } }
        if (!ok) continue;
        const bh = tower ? 3.5 + r() * 4.5 : 2.2 + r() * 1.4;
        w.box(x, y, o.ca, o.sa, hu, hv, H, H + bh, boxCol, boxTop);
        nbx++;
      }
      // a spire / mast on some very tall towers
      if (tower && H > 150 && r() < 0.45) {
        const [x, y] = o.toW(0, 0);
        const sh = Math.min(70, H * (0.08 + 0.1 * r()));
        w.box(x, y, o.ca, o.sa, 0.9, 0.9, H, H + sh, [196, 198, 200]);
        nbx++;
      }
    }
  }
  return nbx << 1;
}

/** window bays on a facade of length L: an integer count so windows fit the facade exactly */
function bays(L, bw) {
  if (L < bw * 0.7) return 0;
  return Math.max(1, Math.round(L / bw));
}

/** hipped or gabled roof over the oriented rectangle o (ridge along the long axis) */
function pitchedRoof(w, o, eave, H, roof, wall, hipped) {
  const hu = o.L / 2 + 0.35, hv = o.W / 2 + 0.35, rh = H - eave;
  const P = (u, v, z) => { const [x, y] = o.toW(u, v); return [x, y, z]; };
  const hip = hipped ? Math.min(hv, hu * 0.5) : 0;
  const slope = Math.hypot(hv, rh);
  for (const s of [1, -1]) {
    const n = [-o.sa * s * rh / slope, o.ca * s * rh / slope, hv / slope];
    const p0 = P(-hu, s * hv, eave), p1 = P(hu, s * hv, eave), p2 = P(hu - hip, 0, H), p3 = P(-hu + hip, 0, H);
    if (s > 0) w.quad(p1, p0, p3, p2, n, roof); else w.quad(p0, p1, p2, p3, n, roof);
  }
  for (const s of [1, -1]) {
    const a = P(s * hu, -s * hv, eave), b = P(s * hu, s * hv, eave), c = P(s * (hu - hip), 0, H);
    if (hip > 0) {
      const sl = Math.hypot(hip, rh);
      w.triangle(a, b, c, [o.ca * s * rh / sl, o.sa * s * rh / sl, hip / sl], roof);
    } else {
      // gable end: wall-coloured triangle in the plane of the end wall
      const g0 = P(s * (o.L / 2), -s * (o.W / 2), eave), g1 = P(s * (o.L / 2), s * (o.W / 2), eave), g2 = P(s * (o.L / 2), 0, H - 0.25);
      w.triangle(g0, g1, g2, [o.ca * s, o.sa * s, 0], wall);
    }
  }
}
