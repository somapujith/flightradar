// Merged static meshes for airport detail (buildings, roof clutter, cars, trees, markings).
// Geometry is authored in airport-local metres (x east, y north, z up above the ellipsoid) and
// bucketed into ~800 m tiles. Each tile holds one or more chunks of <= CHUNK_VERTS vertices kept in
// compact typed arrays (Float32 positions relative to the tile centre). A chunk becomes one
// GeometryInstance whose modelMatrix is the tile's affine frame derived from the scene's own cart()
// (so it lines up exactly with the polygon/corridor pavement); earth curvature is folded into z.
// Every face has its own vertices -> hard normals at all roof/wall edges. Per-vertex attributes:
// colour (ubyte4) and fx = (u, v, style, seed) driving the procedural facade/roof material.
// Primitives are built asynchronously: the pre-built geometry goes through Cesium's worker
// pipeline (an identity "create" module, see workerGeometry) so the expensive combine / RTE
// encode never runs on the main thread.
import * as Cesium from "cesium";
import earcut from "earcut";
import { SURF } from "./surfaceState.js";

const { Cartesian3, Matrix4, Geometry, GeometryAttribute, GeometryAttributes, ComponentDatatype, PrimitiveType, BoundingSphere, GeometryInstance } = Cesium;
const R_EARTH = 6371008.8;
/** soft vertex limit of one chunk (= one GeometryInstance; ~1.5 MB of vertex data) */
export const CHUNK_VERTS = 28000;

/** style ids understood by the detail material */
export const ST = {
  plain: 0, terminal: 1, office: 2, shed: 3, hangarWall: 4, garage: 5, cab: 6, hangarDoor: 7, shutter: 8, lamp: 9,
  roofFlat: 10, roofMetal: 11, roofGravel: 12, roofGreen: 13, solar: 14, skylight: 15, deck: 16, service: 17,
};

class Chunk {
  /** nv: initial vertex capacity (a tile's follow-up chunk starts near full size: its tile is dense,
   *  and growing it by doubling from 256 would allocate ~2x its final size in short-lived arrays) */
  constructor(tile, nv = 256) {
    this.tile = tile;
    this.n = 0; this.ni = 0;
    this.cv = 0; this.ci = 0;
    this.p = this.nm = this.f = null; this.c = null; this.i = null;
    this.growV(nv); this.growI(Math.round(nv * 1.5));
  }
  growV(min) {
    const cap = Math.max(min || 0, this.cv * 2), n = this.n;
    const p = new Float32Array(cap * 3), nm = new Float32Array(cap * 3), c = new Uint8Array(cap * 4), f = new Float32Array(cap * 4);
    if (n) { p.set(this.p.subarray(0, n * 3)); nm.set(this.nm.subarray(0, n * 3)); c.set(this.c.subarray(0, n * 4)); f.set(this.f.subarray(0, n * 4)); }
    this.p = p; this.nm = nm; this.c = c; this.f = f; this.cv = cap;
  }
  growI(min) {
    const cap = Math.max(min || 0, this.ci * 2);
    const i = new Uint32Array(cap);
    if (this.ni) i.set(this.i.subarray(0, this.ni));
    this.i = i; this.ci = cap;
  }
  /** trim the buffers to their used length (chunks kept for lazy building) */
  compact() {
    if (!this.p || (this.cv === this.n && this.ci === this.ni)) return;
    const n = this.n;
    this.p = this.p.slice(0, n * 3); this.nm = this.nm.slice(0, n * 3); this.c = this.c.slice(0, n * 4); this.f = this.f.slice(0, n * 4);
    // 16-bit indices whenever they fit (always below CHUNK_VERTS): half the index memory, same values
    this.i = n <= 65535 ? Uint16Array.from(this.i.subarray(0, this.ni)) : this.i.slice(0, this.ni);
    this.cv = n; this.ci = this.ni;
  }
  release() { this.p = this.nm = this.c = this.f = this.i = null; this.cv = this.ci = 0; }
  get bytes() { return this.p ? this.p.byteLength + this.nm.byteLength + this.c.byteLength + this.f.byteLength + this.i.byteLength : 0; }
}

class Tile {
  constructor(ox, oy) {
    this.ox = ox; this.oy = oy;
    this.chunks = [new Chunk(this)];
    this.frame = null;
  }
  get n() { let n = 0; for (const c of this.chunks) n += c.n; return n; }
}

export class Mesh {
  /** cart(x, y, h) -> Cartesian3 (the scene's airport-local -> ECEF mapping) */
  constructor(cart, cell = 800) {
    this.cartFn = cart;
    this.cell = cell;
    this.tiles = new Map();
    this.t = null;
    this.ch = null;
    this.verts = 0;
  }

  /** select the tile that owns the object anchored at (x, y) */
  at(x, y) {
    const i = Math.floor(x / this.cell), j = Math.floor(y / this.cell);
    const k = (i + 4096) * 8192 + (j + 4096);
    let t = this.tiles.get(k);
    if (!t) { t = new Tile((i + 0.5) * this.cell, (j + 0.5) * this.cell); this.tiles.set(k, t); }
    this.t = t;
    this.ch = t.chunks[t.chunks.length - 1];
    this.room();
    return this;
  }

  /** start a new chunk when the current one is full. Only called where no vertex index of the
   *  current shape is held (start of at / quad / wall / cap), so no triangle spans two chunks. */
  room() {
    if (this.ch.n >= CHUNK_VERTS) { this.ch = new Chunk(this.t, CHUNK_VERTS + 2048); this.t.chunks.push(this.ch); }
  }

  /** vertex: position, normal, colour [r,g,b] bytes, fx (u, v, style, seed) -> index */
  v(x, y, z, nx, ny, nz, c, u, w, s, seed) {
    const ch = this.ch;
    if (ch.n >= ch.cv) ch.growV();
    const k = ch.n, t = ch.tile, k3 = k * 3, k4 = k * 4;
    const P = ch.p, N = ch.nm, C = ch.c, F = ch.f;
    P[k3] = x - t.ox; P[k3 + 1] = y - t.oy; P[k3 + 2] = z;
    N[k3] = nx; N[k3 + 1] = ny; N[k3 + 2] = nz;
    C[k4] = c[0]; C[k4 + 1] = c[1]; C[k4 + 2] = c[2]; C[k4 + 3] = 255;
    F[k4] = u; F[k4 + 1] = w; F[k4 + 2] = s; F[k4 + 3] = seed;
    this.verts++;
    return ch.n++;
  }

