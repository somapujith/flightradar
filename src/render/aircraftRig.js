// Articulated aircraft parts ("rig") for the web models, built at load time from each model's own
// geometry (no DOM / Cesium: also runs in Node for inspection).
//
// The openly licensed models are static meshes. Moving parts are added procedurally in glTF model
// space (+Y up, nose +Z, left wing +X, metres) and animated on the GPU by the aircraft CustomShader's
// vertex stage (livery.js), so a whole aircraft stays one Model with per-aircraft uniforms:
//   * landing gear: procedural legs / bogies / tyres / leg doors where the model has none; models
//     that do carry gear (separate "gear" node, or gear baked into the mesh) get those vertices
//     tagged and swung into the airframe the same way. Nose wheels steer.
//   * flaps (Fowler: slide aft, then deflect) and ground spoilers along the measured trailing edge
//   * fan faces + spinners in every jet inlet (blades drawn and spun in the fragment shader)
//   * thrust-reverser cascades that open on the nacelles during the landing roll
//   * propeller blades (turboprops / C208) tagged and spun about their hub
// A separate translucent FX glTF per model carries the landing / taxi light beams, the light pool
// on the ground and blurred propeller discs (unlit, no shadows; aircraftFx.js).
//
// Per-vertex rig data rides in standard TEXCOORD sets (Cesium gives absent standard attributes a
// default of 0 on the airframe primitives; custom "_ATTR" attributes would disable the shader there):
//   TEXCOORD_3 = (channel + material / 10, aux)   TEXCOORD_4 = pivot.xy
//   TEXCOORD_5 = (pivot.z, axis.x)                TEXCOORD_6 = axis.yz
import { parseGlb, writeGlb, readAccessor } from "./liveryGeom.js";

export const CH = { NONE: 0, MAIN: 1, NOSE: 2, STEER: 3, FLAP: 4, SPOILER: 5, FAN: 6, SPINNER: 7, PROP: 8, REVERSER: 9 };
export const MAT = { STRUT: 0, TYRE: 1, HUB: 2, PAINT: 3, DARK: 4, CHROME: 5, WING: 6, KEEP: 9 };
export const FX = { LAND: 1, TAXI: 2, POOL: 3, PROPDISC: 4 };

// Gear layouts, as fractions of the model length L (z: distance aft of the nose, x: half track,
// d: tyre diameter). Real-type dimensions (A320, 737-800, A350-900, 787-8/-9, A380).
//   mains: [zFromNose, halfTrack, tyreD, axles, retract]   nose: [zFromNose, tyreD]
const A320 = { nose: [0.135, 0.0202], mains: [[0.471, 0.101, 0.0306, 1, "in"]] };
const B738 = { nose: [0.124, 0.0175], mains: [[0.519, 0.0724, 0.0284, 1, "in"]] };
const A359 = { nose: [0.096, 0.016], mains: [[0.525, 0.0793, 0.021, 2, "in"]] };
const B788 = { nose: [0.1, 0.0176], mains: [[0.503, 0.0864, 0.0229, 2, "in"]] };
const B789 = { nose: [0.092, 0.016], mains: [[0.505, 0.078, 0.0207, 2, "in"]] };
const A388 = { nose: [0.103, 0.0175], mains: [[0.50, 0.0857, 0.0193, 2, "in"], [0.543, 0.0362, 0.0193, 3, "fwd"]] };

/**
 * Per-model rig description. gear: "proc" (procedural), "node" (tag the model's "gear" node),
 * "tag" (tag baked-in gear vertices below yCut), "fixed" (fixed gear: leave alone).
 * flaps: span fraction [inboard, outboard] of the semi-span; spoilers: true; engine: fan | prop;
 * clr: engine / belly ground clearance used to raise proc-gear models onto their wheels (x L).
 */
export const RIG_SPEC = {
  narrow: { gear: "proc", ...A320, flaps: [0.13, 0.76], spoilers: true, engine: "fan", blades: 24, clr: 0.012 },
  narrow_b737: { gear: "proc", ...B738, flaps: [0.13, 0.74], spoilers: true, engine: "fan", blades: 24, clr: 0.0115 },
  regional: { gear: "proc", ...B738, flaps: [0.13, 0.74], spoilers: true, engine: "fan", blades: 22, clr: 0.0115 },
  wide: { gear: "proc", ...A359, flaps: [0.12, 0.72], spoilers: true, engine: "fan", blades: 22, clr: 0.012 },
  wide_b787: { gear: "proc", ...B788, flaps: [0.12, 0.72], spoilers: true, engine: "fan", blades: 18, clr: 0.012 },
  wide_b789: { gear: "proc", ...B789, flaps: [0.12, 0.72], spoilers: true, engine: "fan", blades: 18, clr: 0.012 },
  heavy: { gear: "proc", ...A388, flaps: [0.11, 0.70], spoilers: true, engine: "fan", blades: 24, clr: 0.012 },
  heavy_b744: { gear: "node", flaps: [0.12, 0.70], spoilers: true, engine: "fan", blades: 38 },
  bizjet: { gear: "tag", yCut: -1.02, flaps: [0.16, 0.62], engine: "fan", blades: 22 },
  bizjet_lj45: { gear: "node", flaps: [0.16, 0.62], engine: "fan", blades: 22 },
  bizjet_g650: { gear: "node", flaps: [0.16, 0.62], engine: "fan", blades: 22 },
  turboprop: { gear: "tag", yCut: -1.62, flaps: [0.14, 0.62], engine: "prop", propNodes: /Black|Yellow/, nose: [0.1], rtrMain: "fwd" },
  light_c208: { gear: "fixed", engine: "prop", propNodes: /propeller/ },
  light: { gear: "fixed" },
  heli_cc0: { gear: "fixed" },
};

// ------------------------------------------------------------------ geometry access
const mmul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function localMatrix(n) {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], [tx, ty, tz] = n.translation || [0, 0, 0];
  return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0, 2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
}

