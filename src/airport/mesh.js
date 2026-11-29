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
  constructor(tile) {
    this.tile = tile;
    this.n = 0; this.ni = 0;
    this.cv = 0; this.ci = 0;
    this.p = this.nm = this.f = null; this.c = null; this.i = null;
    this.growV(256); this.growI(384);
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
    this.i = this.i.slice(0, this.ni);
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
    if (this.ch.n >= CHUNK_VERTS) { this.ch = new Chunk(this.t); this.t.chunks.push(this.ch); }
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
    this.options = options;
    this.instances = options.geometryInstances;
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
const MATERIAL = `
float apH(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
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
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 base = materialInput.tangentToEyeMatrix[0];
  int s = int(materialInput.str.x + 0.5);
  float seed = materialInput.str.y;
  float u = materialInput.st.x;
  float v = materialInput.st.y;
  vec3 col = base;
  float spec = 0.03;
  float shin = 8.0;
  vec3 emi = vec3(0.0);
  vec3 gl = glass.rgb * (0.82 + 0.36 * fract(seed * 7.31));
  if (s == 1) {
    // terminal curtain wall: dark glazed ground floor, continuous glass bands, mullions
    float fh = 4.6 + floor(seed * 3.0) * 0.5;
    float gf = 1.0 - smoothstep(4.1, 4.3, v);
    float band = apBand(v - 4.3, fh, 0.16, 0.88) * step(4.3, v);
    float g = max(gf, band);
    float mull = apLines(u, 1.6, 0.095);
    float pane = apH(vec2(floor(u / 1.6), floor(v / fh)) + seed * 17.0);
    float sky = smoothstep(0.1, 0.9, fract((v - 4.3) / fh));
    vec3 gcol = gl * mix(0.82, 1.12, sky) * (0.95 + 0.10 * pane);
    gcol = mix(gcol, gl * (0.78 + 0.1 * pane), gf);
    col = mix(base, gcol, g);
    col = mix(col, base * 0.88, mull * g * 0.92);
    col = mix(col, base * 0.92, apLines(v - 4.3, fh, 0.2) * 0.75);
    spec = 0.32 * g; shin = 36.0;
    float cell = apH(vec2(floor(u / 6.4), floor((v - 4.3) / fh)) + seed * 37.0);
    emi = warm.rgb * g * (1.0 - mull * 0.8) * night * (cell < 0.5 ? 0.18 + 0.55 * cell : 0.02);
  } else if (s == 2) {
    // office: punched windows on a 3.5 m storey grid
    float fh = 3.4 + fract(seed * 3.7) * 0.4;
    float wp = 2.6 + floor(fract(seed * 5.3) * 3.0) * 0.6;
    float g = apBand(v - 0.4, fh, 0.32, 0.8) * apBand(u, wp, 0.2, 0.8) * step(1.2, v);
    col = mix(base, gl * 0.75, g);
    spec = 0.45 * g; shin = 30.0;
    float cell = apH(vec2(floor(u / wp), floor((v - 0.4) / fh)) + seed * 53.0);
    emi = warm.rgb * g * night * step(0.6, cell) * (0.45 + 0.55 * cell);
  } else if (s == 3 || s == 4) {
    // cargo shed / hangar: ribbed metal cladding, concrete plinth, high strip windows, wall packs
    float rib = apLines(u, 0.9, 0.22);
    col = base * (1.0 - 0.14 * rib);
    col = mix(col, base * 0.68, 1.0 - smoothstep(1.15, 1.25, v));
    float sh = (s == 4) ? 7.0 : 5.6;
    float strip = step(0.45, fract(seed * 3.3)) * (smoothstep(sh - 0.05, sh + 0.05, v) - smoothstep(sh + 0.85, sh + 0.95, v));
    col = mix(col, gl * 0.7, strip);
    spec = 0.06 + 0.35 * strip; shin = 16.0;
    emi = night * (apLamp(u, v, 4.6, 16.0, seed) + warm.rgb * strip * 0.12 * step(0.7, apH(vec2(floor(u / 9.0), seed))));
  } else if (s == 5) {
    // parking garage: concrete deck edges, dark open storeys, columns
    float fh = 3.0;
    float slab = 1.0 - apBand(v, fh, 0.38, 0.97);
    float colm = apLines(u, 7.8, 0.5);
    float open = (1.0 - slab) * (1.0 - colm) * step(1.0, v);
    col = mix(base, base * 0.3, open);
    emi = night * open * vec3(1.0, 0.8, 0.5) * 0.35 * (0.6 + 0.4 * apH(vec2(floor(u / 7.8), floor(v / fh))));
  } else if (s == 6) {
    // tower cab glazing
    float mull = apLines(u, 1.3, 0.12);
    col = mix(gl * 0.6, base * 0.6, mull);
    spec = 0.8; shin = 60.0;
    emi = night * vec3(0.55, 0.85, 0.75) * 0.45 * (1.0 - mull);
  } else if (s == 7) {
    // hangar door: tall panels
    float p = apLines(u, 4.2, 0.12) + apLines(v, 5.5, 0.08) * 0.5;
    col = base * (1.0 - 0.3 * clamp(p, 0.0, 1.0));
    spec = 0.12; shin = 12.0;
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
    spec = 0.26; shin = 45.0;
  } else if (s == 15) {
    // skylight glazing
    float mull = max(apLines(u, 1.2, 0.1), apLines(v, 2.4, 0.1));
    col = mix(base, vec3(0.7, 0.76, 0.75), mull * 0.9);
    spec = 0.38; shin = 38.0;
    emi = night * warm.rgb * 0.28 * (1.0 - mull);
  } else if (s == 17) {
    // small service building: few small windows, a door-height band
    float g = apBand(v - 0.9, 3.6, 0.25, 0.6) * apBand(u, 5.5, 0.4, 0.62) * step(1.0, v);
    col = mix(base, gl * 0.6, g);
    spec = 0.35 * g;
    float cell = apH(vec2(floor(u / 5.5), floor(v / 3.6)) + seed * 11.0);
    emi = night * (warm.rgb * g * step(0.75, cell) * 0.8 + apLamp(u, v, 3.2, 22.0, seed) * 0.7);
  }
  m.diffuse = col * (1.0 - 0.4 * night);
  m.specular = spec;
  m.shininess = shin;
  m.emission = emi;
  return m;
}`;

/** material + appearance shared by every detail primitive of one airport scene */
export function detailAppearance(glassColor) {
  const material = new Cesium.Material({
    fabric: { uniforms: { night: 0, glass: glassColor, warm: new Cesium.Color(1, 0.84, 0.58, 1) }, source: MATERIAL },
    translucent: false,
  });
  const appearance = new Cesium.MaterialAppearance({
    material, translucent: false, closed: false, faceForward: true, flat: false,
    vertexShaderSource: VS, fragmentShaderSource: FS,
  });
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