  tri(a, b, c) {
    const ch = this.ch;
    if (ch.ni + 3 > ch.ci) ch.growI();
    const I = ch.i;
    I[ch.ni++] = a; I[ch.ni++] = b; I[ch.ni++] = c;
  }

  /** planar quad (counter-clockwise seen from the normal side) with per-corner uv */
  quad(p0, p1, p2, p3, n, c, s = 0, seed = 0, uv = null) {
    this.room();
    const a = this.v(p0[0], p0[1], p0[2], n[0], n[1], n[2], c, uv ? uv[0] : 0, uv ? uv[1] : 0, s, seed);
    const b = this.v(p1[0], p1[1], p1[2], n[0], n[1], n[2], c, uv ? uv[2] : 0, uv ? uv[3] : 0, s, seed);
    const d = this.v(p2[0], p2[1], p2[2], n[0], n[1], n[2], c, uv ? uv[4] : 0, uv ? uv[5] : 0, s, seed);
    const e = this.v(p3[0], p3[1], p3[2], n[0], n[1], n[2], c, uv ? uv[6] : 0, uv ? uv[7] : 0, s, seed);
    this.tri(a, b, d); this.tri(a, d, e);
  }

  /** vertical wall quad from (x0,y0) to (x1,y1), z0..z1, outward normal on the right of the
   *  direction of travel (CCW rings); u runs along the wall from u0, v = height */
  wall(x0, y0, x1, y1, z0, z1, c, s = 0, seed = 0, u0 = 0) {
    const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy);
    if (!(L > 1e-3) || !(z1 > z0)) return;
    this.room();
    const nx = dy / L, ny = -dx / L;
    const a = this.v(x0, y0, z0, nx, ny, 0, c, u0, z0, s, seed);
    const b = this.v(x1, y1, z0, nx, ny, 0, c, u0 + L, z0, s, seed);
    const d = this.v(x1, y1, z1, nx, ny, 0, c, u0 + L, z1, s, seed);
    const e = this.v(x0, y0, z1, nx, ny, 0, c, u0, z1, s, seed);
    this.tri(a, b, d); this.tri(a, d, e);
  }

  /** horizontal flat rectangle (centre, along-direction unit f, length, width) at height z */
  rect(cx, cy, fx, fy, len, wid, z, c, s = 0, seed = 0) {
    const hl = len / 2, hw = wid / 2, lx = -fy, ly = fx;
    const P = (a, b) => [cx + fx * a + lx * b, cy + fy * a + ly * b, z];
    this.quad(P(-hl, -hw), P(hl, -hw), P(hl, hw), P(-hl, hw), UP, c, s, seed, s ? [-hl, -hw, hl, -hw, hl, hw, -hl, hw] : null);
  }

  /** flat line segment of width w at height z */
  seg(x0, y0, x1, y1, w, z, c) {
    const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy);
    if (!(L > 0.05)) return;
    this.rect((x0 + x1) / 2, (y0 + y1) / 2, dx / L, dy / L, L, w, z, c);
  }

  /** oriented box (no bottom). f = unit heading of the box's x axis. top colour may differ. */
  box(cx, cy, z0, z1, hx, hy, fx, fy, c, opt = {}) {
    if (!(z1 > z0)) return;
    const lx = -fy, ly = fx, s = opt.s || 0, seed = opt.seed || 0, ct = opt.top || c;
    const P = (a, b) => [cx + fx * a + lx * b, cy + fy * a + ly * b];
    const p = [P(-hx, -hy), P(hx, -hy), P(hx, hy), P(-hx, hy)];
    let u = 0;
    for (let k = 0; k < 4; k++) {
      const A = p[k], B = p[(k + 1) % 4];
      this.wall(A[0], A[1], B[0], B[1], z0, z1, opt.sides?.[k] || c, s, seed, u);
      u += k % 2 ? 2 * hy : 2 * hx;
    }
    if (opt.noTop) return;
    const ts = opt.ts ?? s;
    this.quad([...p[0], z1], [...p[1], z1], [...p[2], z1], [...p[3], z1], UP, ct, ts, seed, ts ? [-hx, -hy, hx, -hy, hx, hy, -hx, hy] : null);
  }

  /** n-sided frustum around (cx, cy) from z0 (radius r0) to z1 (radius r1), optional top cap */
  frustum(cx, cy, z0, z1, r0, r1, sides, c, opt = {}) {
    const s = opt.s || 0, seed = opt.seed || 0, a0 = opt.a0 || 0;
    const slope = (r0 - r1) / Math.max(1e-6, z1 - z0);
    const nz = slope / Math.hypot(1, slope), nh = 1 / Math.hypot(1, slope);
    const circ = 2 * Math.PI * Math.max(r0, r1) / sides;
    for (let k = 0; k < sides; k++) {
      const t0 = a0 + (k / sides) * 2 * Math.PI, t1 = a0 + ((k + 1) / sides) * 2 * Math.PI, tm = (t0 + t1) / 2;
      const nx = Math.cos(tm) * nh, ny = Math.sin(tm) * nh;
      const c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
      if (r1 > 1e-4) {
        this.quad([cx + c0 * r0, cy + s0 * r0, z0], [cx + c1 * r0, cy + s1 * r0, z0], [cx + c1 * r1, cy + s1 * r1, z1], [cx + c0 * r1, cy + s0 * r1, z1],
          [nx, ny, nz], c, s, seed, [k * circ, z0, (k + 1) * circ, z0, (k + 1) * circ, z1, k * circ, z1]);
      } else {
        const a = this.v(cx + c0 * r0, cy + s0 * r0, z0, nx, ny, nz, c, 0, 0, s, seed);
        const b = this.v(cx + c1 * r0, cy + s1 * r0, z0, nx, ny, nz, c, 0, 0, s, seed);
        const d = this.v(cx, cy, z1, nx, ny, nz, c, 0, 0, s, seed);
        this.tri(a, b, d);
      }
    }
    if (opt.cap && r1 > 1e-4) {
      const ct = opt.capColor || c;
      const ctr = this.v(cx, cy, z1, 0, 0, 1, ct, 0, 0, opt.cs || 0, seed);
      const ring = [];
      for (let k = 0; k <= sides; k++) { const t = a0 + (k / sides) * 2 * Math.PI; ring.push(this.v(cx + Math.cos(t) * r1, cy + Math.sin(t) * r1, z1, 0, 0, 1, ct, 0, 0, opt.cs || 0, seed)); }
      for (let k = 0; k < sides; k++) this.tri(ctr, ring[k], ring[k + 1]);
    }
  }

  /** flat polygon (ring of [x,y], any winding) at height z, triangulated with earcut.
   *  frame {ox, oy, ca, sa} gives the u/v parametrisation (metres along / across) */
  cap(ring, z, c, s = 0, seed = 0, frame = null, down = false) {
    const flat = [];
    for (const p of ring) flat.push(p[0], p[1]);
    let idx;
    try { idx = earcut(flat, null, 2); } catch { return; }
    if (!idx.length) return;
    this.room();
    const base = [];
    for (const p of ring) {
      let u = 0, w = 0;
      if (frame) { const dx = p[0] - frame.ox, dy = p[1] - frame.oy; u = dx * frame.ca + dy * frame.sa; w = -dx * frame.sa + dy * frame.ca; }
      base.push(this.v(p[0], p[1], z, 0, 0, down ? -1 : 1, c, u, w, s, seed));
    }
    // earcut returns triangles with the ring's winding; force the face toward the normal
    const ccw = signedArea(ring) > 0;
    for (let k = 0; k < idx.length; k += 3) {
      const a = base[idx[k]], b = base[idx[k + 1]], d = base[idx[k + 2]];
      if (ccw !== down) this.tri(a, b, d); else this.tri(a, d, b);
    }
  }

  get empty() { return this.verts === 0; }

  /** every non-empty chunk (tile order) */
  chunks() {
    const out = [];
    for (const t of this.tiles.values()) for (const c of t.chunks) if (c.n && c.ni) out.push(c);
    return out;
  }

  /** generator: converts chunk by chunk (yielding between chunks) and hands GeometryInstance
   *  groups of <= maxVerts vertices to onGroup; chunk data is released as it is converted */
  *build(ddc, onGroup, maxVerts = CHUNK_VERTS) {
    let cur = [], n = 0;
    for (const ch of this.chunks()) {
      const inst = this.instance(ch, ddc);
      const nv = ch.n;
      ch.release();
      if (inst) {
        if (n && n + nv > maxVerts) { onGroup(cur); cur = []; n = 0; }
        cur.push(inst);
        n += nv;
      }
      yield;
    }
    if (cur.length) onGroup(cur);
    this.tiles.clear();
  }

  /** all groups at once (small meshes) */
  instances(ddc = null, maxVerts = CHUNK_VERTS) {
    const groups = [];
    for (const _ of this.build(ddc, g => groups.push(g), maxVerts)) { /* drain */ }
    return groups;
  }

  /** affine tile frame: columns = metre east / metre north / up at the tile centre, origin = centre */
  frame(t) {
    if (t.frame) return t.frame;
    const cart = this.cartFn;
    const O = cart(t.ox, t.oy, 0), X = cart(t.ox + 100, t.oy, 0), Y = cart(t.ox, t.oy + 100, 0);
    const ex = Cartesian3.multiplyByScalar(Cartesian3.subtract(X, O, new Cartesian3()), 0.01, new Cartesian3());
    const ey = Cartesian3.multiplyByScalar(Cartesian3.subtract(Y, O, new Cartesian3()), 0.01, new Cartesian3());
    const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(O, new Cartesian3());
    const m = [ex.x, ex.y, ex.z, 0, ey.x, ey.y, ey.z, 0, up.x, up.y, up.z, 0, O.x, O.y, O.z, 1];
    if (!m.every(Number.isFinite)) return null;
    return (t.frame = Matrix4.fromColumnMajorArray(m));
  }

  /** chunk -> GeometryInstance, null if empty / non-finite. Without a distance display condition
   *  the positions stay tile-local (Float32 precision kept) under the tile's modelMatrix, and the
   *  worker maps them to ECEF. With one, they are mapped to ECEF here: Cesium evaluates the per-
   *  instance DDC against the camera in *model* space, which is wrong for a primitive that keeps
   *  a single instance's modelMatrix as its own (scene3DOnly). */
  instance(ch, ddc) {
    const frame = this.frame(ch.tile);
    const geometry = frame && this.geometry(ch, ddc ? frame : null);
    if (!geometry) return null;
    const attributes = ddc ? { distanceDisplayCondition: new Cesium.DistanceDisplayConditionGeometryInstanceAttribute(ddc[0], ddc[1]) } : undefined;
    return new GeometryInstance({ geometry, modelMatrix: ddc ? undefined : frame, attributes });
  }

  /** world: tile frame to bake into the positions / normals (ECEF output), or null for tile-local */
  geometry(ch, world = null) {
    const n = ch.n, ni = ch.ni;
    if (!n || !ni || !ch.p) return null;
    const P = ch.p;
    const pos = new Float64Array(n * 3);
    const m = world;
    for (let k = 0; k < n * 3; k += 3) {
      const dx = P[k], dy = P[k + 1];
      const z = P[k + 2] - (dx * dx + dy * dy) / (2 * R_EARTH);
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(z)) return null;
      if (m) {
        pos[k] = m[12] + m[0] * dx + m[4] * dy + m[8] * z;
        pos[k + 1] = m[13] + m[1] * dx + m[5] * dy + m[9] * z;
        pos[k + 2] = m[14] + m[2] * dx + m[6] * dy + m[10] * z;
      } else { pos[k] = dx; pos[k + 1] = dy; pos[k + 2] = z; }
    }
    let nor = ch.nm.slice(0, n * 3);
    if (m) {
      // rotate normals into ECEF with the normalised east / north / up axes
      const ex = Math.hypot(m[0], m[1], m[2]), ey = Math.hypot(m[4], m[5], m[6]);
      const a0 = m[0] / ex, a1 = m[1] / ex, a2 = m[2] / ex, b0 = m[4] / ey, b1 = m[5] / ey, b2 = m[6] / ey;
      for (let k = 0; k < n * 3; k += 3) {
        const a = nor[k], b = nor[k + 1], c = nor[k + 2];
        nor[k] = a0 * a + b0 * b + m[8] * c;
        nor[k + 1] = a1 * a + b1 * b + m[9] * c;
        nor[k + 2] = a2 * a + b2 * b + m[10] * c;
      }
    }
    const boundingSphere = BoundingSphere.fromVertices(pos);
    if (!finiteSphere(boundingSphere)) return null;
    const indices = n > 65535 ? ch.i.slice(0, ni) : Uint16Array.from(ch.i.subarray(0, ni));
    const attributes = new GeometryAttributes();
    attributes.position = new GeometryAttribute({ componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: pos });
    attributes.normal = new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: nor });
    attributes.color = new GeometryAttribute({ componentDatatype: ComponentDatatype.UNSIGNED_BYTE, componentsPerAttribute: 4, values: ch.c.slice(0, n * 4), normalize: true });
    attributes.fx = new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 4, values: ch.f.slice(0, n * 4) });
    return workerGeometry(new Geometry({ attributes, indices, primitiveType: PrimitiveType.TRIANGLES, boundingSphere }));
  }
}