/** Every triangle primitive with world-space positions: [{ node, name, prim, local(Float32Array), world(Float32Array), idx }] */
function collect(json, bin) {
  const out = [];
  const walk = (ni, M) => {
    const n = json.nodes[ni];
    const W = mmul(M, localMatrix(n));
    if (n.mesh !== undefined) {
      for (const prim of json.meshes[n.mesh].primitives) {
        if (prim.mode !== undefined && prim.mode !== 4) continue;
        const pos = readAccessor(json, bin, prim.attributes.POSITION);
        const world = new Float32Array(pos.length);
        for (let i = 0; i < pos.length; i += 3) {
          const x = pos[i], y = pos[i + 1], z = pos[i + 2];
          world[i] = W[0] * x + W[4] * y + W[8] * z + W[12];
          world[i + 1] = W[1] * x + W[5] * y + W[9] * z + W[13];
          world[i + 2] = W[2] * x + W[6] * y + W[10] * z + W[14];
        }
        const idx = prim.indices !== undefined ? readAccessor(json, bin, prim.indices) : null;
        out.push({ node: ni, name: n.name || "", prim, local: pos, world, idx, W });
      }
    }
    for (const c of n.children || []) walk(c, W);
  };
  for (const r of json.scenes?.[json.scene || 0]?.nodes || []) walk(r, I4);
  return out;
}

/** Triangle soup + a coarse grid on two axes for fast axis-aligned ray casts. */
class Caster {
  constructor(prims, skip) {
    const t = [];
    for (const p of prims) {
      if (skip && skip(p)) continue;
      const n = p.idx ? p.idx.length : p.world.length / 3;
      for (let i = 0; i + 2 < n; i += 3) {
        const a = p.idx ? p.idx[i] : i, b = p.idx ? p.idx[i + 1] : i + 1, c = p.idx ? p.idx[i + 2] : i + 2;
        t.push(p.world[a * 3], p.world[a * 3 + 1], p.world[a * 3 + 2], p.world[b * 3], p.world[b * 3 + 1], p.world[b * 3 + 2], p.world[c * 3], p.world[c * 3 + 1], p.world[c * 3 + 2]);
      }
    }
    this.t = new Float32Array(t);
    this.n = this.t.length / 9;
    this.grids = {};
  }
  grid(u, v) {
    const key = `${u}${v}`;
    if (this.grids[key]) return this.grids[key];
    const T = this.t, cell = 0.5, map = new Map();
    for (let i = 0; i < this.n; i++) {
      const o = i * 9;
      const u0 = Math.min(T[o + u], T[o + 3 + u], T[o + 6 + u]), u1 = Math.max(T[o + u], T[o + 3 + u], T[o + 6 + u]);
      const v0 = Math.min(T[o + v], T[o + 3 + v], T[o + 6 + v]), v1 = Math.max(T[o + v], T[o + 3 + v], T[o + 6 + v]);
      for (let a = Math.floor(u0 / cell); a <= Math.floor(u1 / cell); a++) for (let b = Math.floor(v0 / cell); b <= Math.floor(v1 / cell); b++) {
        const k = a * 100003 + b;
        let l = map.get(k);
        if (!l) map.set(k, (l = []));
        l.push(i);
      }
    }
    return (this.grids[key] = { map, cell });
  }
  /** hits of the line {u = pu, v = pv} along axis w: [{ w, nw (normal component along w, unit) }] */
  cast(u, v, w, pu, pv) {
    const G = this.grid(u, v), T = this.t, out = [];
    const l = G.map.get(Math.floor(pu / G.cell) * 100003 + Math.floor(pv / G.cell));
    if (!l) return out;
    for (const i of l) {
      const o = i * 9;
      const au = T[o + u], av = T[o + v], bu = T[o + 3 + u], bv = T[o + 3 + v], cu = T[o + 6 + u], cv = T[o + 6 + v];
      const den = (bv - cv) * (au - cu) + (cu - bu) * (av - cv);
      if (Math.abs(den) < 1e-12) continue;
      const w0 = ((bv - cv) * (pu - cu) + (cu - bu) * (pv - cv)) / den, w1 = ((cv - av) * (pu - cu) + (au - cu) * (pv - cv)) / den, w2 = 1 - w0 - w1;
      if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
      const ex = T[o + 3] - T[o], ey = T[o + 4] - T[o + 1], ez = T[o + 5] - T[o + 2], fx = T[o + 6] - T[o], fy = T[o + 7] - T[o + 1], fz = T[o + 8] - T[o + 2];
      const N = [ey * fz - ez * fy, ez * fx - ex * fz, ex * fy - ey * fx];
      const nl = Math.hypot(N[0], N[1], N[2]) || 1;
      out.push({ w: w0 * T[o + w] + w1 * T[o + 3 + w] + w2 * T[o + 6 + w], nw: N[w] / nl });
    }
    return out;
  }
  /** surfaces crossed by the vertical line at (x, z): sorted top to bottom */
  vertical(x, z) { return this.cast(0, 2, 1, x, z).sort((a, b) => b.w - a.w); }
}