export function finiteSphere(bs) {
  return !!bs && Number.isFinite(bs.radius) && Number.isFinite(bs.center.x) && Number.isFinite(bs.center.y) && Number.isFinite(bs.center.z);
}

// ------------------------------------------------------------------ async primitives
// Cesium's Primitive only goes asynchronous for geometry with a worker module; pre-built Geometry
// gets an identity module (blob URL), so the createGeometry worker passes it straight through and
// the combine / RTE encode / bounding volumes are computed in the combineGeometry worker.
let identityUrl = null;
function identityModule() {
  if (identityUrl === null) {
    try { identityUrl = URL.createObjectURL(new Blob(["export default function (geometry) { return geometry; }"], { type: "text/javascript" })); }
    catch { identityUrl = ""; }
  }
  return identityUrl;
}
/** mark a pre-built Geometry for the async worker path */
export function workerGeometry(geometry) {
  const url = identityModule();
  if (url && geometry) geometry._workerPath = url;
  return geometry;
}

/**
 * Asynchronous Primitive in a guard: a failure (worker error, bad geometry) must never throw out of
 * the render loop (Cesium rethrows a failed primitive's error on every update). On failure it falls
 * back once to a synchronous build of the same instances, then gives up silently.
 */
export class GuardedPrimitive {
  constructor(options) {
    // the instances (pre-built geometry: MBs of typed arrays) live in this.instances only, so they
    // are released once the primitive is ready; options keeps just the appearance / flags
    const { geometryInstances, ...rest } = options;
    this.options = rest;
    this.instances = geometryInstances;
    this.show = true;
    this.p = null;
    this.tried = 0;
    this.make(!!identityModule());
  }
  make(async) {
    this.tried++;
    try {
      this.p = new Cesium.Primitive({ ...this.options, geometryInstances: this.instances, asynchronous: async, releaseGeometryInstances: true });
    } catch (e) { this.fail(e); }
  }
  get appearance() { return this.options.appearance; }
  get ready() { return !!this.p?.ready; }
  update(frameState) {
    const p = this.p;
    if (!p) return;
    p.show = this.show;
    try { p.update(frameState); } catch (e) { this.fail(e); return; }
    if (this.instances && p.ready) this.instances = null; // geometry now lives on the GPU only
  }
  fail(e) {
    if (!GuardedPrimitive.warned) { GuardedPrimitive.warned = true; console.warn("[airport] primitive build failed", e); }
    try { this.p?.destroy(); } catch { /* */ }
    this.p = null;
    if (this.tried < 2 && this.instances) this.make(false);
  }
  isDestroyed() { return false; }
  destroy() {
    try { this.p?.destroy(); } catch { /* */ }
    this.p = null; this.instances = null;
    this.isDestroyed = () => true;
  }
}