// ------------------------------------------------------------------ mesh builder
class Mesh {
  constructor() { this.p = []; this.n = []; this.t3 = []; this.t4 = []; this.t5 = []; this.t6 = []; this.cur = null; }
  /** current rig channel for added triangles */
  set(ch, mat, aux, pivot, axis) { this.cur = { code: ch + mat / 10 + 0.001, aux, pivot, axis }; return this; }
  vert(P, N) {
    const c = this.cur;
    this.p.push(P[0], P[1], P[2]); this.n.push(N[0], N[1], N[2]);
    this.t3.push(c.code, c.aux); this.t4.push(c.pivot[0], c.pivot[1]); this.t5.push(c.pivot[2], c.axis[0]); this.t6.push(c.axis[1], c.axis[2]);
  }
  tri(a, b, c, na, nb, nc) {
    if (!na) { const N = norm(cross(sub(b, a), sub(c, a))); na = nb = nc = N; }
    this.vert(a, na); this.vert(b, nb); this.vert(c, nc);
  }
  quad(a, b, c, d, n) { this.tri(a, b, c, n, n, n); this.tri(a, c, d, n, n, n); }
  /** closed box from 8 corners (order: 4 bottom ccw, 4 top ccw) */
  hull(c) {
    const f = [[0, 1, 2, 3], [7, 6, 5, 4], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0]];
    for (const [a, b, d, e] of f) { this.tri(c[a], c[b], c[d]); this.tri(c[a], c[d], c[e]); }
  }
  /** cylinder between points A and B (radius ra at A, rb at B), seg sides, capped */
  cyl(A, B, ra, rb, seg = 10, cap = true) {
    const ax = norm(sub(B, A));
    const [u, v] = basis(ax);
    const ring = (C, r, k) => { const a = (k / seg) * Math.PI * 2; return add(C, add(mul(u, Math.cos(a) * r), mul(v, Math.sin(a) * r))); };
    for (let k = 0; k < seg; k++) {
      const a0 = ring(A, ra, k), a1 = ring(A, ra, k + 1), b0 = ring(B, rb, k), b1 = ring(B, rb, k + 1);
      const n0 = norm(sub(a0, A)), n1 = norm(sub(a1, A));
      this.tri(a0, a1, b1, n0, n1, n1); this.tri(a0, b1, b0, n0, n1, n0);
      if (cap) { this.tri(A, a1, a0, mul(ax, -1), mul(ax, -1), mul(ax, -1)); this.tri(B, b0, b1, ax, ax, ax); }
    }
  }
  /** wheel (tyre + hub) centred at C, axle along +x/-x, radius R, width W */
  wheel(C, R, W, mTyre, mHub, seg = 18) {
    const prof = [[0.64, -0.5], [0.9, -0.5], [1, -0.32], [1, 0.32], [0.9, 0.5], [0.64, 0.5]];
    const save = this.cur;
    this.cur = { ...save, code: Math.floor(save.code) + mTyre / 10 + 0.001 };
    const P = (k, j) => { const a = (k / seg) * Math.PI * 2; const r = prof[j][0] * R; return [C[0] + prof[j][1] * W, C[1] + Math.cos(a) * r, C[2] + Math.sin(a) * r]; };
    for (let k = 0; k < seg; k++) for (let j = 0; j < prof.length - 1; j++) {
      const a = P(k, j), b = P(k + 1, j), c = P(k + 1, j + 1), d = P(k, j + 1);
      this.tri(a, c, b); this.tri(a, d, c);
    }
    this.cur = { ...save, code: Math.floor(save.code) + mHub / 10 + 0.001 };
    for (const s of [-1, 1]) {
      const hc = [C[0] + s * W * 0.42, C[1], C[2]];
      for (let k = 0; k < seg; k++) {
        const a = (k / seg) * Math.PI * 2, b = ((k + 1) / seg) * Math.PI * 2, r = 0.64 * R;
        const p0 = [C[0] + s * W * 0.5, C[1] + Math.cos(a) * r, C[2] + Math.sin(a) * r], p1 = [C[0] + s * W * 0.5, C[1] + Math.cos(b) * r, C[2] + Math.sin(b) * r];
        const nn = [s, 0, 0];
        if (s > 0) this.tri(hc, p0, p1, nn, nn, nn); else this.tri(hc, p1, p0, nn, nn, nn);
      }
    }
    this.cur = save;
  }
  get count() { return this.p.length / 3; }
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const basis = ax => { const t = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]; const u = norm(cross(ax, t)); return [u, cross(ax, u)]; };

// ------------------------------------------------------------------ measurement
function engineAt(mask, x, y, z) {
  for (const e of mask.eng || []) {
    if (Math.hypot(Math.abs(x) - e[0], y - e[1]) < e[3] * 1.35 && Math.abs(z - e[2]) < e[4] * 1.25) return true;
  }
  return false;
}

/** wing trailing-edge / chord stations on the left wing (x > 0) */
function wingStations(C, mask, meta, spec) {
  const semi = meta.span / 2, out = [];
  const x0 = Math.max(mask.W * 1.12, semi * spec.flaps[0]) + 0.05, x1 = semi * 0.93;
  const zMin = mask.fin[2] + 0.4; // ahead of the tailplane
  const N = 28;
  for (let i = 0; i <= N; i++) {
    const x = x0 + ((x1 - x0) * i) / N;
    // upper wing surface along z: topmost upward-facing hit within a plausible band
    let le = null, te = null, prevY = null, yTe = 0, yLe = 0, yMax = -1e9;
    const step = Math.max(0.04, meta.length / 900);
    let gap = 0;
    const wingHits = z => C.vertical(x, z).filter(h => h.nw > 0.15 && h.w < mask.R * 1.9 && h.w > -mask.R * 1.6 && !engineAt(mask, x, h.w, z));
    // coarse search for the leading edge, then march aft in fine steps
    const coarse = Math.max(0.25, step * 6);
    let z0 = mask.zn;
    while (z0 > zMin && !wingHits(z0).length) z0 -= coarse;
    for (let z = Math.min(mask.zn, z0 + coarse); z > zMin; z -= step) {
      const hits = wingHits(z);
      if (!hits.length) { if (le !== null && ++gap * step > 0.35) break; continue; }
      const y = hits[0].w;
      if (le === null) { le = z; yLe = y; }
      else if (prevY !== null && Math.abs(y - prevY) > Math.max(0.12, step * 3)) break; // fairing / pylon below
      gap = 0; te = z; yTe = y; prevY = y; yMax = Math.max(yMax, y);
    }
    if (le !== null && te !== null && le - te > 0.3) out.push({ x, le, te, c: le - te, yTe, yLe });
  }
  return out;
}

/** least-squares line z = a + b x (and y = c + d x) through stations, outliers rejected */
function fitLine(st, key = "te", ykey = "yTe") {
  let pts = st.slice();
  let a = 0, b = 0, c = 0, d = 0;
  // least squares, then drop the worst station while it is clearly off the line (pylon / nacelle /
  // fairing stations), keeping at least 3
  for (let it = 0; it < 24; it++) {
    const n = pts.length;
    if (n < 2) break;
    let sx = 0, sz = 0, sxx = 0, sxz = 0, sy = 0, sxy = 0;
    for (const p of pts) { sx += p.x; sz += p[key]; sxx += p.x * p.x; sxz += p.x * p[key]; sy += p[ykey]; sxy += p.x * p[ykey]; }
    const den = n * sxx - sx * sx || 1;
    b = (n * sxz - sx * sz) / den; a = (sz - b * sx) / n;
    d = (n * sxy - sx * sy) / den; c = (sy - d * sx) / n;
    if (n <= 3) break;
    let worst = -1, wr = 0;
    pts.forEach((p, i) => { const r = Math.abs(p[key] - (a + b * p.x)) + Math.abs(p[ykey] - (c + d * p.x)); if (r > wr) { wr = r; worst = i; } });
    if (wr < 0.22) break;
    pts.splice(worst, 1);
  }
  return { a, b, c, d, z: x => a + b * x, y: x => c + d * x };
}