const UP = [0, 0, 1];
export function signedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return a / 2;
}

// ------------------------------------------------------------------ appearance
const VS = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec4 color;
in vec4 fx;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_color;
out vec4 v_fx;
void main() {
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_color = color;
  v_fx = fx;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

const FS = `
in vec3 v_positionEC;
in vec3 v_normalEC;
in vec4 v_color;
in vec4 v_fx;
void main() {
  vec3 positionToEyeEC = -v_positionEC;
  vec3 normalEC = normalize(v_normalEC);
#ifdef FACE_FORWARD
  normalEC = faceforward(normalEC, vec3(0.0, 0.0, 1.0), -normalEC);
#endif
  czm_materialInput mi;
  mi.normalEC = normalEC;
  mi.positionToEyeEC = positionToEyeEC;
  mi.st = v_fx.xy;
  mi.str = vec3(v_fx.z, v_fx.w, 0.0);
  mi.tangentToEyeMatrix = mat3(czm_gammaCorrect(v_color).rgb, vec3(0.0), vec3(0.0));
  czm_material m = czm_getMaterial(mi);
  out_FragColor = czm_phong(normalize(positionToEyeEC), m, czm_lightDirectionEC);
}`;

// Procedural facades / roofs. u, v in metres (walls: along the facade / height above ground;
// roofs: building-aligned plan coordinates). All line patterns are anti-aliased with fwidth and
// fade to their mean coverage once they get smaller than a pixel (no moire at distance).
// Glass reflects the sky (fresnel, sky gradient from the sun / cloud state, sun glint, per-pane
// waviness); at night terminals and offices show lit rooms (interior mapping: fake parallax rooms
// behind each glazed cell) with warm / cool / dark variation, the airside face brightest. Seeds
// carry flags in their integer part: terminal walls +1 = airside, hangar doors = door height.
const MATERIAL = `
uniform vec3 u_skyZen;
uniform vec3 u_skyHor;
uniform vec3 u_sunCol;
uniform vec3 u_upW;
uniform float u_snow;
uniform float u_wet;
float apH(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float apVN(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(apH(i), apH(i + vec2(1.0, 0.0)), w.x), mix(apH(i + vec2(0.0, 1.0)), apH(i + vec2(1.0, 1.0)), w.x), w.y);
}
float apLines(float x, float p, float w) {
  float aa = max(fwidth(x), 1e-4);
  float d = abs(fract(x / p + 0.5) - 0.5) * p;
  float l = 1.0 - smoothstep(0.5 * w - 0.5 * aa, 0.5 * w + 0.5 * aa, d);
  return mix(l, w / p, clamp(aa * 1.5 / p, 0.0, 1.0));
}
float apBand(float x, float p, float a, float b) {
  float aa = max(fwidth(x) / p, 1e-4);
  float f = fract(x / p);
  float k = smoothstep(a - aa, a + aa, f) * (1.0 - smoothstep(b - aa, b + aa, f));
  return mix(k, b - a, clamp(aa * 1.5, 0.0, 1.0));
}
float apFade(float x, float scale) { return clamp(1.0 - fwidth(x) / scale, 0.0, 1.0); }
vec3 apLamp(float u, float v, float h, float spacing, float seed) {
  float cellU = floor(u / spacing + seed * 7.0);
  float on = step(0.45, apH(vec2(cellU, seed * 91.0)));
  float lu = (fract(u / spacing + seed * 7.0) - 0.5) * spacing;
  float lv = v - h;
  float lamp = exp(-(lu * lu + lv * lv) * 6.0);
  float wash = exp(-lu * lu * 0.12) * clamp(1.0 + lv / h, 0.0, 1.0) * step(lv, 0.0) * 0.32;
  vec3 tint = mix(vec3(1.0, 0.72, 0.42), vec3(0.85, 0.92, 1.0), step(0.5, fract(seed * 13.0)));
  return tint * on * (lamp * 2.5 + wash);
}
// sky / ground seen in a mirror: R = reflected ray (eye space), returns radiance; F = fresnel
vec3 apReflect(vec3 n, vec3 V, vec3 upEC, float F0, float day, out float F) {
  vec3 R = reflect(V, n);
  float z = dot(R, upEC);
  vec3 sky = mix(u_skyHor, u_skyZen, pow(clamp(z, 0.0, 1.0), 0.55));
  sky *= 1.0 - 0.35 * (1.0 - smoothstep(0.0, 0.06, z)); // distant skyline
  // below the horizon a facade mirrors the world: hazy distant land, then the sunlit apron in front
  float lightK = 0.45 + 0.55 * clamp(u_sunCol.g, 0.0, 1.0);
  vec3 far = mix(u_skyHor * 0.72, vec3(0.3, 0.33, 0.3) * lightK, 1.0 - smoothstep(-0.12, -0.01, z));
  vec3 nearG = vec3(0.46, 0.45, 0.42) * lightK;
  vec3 gnd = mix(far, nearG, 1.0 - smoothstep(-0.45, -0.12, z));
  gnd = mix(vec3(0.02, 0.022, 0.026) + u_skyHor * 0.3, gnd, day);
  vec3 c = mix(sky, gnd, 1.0 - smoothstep(-0.02, 0.0, z));
  float cosT = clamp(-dot(V, n), 0.0, 1.0);
  F = F0 + (1.0 - F0) * pow(1.0 - cosT, 5.0);
  float sd = max(dot(R, czm_sunDirectionEC), 0.0);
  c += u_sunCol * (pow(sd, 1400.0) * 30.0 + pow(sd, 80.0) * 0.4);
  return c;
}
// fake room behind a glazed cell (interior mapping). q: position in the cell (metres, origin at the
// cell's lower left), size: cell width / height, d: view ray in facade space (x along u, y up, z
// into the building). lit 0..1, lc = light colour; day = daylight level. Returns radiance.
vec3 apRoom(vec2 q, vec2 size, float depth, vec3 d, float rnd, float lit, vec3 lc, float day, float det) {
  d.z = max(d.z, 0.06);
  float tx = (d.x > 0.0 ? size.x - q.x : -q.x) / (abs(d.x) > 1e-4 ? d.x : 1e-4);
  float ty = (d.y > 0.0 ? size.y - q.y : -q.y) / (abs(d.y) > 1e-4 ? d.y : 1e-4);
  float tz = depth / d.z;
  // which surface the ray hits first (explicit comparisons: float equality is not reliable here)
  int face = 2;
  float t = tx;
  if (tz <= tx && tz <= ty) { face = 0; t = tz; } else if (ty <= tx) { face = 1; t = ty; }
  vec3 h = vec3(q, 0.0) + d * t;
  float k = clamp(h.z / depth, 0.0, 1.0);
  // grazing rays compress the room patterns: fade them by the hit point's pixel footprint
  det *= 1.0 - smoothstep(0.25, 0.7, max(fwidth(h.x), fwidth(h.z)));
  vec3 wall = mix(vec3(0.5, 0.46, 0.41), vec3(0.4, 0.44, 0.48), rnd);
  vec3 alb;
  float glow = 0.0;
  if (face == 0) {
    // back wall: shop fronts / gates / desks, a darker counter band
    alb = wall * mix(0.9, 0.75 + 0.3 * step(0.5, fract(h.x / 3.1 + rnd * 5.0)), det);
    alb *= mix(0.45, 1.0, smoothstep(0.85, 1.15, h.y));
    glow = 0.25 * mix(0.45, step(0.55, fract(h.x / 6.2 + rnd * 3.0)), det) * smoothstep(1.4, 1.8, h.y) * (1.0 - smoothstep(2.6, 2.9, h.y));
  } else if (face == 1) {
    if (d.y > 0.0) {
      // ceiling with rows of light panels
      float pz = smoothstep(0.7, 0.75, fract(h.z / 2.4 + 0.2)) * (1.0 - smoothstep(0.92, 0.97, fract(h.z / 2.4 + 0.2)));
      float px = step(0.18, fract(h.x / 1.6 + rnd));
      alb = vec3(0.72);
      glow = mix(0.5, pz * px * 3.2, det);
    } else {
      // polished floor: catches the ceiling lights
      alb = vec3(0.34, 0.33, 0.31) * (0.8 + 0.4 * rnd);
      glow = 0.18 * mix(0.5, step(0.5, fract(h.z / 2.4 + 0.45)), det);
    }
  } else {
    alb = wall * 0.8; // partitions
  }
  // light falls off toward the back of the room; daylight enters from the facade
  float lightK = max(lit, 0.035) * (0.85 + 0.3 * (1.0 - k));
  vec3 c = alb * (lc * lightK * 0.95 + vec3(0.3, 0.32, 0.34) * day * (1.0 - 0.6 * k)) + lc * glow * lit;
  return c;
}
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 base = materialInput.tangentToEyeMatrix[0];
  int s = int(materialInput.str.x + 0.5);
  // the seed is constant per wall, but interpolation adds ~1e-7 of noise that the hashes would
  // amplify into per-pixel speckle: quantise it (flags sit mid-bin, see buildings.js)
  float flag = floor(materialInput.str.y + 0.0004);
  float seed = (floor(fract(materialInput.str.y + 0.0004) * 2048.0) + 0.5) / 2048.0;
  float u = materialInput.st.x;
  float v = materialInput.st.y;
  vec3 col = base;
  float spec = 0.03;
  float shin = 8.0;
  vec3 emi = vec3(0.0);
  vec3 gl = glass.rgb * (0.82 + 0.36 * fract(seed * 7.31));
  // eye-space frame of the surface: up, along-facade tangent, view ray
  vec3 nEC = materialInput.normalEC;
  vec3 upEC = normalize(czm_viewRotation * u_upW);
  vec3 V = normalize(-materialInput.positionToEyeEC);
  float day = 1.0 - night;
  vec3 tEC = cross(upEC, nEC);
  tEC = length(tEC) > 1e-3 ? normalize(tEC) : vec3(1.0, 0.0, 0.0);
  vec3 vd = vec3(dot(V, tEC), dot(V, upEC), -dot(V, nEC));
  float dist = length(materialInput.positionToEyeEC);
  float nearK = 1.0 - smoothstep(1500.0, 4000.0, dist); // interiors fade to an average far away
  float fwm = max(fwidth(u), fwidth(v)); // metres per pixel
  float det = 1.0 - smoothstep(0.1, 0.4, fwm); // fine interior detail fades before it aliases
  vec3 warmC = vec3(1.0, 0.76, 0.5), neutC = vec3(1.0, 0.9, 0.76), coolC = vec3(0.84, 0.92, 1.0);
  if (s == 1) {
    // terminal curtain wall: glazed ground floor, continuous glass bands, mullions. Coated glass
    // mirrors the sky by day; at night the rooms behind it light up in zones (airside brightest)
    float airside = step(0.5, flag);
    float fh = 4.6 + floor(seed * 3.0) * 0.5;
    float gf = 1.0 - smoothstep(4.1, 4.3, v);
    float band = apBand(v - 4.3, fh, 0.16, 0.88) * step(4.3, v);
    float g = max(gf, band);
    float mull = apLines(u, 1.6, 0.095);
    float transom = apLines(v - 4.3 - fh * 0.52, fh, 0.08) * (1.0 - gf);
    float pane = apH(vec2(floor(u / 1.6), floor(v / fh)) + seed * 17.0);
    float pk = mix(0.35, 1.0, det);
    vec3 pn = normalize(nEC + (tEC * (pane - 0.5) * 0.1 + upEC * (fract(pane * 7.7) - 0.5) * 0.07) * pk);
    float F;
    vec3 refl = apReflect(pn, V, upEC, 0.3, day, F);
    // rooms: 6.4 m bays one storey high (the ground floor is a tall hall), lit in 32 m zones
    float cw = 6.4;
    float cellU = floor(u / cw);
    float row = gf > 0.5 ? -1.0 : floor((v - 4.3) / fh);
    float rnd = apH(vec2(cellU, row) + seed * 37.0);
    float rnd2 = apH(vec2(row, cellU) + seed * 11.0);
    float zone = apH(vec2(floor(cellU / 5.0), row) + seed * 5.0);
    float floorK = apH(vec2(row + 3.0, seed * 31.0));
    float lit;
    if (airside > 0.5) lit = zone < 0.08 ? 0.15 : (0.85 + 0.3 * rnd2) * (rnd < 0.05 ? 0.25 : 1.0);
    else lit = zone < 0.3 ? (rnd < 0.5 ? 0.0 : 0.25) : (rnd < 0.15 ? 0.08 : 0.55 + 0.4 * rnd2);
    lit *= row > -0.5 && floorK < 0.18 ? 0.25 : 1.0; // a closed floor
    vec3 lc = airside > 0.5 ? mix(neutC, coolC, step(0.75, zone)) : (zone < 0.62 ? warmC : mix(neutC, coolC, step(0.6, rnd2)));
    lit = mix(lit, airside > 0.5 ? 0.8 : 0.4, 1.0 - nearK);
    vec2 q = vec2(u - cellU * cw, gf > 0.5 ? v : v - 4.3 - row * fh);
    vec2 size = vec2(cw, gf > 0.5 ? 4.3 : fh);
    vec3 room = apRoom(q, size, gf > 0.5 ? 14.0 : 9.0, vd, rnd, lit * (0.12 + 0.88 * night), lc, day, det * nearK);
    vec3 tint = mix(vec3(1.0), gl * 1.9, 0.28);
    // + light scattered in the tinted glass / blinds (keeps the palette's glass colour by day)
    vec3 gcol = room * tint * (1.0 - F) + refl * F + gl * (0.2 * day + 0.02);
    col = mix(base, vec3(0.0), g);
    col = mix(col, base * 0.88, max(mull, transom) * g * 0.92);
    col = mix(col, base * 0.92, apLines(v - 4.3, fh, 0.2) * 0.75);
    emi = gcol * g * (1.0 - max(mull, transom) * 0.92);
    spec = 0.0; shin = 36.0;
  } else if (s == 2) {
    // office: punched windows on a 3.5 m storey grid
    float fh = 3.4 + fract(seed * 3.7) * 0.4;
    float wp = 2.6 + floor(fract(seed * 5.3) * 3.0) * 0.6;
    float g = apBand(v - 0.4, fh, 0.32, 0.8) * apBand(u, wp, 0.2, 0.8) * step(1.2, v);
    float F;
    float cellU = floor(u / wp), row = floor((v - 0.4) / fh);
    float pane = apH(vec2(cellU, row) + seed * 53.0);
    vec3 pn = normalize(nEC + tEC * (pane - 0.5) * 0.08 * mix(0.35, 1.0, det));
    vec3 refl = apReflect(pn, V, upEC, 0.24, day, F);
    float zone = apH(vec2(floor(cellU / 4.0), row) + seed * 19.0);
    float lit = zone < 0.45 ? (pane < 0.85 ? 0.0 : 0.5) : pane < 0.25 ? 0.0 : 0.6 + 0.5 * pane;
    lit = mix(lit, 0.35, 1.0 - nearK);
    vec3 lc = zone < 0.75 ? mix(warmC, neutC, step(0.6, pane)) : coolC;
    vec2 q = vec2(u - cellU * wp, v - 0.4 - row * fh);
    vec3 room = apRoom(q, vec2(wp, fh), 5.5, vd, pane, lit * (0.06 + 0.94 * night), lc, day, det * nearK);
    col = mix(base, vec3(0.0), g);
    emi = (room * mix(vec3(1.0), gl * 1.8, 0.25) * (1.0 - F) + refl * F + gl * (0.15 * day + 0.015)) * g;
    spec = 0.0; shin = 30.0;
  } else if (s == 3 || s == 4) {
    // cargo shed / hangar: ribbed metal cladding, concrete plinth, high strip windows, wall packs
    float rib = apLines(u, 0.9, 0.22);
    col = base * (1.0 - 0.14 * rib);
    col = mix(col, base * 0.68, 1.0 - smoothstep(1.15, 1.25, v));
    float sh = (s == 4) ? 7.0 : 5.6;
    float strip = step(0.45, fract(seed * 3.3)) * (smoothstep(sh - 0.05, sh + 0.05, v) - smoothstep(sh + 0.85, sh + 0.95, v));
    float F;
    vec3 refl = apReflect(nEC, V, upEC, 0.06, day, F);
    col = mix(col, gl * 0.35, strip);
    spec = 0.06; shin = 16.0;
    emi = night * (apLamp(u, v, 4.6, 16.0, seed) + warm.rgb * strip * 0.35 * step(0.55, apH(vec2(floor(u / 9.0), seed)))) + refl * F * strip;
  } else if (s == 5) {
    // parking garage: concrete deck edges, dark open storeys, columns
    float fh = 3.0;
    float slab = 1.0 - apBand(v, fh, 0.38, 0.97);
    float colm = apLines(u, 7.8, 0.5);
    float open = (1.0 - slab) * (1.0 - colm) * step(1.0, v);
    col = mix(base, base * 0.3, open);
    emi = night * open * vec3(1.0, 0.8, 0.5) * 0.35 * (0.6 + 0.4 * apH(vec2(floor(u / 7.8), floor(v / fh))));
  } else if (s == 6) {
    // tower cab glazing: strongly reflective by day, dim green-lit consoles at night
    float mull = apLines(u, 1.3, 0.12);
    float F;
    vec3 refl = apReflect(nEC, V, upEC, 0.26, day, F);
    vec3 inside = vec3(0.03, 0.05, 0.05) * day + night * vec3(0.3, 0.62, 0.55) * (0.5 + 0.5 * smoothstep(0.3, 0.9, fract(v * 0.6)));
    col = mix(vec3(0.0), base * 0.6, mull);
    emi = (inside * (1.0 - F) + refl * F) * (1.0 - mull);
    spec = 0.0; shin = 60.0;
  } else if (s == 7) {
    // hangar door: tall panels, washed by the lamps above it at night; some doors stand ajar
    float doorH = max(flag, 4.0);
    float p = apLines(u, 4.2, 0.12) + apLines(v, 5.5, 0.08) * 0.5;
    col = base * (1.0 - 0.3 * clamp(p, 0.0, 1.0));
    spec = 0.12; shin = 12.0;
    float lu = mod(u - 6.0 + 7.0, 14.0) - 7.0;
    float below = max(doorH + 1.4 - v, 0.0);
    float wash = exp(-lu * lu / (2.0 * pow(0.6 + 0.42 * below, 2.0))) / (1.0 + 0.045 * below * below);
    vec3 lampC = vec3(1.0, 0.9, 0.74);
    emi = night * col * lampC * wash * 1.35;
    // open section: bright hangar interior (cool metal-halide light, darker floor)
    float ajar = step(0.55, seed);
    float o0 = (0.15 + 0.5 * fract(seed * 5.3)) * 60.0, ow = 4.2 * (1.0 + floor(fract(seed * 9.7) * 3.0));
    float gap = ajar * step(o0, u) * step(u, o0 + ow) * step(v, doorH - 0.3);
    vec3 hall = mix(vec3(0.08, 0.08, 0.085), vec3(0.85, 0.92, 1.0) * (0.75 + 0.25 * smoothstep(0.0, doorH, v)), night);
    hall *= 0.7 + 0.3 * step(0.5, fract(u / 1.3));
    col = mix(col, vec3(0.02), gap);
    emi = mix(emi, hall * (0.6 + 0.4 * day), gap);
  } else if (s == 8) {
    // roller shutter / loading door
    col = base * (1.0 - 0.18 * apLines(v, 0.28, 0.07));
  } else if (s == 9) {
    // lamp head
    emi = night * vec3(1.0, 0.86, 0.62) * 1.6;
    col = base;
  } else if (s == 10) {
    // flat roof (membrane / concrete): faint panel patches
    float n = apH(floor(vec2(u, v) / 6.0) + seed * 17.0);
    col = base * (1.0 + (n - 0.5) * 0.035 * apFade(u, 3.0));
    float seam = max(apLines(u, 8.0, 0.09), apLines(v, 12.0, 0.09));
    col *= 1.0 - 0.075 * seam;
  } else if (s == 11) {
    // standing-seam metal roof
    col = base * (1.0 - 0.16 * apLines(u, 0.9, 0.18));
    spec = 0.18; shin = 20.0;
  } else if (s == 12) {
    // gravel ballast
    float n = apH(floor(vec2(u, v) * 3.0) + seed);
    col = base * (1.0 + (n - 0.5) * 0.22 * apFade(u, 0.4));
  } else if (s == 13) {
    // green (sedum) roof
    float n = apH(floor(vec2(u, v) / 1.6) + seed * 3.0);
    float n2 = apH(floor(vec2(u + 0.8, v) / 5.0) + seed * 5.0);
    col = base * (0.82 + 0.3 * mix(0.5, n, apFade(u, 1.0)) + 0.12 * n2);
  } else if (s == 14) {
    // photovoltaic panels: dark blue cells, silver frame lines
    float grid = max(apLines(u, 1.05, 0.035), apLines(v, 1.75, 0.045));
    float cells = max(apLines(u, 0.175, 0.012), apLines(v, 0.292, 0.012));
    float panel = apH(floor(vec2(u / 1.05, v / 1.75)) + seed * 31.0);
    col = base * (0.92 + 0.12 * panel);
    col = mix(col, vec3(0.48, 0.58, 0.63), cells * 0.24);
    col = mix(col, vec3(0.7, 0.74, 0.73), grid * 0.8);
    float F;
    vec3 refl = apReflect(nEC, V, upEC, 0.05, day, F);
    emi = refl * F * (1.0 - grid);
    spec = 0.26; shin = 45.0;
  } else if (s == 15) {
    // skylight glazing
    float mull = max(apLines(u, 1.2, 0.1), apLines(v, 2.4, 0.1));
    float F;
    vec3 refl = apReflect(nEC, V, upEC, 0.08, day, F);
    col = mix(base * 0.35, vec3(0.7, 0.76, 0.75), mull * 0.9);
    spec = 0.1; shin = 38.0;
    emi = (night * warm.rgb * 0.45 + refl * F) * (1.0 - mull);
  } else if (s == 17) {
    // small service building: few small windows, a door-height band
    float g = apBand(v - 0.9, 3.6, 0.25, 0.6) * apBand(u, 5.5, 0.4, 0.62) * step(1.0, v);
    float F;
    vec3 refl = apReflect(nEC, V, upEC, 0.07, day, F);
    col = mix(base, gl * 0.45, g);
    spec = 0.1 * g;
    float cell = apH(vec2(floor(u / 5.5), floor(v / 3.6)) + seed * 11.0);
    emi = night * (warm.rgb * g * step(0.65, cell) * 0.9 + apLamp(u, v, 3.2, 22.0, seed) * 0.7) + refl * F * g;
  }
  // weather on up-facing surfaces (roofs, canopies, car roofs, ground markings)
  float upness = dot(nEC, upEC);
  if (upness > 0.45 && (u_snow > 0.002 || u_wet > 0.01)) {
    float flatK = smoothstep(0.45, 0.92, upness);
    float n = apVN(vec2(u, v) * 0.35 + seed * 13.0) * 0.6 + apVN(vec2(u, v) * 1.7) * 0.4 * apFade(u, 1.0);
    float metal = (s == 11 || s == 14 || s == 15) ? 0.6 : 1.0;
    float cover = u_snow * flatK * metal;
    float sn = smoothstep(0.75 - cover * 0.8, 0.85 - cover * 0.8, n + 0.15) * min(1.0, cover * 2.0);
    col *= 1.0 - 0.22 * u_wet * flatK * (1.0 - sn);
    col = mix(col, vec3(0.9, 0.93, 0.97), sn);
    emi *= 1.0 - sn * 0.92;
    spec = mix(spec + 0.2 * u_wet * flatK, 0.0, sn);
    shin = mix(shin, 60.0, u_wet * flatK);
  }
  m.diffuse = col * (1.0 - 0.4 * night);
  m.specular = spec;
  m.shininess = shin;
  m.emission = emi;
  return m;
}`;

/** fallback weather / sky uniforms (scenes pass their own through detailAppearance's 2nd argument) */
function defaultDetailUniforms() {
  const u = {};
  const def = (k, get) => Object.defineProperty(u, k, { get, enumerable: true });
  const up = new Cesium.Cartesian3(0, 0, 1);
  def("u_skyZen", () => SURF.skyZen);
  def("u_skyHor", () => SURF.skyHor);
  def("u_sunCol", () => SURF.sunCol);
  def("u_snow", () => SURF.snow);
  def("u_wet", () => SURF.wet);
  // up at the camera (the diorama builds its own terminals around the viewed airport)
  def("u_upW", () => {
    const cam = globalThis.__radar?.viewer?.camera;
    return cam ? Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, up) : up;
  });
  return u;
}