// ------------------------------------------------------------------ builders
function buildGear(M, C, mask, meta, spec, groundY, info) {
  const L = meta.length, zNose = mask.zn;
  const legs = [];
  const under = (x, z, fallback) => {
    const h = C.vertical(x, z).filter(q => q.nw < -0.05 && q.w < mask.R * 0.3 && !engineAt(mask, x, q.w, z));
    return h.length ? h[h.length - 1].w : fallback;
  };
  // nose gear (steerable lower half)
  {
    const [fz, fd] = spec.nose;
    const z = zNose - fz * L, R = (fd * L) / 2, W = R * 0.62;
    const top = under(0, z, -mask.R * 0.9) + 0.12;
    const axleY = groundY + R;
    const pivot = [0, top, z];
    const rs = R * 0.22;
    M.set(CH.NOSE, MAT.STRUT, 0, pivot, [-1, 0, 0]);
    M.cyl([0, top, z], [0, axleY + (top - axleY) * 0.45, z], rs * 1.25, rs * 1.15);
    // drag brace forward
    M.cyl([0, top - 0.05, z + (top - axleY) * 0.55], [0, axleY + (top - axleY) * 0.55, z], rs * 0.45, rs * 0.45, 6);
    M.set(CH.STEER, MAT.CHROME, 0, pivot, [-1, 0, 0]);
    M.cyl([0, axleY + (top - axleY) * 0.5, z], [0, axleY, z + R * 0.12], rs * 0.85, rs * 0.85);
    M.set(CH.STEER, MAT.STRUT, 0, pivot, [-1, 0, 0]);
    M.cyl([-(W + rs) * 1.02, axleY, z + R * 0.12], [(W + rs) * 1.02, axleY, z + R * 0.12], rs * 0.38, rs * 0.38, 8);
    for (const s of [-1, 1]) M.wheel([s * (W / 2 + rs * 0.9), axleY, z + R * 0.12], R, W, MAT.TYRE, MAT.HUB, 16);
    legs.push({ kind: "nose", x: 0, z, top, contact: [0, groundY, z] });
  }
  for (const [fz, fx, fd, axles, rtr] of spec.mains) {
    const z0 = zNose - fz * L, R = (fd * L) / 2, W = R * 0.66, xs = fx * L;
    for (const s of [-1, 1]) {
      const x = s * xs;
      const top = under(x, z0, -mask.R * 0.8) + 0.1;
      const axleY = groundY + R;
      const pivot = [x, top, z0];
      const axis = rtr === "fwd" ? [-1, 0, 0] : [0, 0, -s];
      const rs = R * 0.2;
      const legLen = top - axleY;
      M.set(CH.MAIN, MAT.STRUT, rtr === "fwd" ? 1 : 0, pivot, axis);
      // main strut (painted upper cylinder, chrome oleo below)
      M.cyl([x, top, z0], [x, axleY + legLen * 0.42, z0], rs * 1.25, rs * 1.15, 12);
      M.set(CH.MAIN, MAT.CHROME, 0, pivot, axis);
      M.cyl([x, axleY + legLen * 0.46, z0], [x, axleY + (axles > 1 ? R * 0.2 : 0), z0], rs * 0.9, rs * 0.9, 12);
      // side brace to the inboard wing structure
      M.set(CH.MAIN, MAT.STRUT, 0, pivot, axis);
      M.cyl([x, axleY + legLen * 0.62, z0], [x - s * legLen * 0.55, top - 0.02, z0 - legLen * 0.08], rs * 0.38, rs * 0.38, 6);
      // leg door (painted) on the outboard side of the strut
      M.set(CH.MAIN, MAT.PAINT, 0, pivot, axis);
      const dx = x + s * rs * 1.9, dz0 = z0 - R * 0.95, dz1 = z0 + R * 0.95, dy0 = axleY + legLen * 0.35, dy1 = top - 0.02;
      const th = 0.035 * s;
      M.hull([[dx, dy0, dz0], [dx, dy0, dz1], [dx + th, dy0, dz1], [dx + th, dy0, dz0], [dx, dy1, dz0], [dx, dy1, dz1], [dx + th, dy1, dz1], [dx + th, dy1, dz0]]);
      M.set(CH.MAIN, MAT.STRUT, 0, pivot, axis);
      const zs = axles === 1 ? [0] : axles === 2 ? [-1.08 * R, 1.08 * R] : [-2.16 * R, 0, 2.16 * R];
      if (axles > 1) M.cyl([x, axleY + R * 0.05, z0 + zs[0] - R * 0.3], [x, axleY + R * 0.05, z0 + zs[zs.length - 1] + R * 0.3], rs * 0.75, rs * 0.75, 8); // bogie beam
      for (const dz of zs) {
        M.set(CH.MAIN, MAT.STRUT, 0, pivot, axis);
        M.cyl([x - (W + rs), axleY, z0 + dz], [x + (W + rs), axleY, z0 + dz], rs * 0.36, rs * 0.36, 8);
        for (const w of [-1, 1]) M.wheel([x + w * (W / 2 + rs * 0.9), axleY, z0 + dz], R, W, MAT.TYRE, MAT.HUB, 18);
        legs.push({ kind: "main", x, z: z0 + dz, top, contact: [x - (W / 2 + rs * 0.9), groundY, z0 + dz], contact2: [x + (W / 2 + rs * 0.9), groundY, z0 + dz] });
      }
    }
  }
  info.legs = legs;
}