/** material + appearance shared by every detail primitive of one airport scene. `uniforms`: the
 *  scene's weather / sky uniforms (surfaceFx detailUniforms) */
export function detailAppearance(glassColor, uniforms = null) {
  const material = new Cesium.Material({
    fabric: { uniforms: { night: 0, glass: glassColor, warm: new Cesium.Color(1, 0.84, 0.58, 1) }, source: MATERIAL },
    translucent: false,
  });
  const appearance = new Cesium.MaterialAppearance({
    material, translucent: false, closed: false, faceForward: true, flat: false,
    vertexShaderSource: VS, fragmentShaderSource: FS,
  });
  appearance.uniforms = uniforms || defaultDetailUniforms();
  return { material, appearance };
}

/** one (guarded, asynchronous) primitive per instance group of pre-built geometry */
export function detailPrimitive(instances, appearance, shadows) {
  return new GuardedPrimitive({
    geometryInstances: instances, appearance, allowPicking: false, compressVertices: false,
    vertexCacheOptimize: false, interleave: false, shadows,
  });
}

// ------------------------------------------------------------------ colour helpers
export const rgb = c => [Math.round(c.red * 255), Math.round(c.green * 255), Math.round(c.blue * 255)];
export const shade = (c, k) => [Math.min(255, Math.round(c[0] * k)), Math.min(255, Math.round(c[1] * k)), Math.min(255, Math.round(c[2] * k))];
export const mixc = (a, b, t) => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];

/** small deterministic PRNG (mulberry32) */
export function rng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hash2(x, y) {
  let h = Math.imul((Math.round(x * 10) | 0) ^ 0x27d4eb2d, 0x165667b1) ^ Math.imul((Math.round(y * 10) | 0) + 0x3c6ef372, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 13;
  return h >>> 0;
}

// ------------------------------------------------------------------ shader pre-warm
// the facade / roof material is a big program: compile it (body cast-only + near-detail variants,
// same primitive options as detailPrimitive) before the first airport needs it (core/prewarm.js)
if (typeof window !== "undefined") {
  const task = ["airport-detail", async h => {
    const cart = (x, y, z) => Cesium.Cartesian3.fromDegrees(x * 1e-5, y * 1e-5, z);
    const app = detailAppearance(Cesium.Color.WHITE).appearance;
    for (const shadows of [Cesium.ShadowMode.CAST_ONLY, Cesium.ShadowMode.ENABLED]) {
      const M = new Mesh(cart);
      M.at(0, 0);
      M.box(0, 0, 0, 1, 0.5, 0.5, 1, 0, [200, 200, 200], { s: ST.terminal });
      const geometry = M.geometry(M.chunks()[0], null);
      if (!geometry) return;
      await h.keep(new Cesium.Primitive({
        geometryInstances: new GeometryInstance({ geometry }), appearance: app, allowPicking: false, compressVertices: false,
        vertexCacheOptimize: false, interleave: false, shadows, asynchronous: false, cull: false,
      }));
    }
  }, { when: "low" }];
  try {
    if (window.__prewarm?.register) window.__prewarm.register(...task);
    else (window.__prewarmQueue ||= []).push(task);
  } catch { /* pre-warm is optional */ }
}