/** tag existing gear vertices (gear node or baked gear below yCut) for retraction */
function tagGear(prims, mask, spec, groundY, L, tags, info) {
  const cand = [];
  for (const p of prims) {
    const isGearNode = spec.gear === "node" && /gear/i.test(p.name);
    if (spec.gear === "node" && !isGearNode) continue;
    const n = p.world.length / 3;
    for (let i = 0; i < n; i++) {
      const x = p.world[i * 3], y = p.world[i * 3 + 1], z = p.world[i * 3 + 2];
      if (spec.gear === "tag" && (y > spec.yCut || engineAt(mask, x, y, z))) continue;
      cand.push([p, i, x, y, z]);
    }
  }
  // connected components on an (x, z) grid
  const cell = Math.max(0.25, L * 0.012), cells = new Map();
  cand.forEach((c, k) => { const key = `${Math.floor(c[2] / cell)},${Math.floor(c[4] / cell)}`; (cells.get(key) || cells.set(key, []).get(key)).push(k); });
  const parent = new Map();
  const find = a => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  for (const key of cells.keys()) parent.set(key, key);
  for (const key of cells.keys()) {
    const [a, b] = key.split(",").map(Number);
    for (let da = -1; da <= 1; da++) for (let db = -1; db <= 1; db++) {
      const k2 = `${a + da},${b + db}`;
      if (cells.has(k2)) { const r1 = find(key), r2 = find(k2); if (r1 !== r2) parent.set(r1, r2); }
    }
  }
  const comps = new Map();
  for (const [key, ks] of cells) { const r = find(key); (comps.get(r) || comps.set(r, []).get(r)).push(...ks); }
  const legs = [];
  for (const ks of comps.values()) {
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (const k of ks) { const c = cand[k]; x0 = Math.min(x0, c[2]); x1 = Math.max(x1, c[2]); y0 = Math.min(y0, c[3]); y1 = Math.max(y1, c[3]); z0 = Math.min(z0, c[4]); z1 = Math.max(z1, c[4]); }
    if (y0 > groundY + Math.max(0.15, L * 0.006)) continue; // does not reach the ground: not a gear leg
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const nose = Math.abs(cx) < mask.W * 0.5 && cz > mask.zn - L * 0.3;
    const body = !nose && Math.abs(cx) < mask.W * 0.9;
    const s = cx >= 0 ? 1 : -1;
    const pivot = [nose || body ? 0 : cx, y1, cz];
    const axis = nose || body || spec.rtrMain === "fwd" ? [-1, 0, 0] : [0, 0, -s];
    const ch = nose ? CH.STEER : CH.MAIN;
    for (const k of ks) {
      const [p, i] = cand[k];
      let t = tags.get(p);
      if (!t) tags.set(p, (t = new Float32Array((p.world.length / 3) * 8)));
      const o = i * 8;
      t[o] = ch + MAT.KEEP / 10 + 0.001; t[o + 1] = 0;
      t[o + 2] = pivot[0]; t[o + 3] = pivot[1]; t[o + 4] = pivot[2]; t[o + 5] = axis[0]; t[o + 6] = axis[1]; t[o + 7] = axis[2];
    }
    legs.push({ kind: nose ? "nose" : "main", x: cx, z: cz, top: y1, contact: [cx, groundY, cz] });
  }
  info.legs = legs;
}

/** tag propeller blades: spin about their own hub (z axis) */
function tagProps(prims, spec, tags, info) {
  const props = [];
  for (const side of [-1, 0, 1]) {
    const vs = [];
    for (const p of prims) {
      if (!spec.propNodes.test(p.name)) continue;
      const n = p.world.length / 3;
      for (let i = 0; i < n; i++) {
        const x = p.world[i * 3];
        const sd = Math.abs(x) < 1.2 ? 0 : Math.sign(x);
        if (sd === side) vs.push([p, i]);
      }
    }
    if (vs.length < 8) continue;
    let sx = 0, sy = 0, sz = 0;
    for (const [p, i] of vs) { sx += p.world[i * 3]; sy += p.world[i * 3 + 1]; sz += p.world[i * 3 + 2]; }
    const c = [sx / vs.length, sy / vs.length, sz / vs.length];
    let R = 0, zf = -1e9;
    for (const [p, i] of vs) { R = Math.max(R, Math.hypot(p.world[i * 3] - c[0], p.world[i * 3 + 1] - c[1])); zf = Math.max(zf, p.world[i * 3 + 2]); }
    for (const [p, i] of vs) {
      let t = tags.get(p);
      if (!t) tags.set(p, (t = new Float32Array((p.world.length / 3) * 8)));
      const o = i * 8;
      t[o] = CH.PROP + MAT.KEEP / 10 + 0.001; t[o + 1] = R;
      t[o + 2] = c[0]; t[o + 3] = c[1]; t[o + 4] = c[2]; t[o + 5] = 0; t[o + 6] = 0; t[o + 7] = 1;
    }
    props.push({ c, R, zFront: zf });
  }
  info.props = props;
}

function buildFlaps(M, C, mask, meta, spec, info) {
  const st = wingStations(C, mask, meta, spec);
  info.stations = st.length;
  if (st.length < 4) return;
  const semi = meta.span / 2;
  const xIn = Math.max(mask.W * 1.12, semi * spec.flaps[0]) + 0.05, xOut = semi * spec.flaps[1];
  // inboard / outboard panels split at the (first) engine, or mid-span
  const xe = (mask.eng || []).filter(e => e[0] > xIn + 1 && e[0] < xOut - 1).map(e => e[0])[0];
  const split = xe ?? (xIn + xOut) / 2;
  const segs = [[xIn, split - (xe ? 0.15 : 0)], [split + (xe ? 0.15 : 0), xOut]];
  info.flaps = [];
  for (const [a, b] of segs) {
    const sel = st.filter(s => s.x >= a - 0.6 && s.x <= b + 0.6);
    if (sel.length < 2 || b - a < 0.6) continue;
    const te = fitLine(sel, "te", "yTe");
    const ch = fitLine(sel, "c", "yTe");
    const cfA = Math.min(0.26 * ch.z(a), 3.2), cfB = Math.min(0.26 * ch.z(b), 3.2);
    info.flaps.push({ x0: a, x1: b, teA: te.z(a), teB: te.z(b) });
    for (const s of [1, -1]) {
      // rest pose: fully slid out (leading edge tucked just under the trailing edge), zero deflection
      const P = (x, cf, u, v) => [s * x, te.y(x) - 0.02 + v * cf, te.z(x) + 0.06 * cf - u * cf];
      const LEa = P(a, cfA, 0, -0.06), LEb = P(b, cfB, 0, -0.06);
      let axis = norm(sub(LEb, LEa));
      if (axis[0] > 0) axis = mul(axis, -1); // positive angle = trailing edge down on both wings
      M.set(CH.FLAP, MAT.WING, (cfA + cfB) * 0.5 * 0.92, LEa, axis);
      // airfoil-ish wedge: [u along chord (0 LE .. 1 TE), v up]
      const prof = [[0, -0.06], [0.04, 0.0], [0.25, 0.02], [1, -0.015], [1, -0.04], [0.25, -0.12], [0.04, -0.11]];
      for (let j = 0; j < prof.length; j++) {
        const j2 = (j + 1) % prof.length;
        const a0 = P(a, cfA, prof[j][0], prof[j][1]), a1 = P(a, cfA, prof[j2][0], prof[j2][1]);
        const b0 = P(b, cfB, prof[j][0], prof[j][1]), b1 = P(b, cfB, prof[j2][0], prof[j2][1]);
        if (s > 0) { M.tri(a0, b0, b1); M.tri(a0, b1, a1); } else { M.tri(a0, b1, b0); M.tri(a0, a1, b1); }
      }
      for (const [x, cf, sg] of [[a, cfA, 1], [b, cfB, -1]]) { // end caps
        const c0 = P(x, cf, prof[0][0], prof[0][1]);
        for (let j = 1; j + 1 < prof.length; j++) {
          const p1 = P(x, cf, prof[j][0], prof[j][1]), p2 = P(x, cf, prof[j + 1][0], prof[j + 1][1]);
          if (sg * s > 0) M.tri(c0, p2, p1); else M.tri(c0, p1, p2);
        }
      }
    }
  }
  // ground spoilers: 4 panels per wing on the upper surface just ahead of the flaps
  if (spec.spoilers) {
    const all = fitLine(st.filter(s => s.x >= xIn - 0.6 && s.x <= xOut + 0.6), "te", "yTe");
    const chAll = fitLine(st.filter(s => s.x >= xIn - 0.6 && s.x <= xOut + 0.6), "c", "yTe");
    const gap = 0.08, sx1 = Math.min(xOut, semi * 0.66);
    const ranges = xe ? [[xIn + 0.35, xe - 0.7], [xe + 0.7, sx1]] : [[xIn + 0.35, sx1]];
    const panels = [];
    for (const [r0, r1] of ranges) {
      const n = Math.max(1, Math.round((r1 - r0) / (semi * 0.12)));
      if (r1 - r0 < 0.8) continue;
      for (let k = 0; k < n; k++) panels.push([r0 + ((r1 - r0) * k) / n + gap, r0 + ((r1 - r0) * (k + 1)) / n - gap]);
    }
    for (const [a, b] of panels) {
      const corner = (x, f) => {
        const c = chAll.z(x), z = all.z(x) + c * f;
        const h = C.vertical(x, z).filter(q => q.nw > 0.15);
        return [x, (h.length ? h[0].w : all.y(x) + 0.1) + 0.012, z];
      };
      for (const s of [1, -1]) {
        const fa = corner(a, 0.42), fb = corner(b, 0.42), ra = corner(a, 0.27), rb = corner(b, 0.27);
        const M2 = q => [s * q[0], q[1], q[2]];
        const F1 = M2(fa), F2 = M2(fb), R1 = M2(ra), R2 = M2(rb);
        let axis = norm(sub(F2, F1));
        if (axis[0] < 0) axis = mul(axis, -1); // positive angle = trailing edge up
        M.set(CH.SPOILER, MAT.WING, 0, F1, axis);
        const t = 0.045;
        const up = v => [v[0], v[1] + t, v[2]];
        M.hull([F1, F2, R2, R1, up(F1), up(F2), up(R2), up(R1)]);
      }
    }
  }
}

/** fan faces + spinners in every jet inlet; returns engine positions for the shared FX state */
function buildFans(M, C, mask, spec, info) {
  info.engines = [];
  for (const e of mask.eng || []) {
    const r = e[3], cy = e[1];
    // first surface hit along -z inside the (left) inlet = fan face (or the inlet cap)
    const faceAt = rr => {
      let best = -1e9;
      for (const a of [0.3, 1.9, 3.5, 5.1]) {
        const h = C.cast(0, 1, 2, e[0] + Math.cos(a) * rr, cy + Math.sin(a) * rr).filter(q => Math.abs(q.w - e[2]) < e[4] * 1.3);
        if (h.length) best = Math.max(best, Math.max(...h.map(q => q.w)));
      }
      return best;
    };
    const zFace = faceAt(r * 0.55);
    if (zFace < -1e8) continue;
    let rIn = r * 0.86;
    for (let rr = r * 0.6; rr < r * 1.15; rr += r * 0.03) { if (faceAt(rr) > zFace + Math.max(0.06, r * 0.08)) { rIn = rr - r * 0.02; break; } }
    rIn = Math.min(r * 0.9, Math.max(r * 0.74, rIn));
    for (const s of [1, -1]) {
      const cx = s * e[0];
      const z = zFace + Math.max(0.015, r * 0.015);
      const pivot = [cx, cy, z];
      M.set(CH.FAN, MAT.DARK, rIn, pivot, [0, 0, 1]);
      const seg = 32;
      for (let k = 0; k < seg; k++) {
        const a0 = (k / seg) * Math.PI * 2, a1 = ((k + 1) / seg) * Math.PI * 2;
        M.tri(pivot, [cx + Math.cos(a0) * rIn, cy + Math.sin(a0) * rIn, z], [cx + Math.cos(a1) * rIn, cy + Math.sin(a1) * rIn, z], [0, 0, 1], [0, 0, 1], [0, 0, 1]);
      }
      // spinner cone
      const rs = rIn * 0.3, ls = rIn * 0.42;
      M.set(CH.SPINNER, MAT.DARK, rs, pivot, [0, 0, 1]);
      const tip = [cx, cy, z + ls];
      for (let k = 0; k < 16; k++) {
        const a0 = (k / 16) * Math.PI * 2, a1 = ((k + 1) / 16) * Math.PI * 2;
        const p0 = [cx + Math.cos(a0) * rs, cy + Math.sin(a0) * rs, z + 0.005], p1 = [cx + Math.cos(a1) * rs, cy + Math.sin(a1) * rs, z + 0.005];
        const n0 = norm([Math.cos(a0), Math.sin(a0), rs / ls]), n1 = norm([Math.cos(a1), Math.sin(a1), rs / ls]);
        M.tri(p0, p1, tip, n0, n1, norm(add(n0, n1)));
      }
      // thrust reverser: cascade band just aft of mid-nacelle, revealed (grows aft) while deployed
      if (spec.reverser !== false) {
        const zb0 = e[2] - e[4] * 0.08, zb1 = e[2] - e[4] * 0.5, rb = r * 1.015;
        const bp = [cx, cy, zb0];
        M.set(CH.REVERSER, MAT.DARK, zb0 - zb1, bp, [0, 0, 1]);
        const segB = 24;
        for (let k = 0; k < segB; k++) {
          const a0 = (k / segB) * Math.PI * 2, a1 = ((k + 1) / segB) * Math.PI * 2;
          const n0 = [Math.cos(a0), Math.sin(a0), 0], n1 = [Math.cos(a1), Math.sin(a1), 0];
          const P = (a, zz, rr) => [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, zz];
          M.tri(P(a0, zb0, rb), P(a1, zb0, rb), P(a1, zb1, rb * 0.96), n0, n1, n1);
          M.tri(P(a0, zb0, rb), P(a1, zb1, rb * 0.96), P(a0, zb1, rb * 0.96), n0, n1, n0);
        }
      }
      info.engines.push({ front: [cx, cy, z], rear: [cx, cy, e[2] - e[4]], r: rIn, side: s });
    }
  }
}

// ------------------------------------------------------------------ glb assembly
function appendMesh(json, chunks, state, M, name, material) {
  const addView = (arr, n, type, bounds) => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = (4 - (state.len % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); state.len += pad; }
    json.bufferViews.push({ buffer: 0, byteOffset: state.len, byteLength: bytes.length, target: 34962 });
    chunks.push(bytes); state.len += bytes.length;
    const acc = { bufferView: json.bufferViews.length - 1, componentType: 5126, count: arr.length / n, type };
    if (bounds) {
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < arr.length; i++) { mn[i % 3] = Math.min(mn[i % 3], arr[i]); mx[i % 3] = Math.max(mx[i % 3], arr[i]); }
      acc.min = mn; acc.max = mx;
    }
    json.accessors.push(acc);
    return json.accessors.length - 1;
  };
  const attributes = {
    POSITION: addView(new Float32Array(M.p), 3, "VEC3", true), NORMAL: addView(new Float32Array(M.n), 3, "VEC3"),
    TEXCOORD_3: addView(new Float32Array(M.t3), 2, "VEC2"), TEXCOORD_4: addView(new Float32Array(M.t4), 2, "VEC2"),
    TEXCOORD_5: addView(new Float32Array(M.t5), 2, "VEC2"), TEXCOORD_6: addView(new Float32Array(M.t6), 2, "VEC2"),
  };
  (json.materials ||= []).push(material);
  json.meshes.push({ name, primitives: [{ attributes, material: json.materials.length - 1 }] });
  json.nodes.push({ name, mesh: json.meshes.length - 1 });
  return json.nodes.length - 1;
}

function addTagAttributes(json, chunks, state, p, t) {
  const n = t.length / 8;
  const sets = [new Float32Array(n * 2), new Float32Array(n * 2), new Float32Array(n * 2), new Float32Array(n * 2)];
  for (let i = 0; i < n; i++) for (let k = 0; k < 8; k++) sets[k >> 1][i * 2 + (k & 1)] = t[i * 8 + k];
  // tags carry world-space pivots: the tagged nodes must not be transformed (true for these models,
  // whose nodes only carry identity transforms) - pivots are converted to the node's local frame
  const Wi = p.W;
  if (Wi && (Wi[12] || Wi[13] || Wi[14])) for (let i = 0; i < n; i++) { sets[1][i * 2] -= Wi[12]; sets[1][i * 2 + 1] -= Wi[13]; sets[2][i * 2] -= Wi[14]; }
  sets.forEach((arr, k) => {
    const bytes = new Uint8Array(arr.buffer);
    const pad = (4 - (state.len % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); state.len += pad; }
    json.bufferViews.push({ buffer: 0, byteOffset: state.len, byteLength: bytes.length, target: 34962 });
    chunks.push(bytes); state.len += bytes.length;
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, count: n, type: "VEC2" });
    p.prim.attributes[`TEXCOORD_${3 + k}`] = json.accessors.length - 1;
  });
}

/** glTF frame [x left, y up, z fwd] <- Cesium model frame [fwd, left, up] (manifest lights) */
export const fromCesium = v => [v[1], v[2], v[0]];
export const toCesium = v => [v[2], v[0], v[1]];

/**
 * Builds the articulated aircraft glb and its FX glb.
 * @param glb Uint8Array (livery-prepared web model: de-indexed, TEXCOORD_0/1)
 * @param key model key without "web:" (manifest name)
 * @param meta manifest entry (length, span, groundOffset, lights...)
 * @param mask paint mask (liveryModels.js WEB_MASKS)
 * @returns { glb, fxGlb, info } or null when the model has no rig
 */
export function buildRig(glb, key, meta, mask) {
  const spec = RIG_SPEC[key];
  if (!spec) return null;
  const { json, bin } = parseGlb(glb);
  const prims = collect(json, bin);
  const C = new Caster(prims, spec.propNodes ? p => spec.propNodes.test(p.name) : null);
  const groundY = -meta.groundOffset;
  const info = { key, groundY, legs: [], engines: [], props: [], flaps: [], gearMode: spec.gear, engine: spec.engine || "none" };
  const M = new Mesh();
  const tags = new Map();
  if (spec.gear === "proc") buildGear(M, C, mask, meta, spec, groundY, info);
  else if (spec.gear === "node" || spec.gear === "tag") tagGear(prims, mask, spec, groundY, meta.length, tags, info);
  if (spec.flaps) buildFlaps(M, C, mask, meta, spec, info);
  if (spec.engine === "fan") buildFans(M, C, mask, spec, info);
  if (spec.engine === "prop" && spec.propNodes) tagProps(prims, spec, tags, info);
  if (!M.count && !tags.size) return null;
  const chunks = [bin];
  const state = { len: bin.length };
  for (const [p, t] of tags) addTagAttributes(json, chunks, state, p, t);
  if (M.count) {
    const node = appendMesh(json, chunks, state, M, "aero_rig", { name: "aero_rig", pbrMetallicRoughness: { baseColorFactor: [0.6, 0.6, 0.62, 1], metallicFactor: 0.2, roughnessFactor: 0.5 }, doubleSided: true });
    json.scenes[json.scene || 0].nodes.push(node);
  }
  info.rigVerts = M.count;
  json.buffers = [{ byteLength: state.len }];
  const nb = new Uint8Array(state.len);
  let o = 0;
  for (const c of chunks) { nb.set(c, o); o += c.length; }
  const out = writeGlb(json, nb);
  const fx = buildFx(meta, info, mask);
  return { glb: out, fxGltf: fx.gltf, info: { ...info, lamps: fx.lamps } };
}

// ------------------------------------------------------------------ FX glTF (beams, pool, prop discs)
function buildFx(meta, info, mask) {
  const M = new Mesh();
  const L = meta.lights || {};
  const len = meta.length;
  const lamps = [];
  // landing lights: slightly toed-in, ~3.5 deg below the fuselage axis; taxi light ~9 deg down
  const beam = (anchor, kind, downDeg, halfDeg, toe, length) => {
    if (!anchor) return;
    const A = fromCesium(anchor);
    const dn = downDeg * Math.PI / 180;
    const dir = norm([-Math.sign(A[0]) * toe, -Math.sin(dn), Math.cos(dn)]);
    lamps.push({ kind, pos: A, dir, half: halfDeg });
    const [u, v] = basis(dir);
    const seg = 24, rings = 2, tanH = Math.tan(halfDeg * Math.PI / 180);
    M.set(kind, 0, length, A, dir);
    for (let j = 0; j < rings; j++) {
      const t0 = (length * j) / rings, t1 = (length * (j + 1)) / rings;
      for (let k = 0; k < seg; k++) {
        const a0 = (k / seg) * Math.PI * 2, a1 = ((k + 1) / seg) * Math.PI * 2;
        const P = (t, a) => add(A, add(mul(dir, t), add(mul(u, Math.cos(a) * (0.12 + t * tanH)), mul(v, Math.sin(a) * (0.12 + t * tanH)))));
        const Nn = a => norm(add(mul(u, Math.cos(a)), add(mul(v, Math.sin(a)), mul(dir, -tanH))));
        M.tri(P(t0, a0), P(t1, a0), P(t1, a1), Nn(a0), Nn(a0), Nn(a1));
        M.tri(P(t0, a0), P(t1, a1), P(t0, a1), Nn(a0), Nn(a1), Nn(a1));
      }
    }
  };
  const bl = Math.max(70, len * 2.6);
  beam(L.landL, FX.LAND, 3.5, 7.5, 0.02, bl);
  beam(L.landR, FX.LAND, 3.5, 7.5, 0.02, bl);
  // taxi light rides on the nose gear when there is one
  const nose = info.legs.find(l => l.kind === "nose");
  // (anchors are Cesium-frame [fwd, left, up])
  const taxiA = nose ? [nose.z + 0.3, 0, nose.top * 0.6 + info.groundY * 0.4] : L.taxi || null;
  if (taxiA) beam(taxiA, FX.TAXI, 6, 16, 0, Math.max(28, len * 1.0));
  // light pool on the ground ahead (lit per fragment by the lamps above)
  {
    const y = info.groundY + 0.5, z0 = mask.zn - len * 0.1, z1 = mask.zn + Math.max(90, len * 2.6), w = Math.max(22, meta.span * 0.6);
    M.set(FX.POOL, 0, 0, [0, info.groundY, 0], [0, 1, 0]);
    const nz = 8, nx = 4;
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const xa = -w + (2 * w * i) / nx, xb = -w + (2 * w * (i + 1)) / nx, za = z0 + ((z1 - z0) * j) / nz, zb = z0 + ((z1 - z0) * (j + 1)) / nz;
      M.quad([xa, y, za], [xa, y, zb], [xb, y, zb], [xb, y, za], [0, 1, 0]);
    }
  }
  // blurred propeller discs
  for (const p of info.props || []) {
    const c = [p.c[0], p.c[1], p.c[2] + 0.02];
    M.set(FX.PROPDISC, 0, p.R, c, [0, 0, 1]);
    const seg = 40;
    for (let k = 0; k < seg; k++) {
      const a0 = (k / seg) * Math.PI * 2, a1 = ((k + 1) / seg) * Math.PI * 2;
      M.tri(c, [c[0] + Math.cos(a0) * p.R, c[1] + Math.sin(a0) * p.R, c[2]], [c[0] + Math.cos(a1) * p.R, c[1] + Math.sin(a1) * p.R, c[2]], [0, 0, 1], [0, 0, 1], [0, 0, 1]);
    }
  }
  const json = { asset: { version: "2.0", generator: "AeroScope rig" }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], accessors: [], bufferViews: [], buffers: [] };
  const chunks = [];
  const state = { len: 0 };
  if (M.count) {
    const node = appendMesh(json, chunks, state, M, "aero_fx", { name: "aero_fx", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5] }, alphaMode: "BLEND", doubleSided: true });
    json.scenes[0].nodes.push(node);
  }
  const nb = new Uint8Array(state.len);
  let o = 0;
  for (const c of chunks) { nb.set(c, o); o += c.length; }
  json.buffers = [{ byteLength: nb.length }];
  return { gltf: M.count ? writeGlb(json, nb) : null, lamps };
}

/** offline helper: ground offset that puts a proc-gear model onto its wheels (engine clearance).
 *  glb: plain bytes - the shipped files are meshopt-compressed, pass them through liveryGeom.decodeGlb() */
export function suggestedGroundOffset(glb, key, meta) {
  const spec = RIG_SPEC[key];
  if (!spec || spec.gear !== "proc") return meta.groundOffset;
  const { json, bin } = parseGlb(glb);
  let minY = Infinity;
  for (const p of collect(json, bin)) for (let i = 1; i < p.world.length; i += 3) minY = Math.min(minY, p.world[i]);
  return Math.round((-minY + spec.clr * meta.length) * 100) / 100;
}

