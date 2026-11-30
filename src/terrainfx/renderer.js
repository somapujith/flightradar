// GPU side of the shore detailing: a custom Cesium primitive that draws every object type with
// hardware instancing (one base mesh per type, one instance buffer per type, one vertex array per
// 1 km chunk so chunks can be culled / LOD'ed by distance) plus the merged fence / seawall mesh.
// Shading: flat (derivative normals) low-poly look, wrapped sun + sky light, contact darkening at
// the ground and a night dim. Chain-link panels are a procedural wire mesh up close and a stable
// screen-door pattern further out (no transparency sorting needed).
import * as Cesium from "cesium";
import { rockMesh, blobMesh, treeMesh, reedMesh, boxMesh } from "./meshes.js";

const LOC = { position: 0, normal: 1, vcolor: 2, uvm: 3, iPos: 4, iScale: 5, iColor: 6 };

/** per type: mesh, shape noise, typical size (for the pixel-size LOD), distance clamps, ground AO */
export const TYPES = {
  rock: { mesh: rockMesh, disp: 0.3, size: 1.4, lo: 900, hi: 3200, ao: 0.68 },
  mound: { mesh: blobMesh, disp: 0.34, size: 4, lo: 1600, hi: 5200, ao: 0.72 },
  shrub: { mesh: blobMesh, disp: 0.4, size: 1.7, lo: 900, hi: 3400, ao: 0.62 },
  tree: { mesh: treeMesh, disp: 0.09, size: 8, lo: 2200, hi: 7000, ao: 0.75 },
  reed: { mesh: reedMesh, disp: 0, size: 1.3, lo: 600, hi: 2200, ao: 0.62, wind: 1 },
  post: { mesh: boxMesh, disp: 0, size: 1.1, lo: 700, hi: 2600, ao: 1 },
};
const MESH_LOD = { size: 1.8, lo: 800, hi: 2800 };
const TYPE_LIST = Object.entries(TYPES); // per-frame LOD loop: no entries() arrays per frame

const VS = `
in vec3 position;
in vec3 normal;
in vec4 vcolor;
in vec3 uvm;
in vec4 iPos;
in vec3 iScale;
in vec4 iColor;
uniform vec3 u_cam;
uniform float u_maxDist;
uniform float u_disp;
uniform float u_wind;
out vec3 v_posEC;
out vec3 v_col;
out vec3 v_uvm;
out float v_h;
float fx_h3(vec3 p) { p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419)); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float fx_n3(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(fx_h3(i), fx_h3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(fx_h3(i + vec3(0.0, 1.0, 0.0)), fx_h3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(fx_h3(i + vec3(0.0, 0.0, 1.0)), fx_h3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(fx_h3(i + vec3(0.0, 1.0, 1.0)), fx_h3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
void main() {
  vec3 p = position;
  float seed = fract(sin(dot(iPos.xy, vec2(12.9898, 78.233))) * 43758.5453);
  if (u_disp > 0.0 && dot(normal, normal) > 0.5) {
    float n = fx_n3(normal * 1.6 + seed * 23.0) * 0.6 + fx_n3(normal * 3.7 + seed * 41.0) * 0.4;
    p += normal * (n - 0.5) * 2.0 * u_disp;
  }
  vec3 sp = p * iScale;
  float d = distance(u_cam, iPos.xyz);
  sp *= 1.0 - smoothstep(u_maxDist * 0.72, u_maxDist, d);
  if (u_wind > 0.0) sp.xy += vec2(sin(u_wind * 1.7 + seed * 6.28), cos(u_wind * 1.3 + seed * 4.0)) * 0.07 * p.z * iScale.z;
  float c = cos(iPos.w), s = sin(iPos.w);
  vec3 w = vec3(c * sp.x - s * sp.y, s * sp.x + c * sp.y, sp.z) + iPos.xyz;
  vec4 ec = czm_modelView * vec4(w, 1.0);
  v_posEC = ec.xyz;
  v_col = vcolor.rgb * mix(vec3(1.0), iColor.rgb, vcolor.a);
  v_uvm = uvm;
  v_h = w.z + dot(w.xy, w.xy) / 12742017.6;   // height above the curved ground
  gl_Position = czm_projection * ec;
}`;

const FS = `
in vec3 v_posEC;
in vec3 v_col;
in vec3 v_uvm;
in float v_h;
uniform float u_night;
uniform float u_ao;
void main() {
  if (v_uvm.z > 0.5) { // chain-link
    vec2 uv = v_uvm.xy;
    vec2 fw = fwidth(uv);
    float px = max(max(fw.x, fw.y), 1e-5);
    if (px < 0.012) {
      vec2 q = vec2(uv.x + uv.y, uv.x - uv.y) / 0.07;
      vec2 g = abs(fract(q) - 0.5) * 0.07;
      if (min(g.x, g.y) > max(0.0035, px * 0.7)) discard;
    } else {
      float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      if (ign > 0.3) discard;
    }
  }
  vec3 n = normalize(cross(dFdx(v_posEC), dFdy(v_posEC)));
  if (dot(n, v_posEC) > 0.0) n = -n;
  vec3 up = normalize(czm_normal * vec3(0.0, 0.0, 1.0));
  vec3 L = normalize(czm_lightDirectionEC);
  float sunUp = smoothstep(-0.04, 0.15, dot(L, up));
  float ndl = max(dot(n, L), 0.0);
  float sky = 0.56 + 0.44 * dot(n, up);
  float ao = mix(u_ao, 1.0, smoothstep(-0.1, 0.4, v_h));
  vec3 col = v_col * ao * (0.6 * sky + 0.62 * ndl * sunUp + 0.12);
  col *= mix(1.0, 0.13, u_night);
  out_FragColor = vec4(col, 1.0);
}`;

export class ShoreRenderer {
  /** origin: {lat, lon}; data: worker result {types, mesh, stats} */
  constructor(scene, origin, data) {
    this.scene = scene;
    this.data = data;
    this.show = true;
    this.night = 0;
    this.time = 0;
    this.enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(origin.lon, origin.lat, 0));
    this.inv = Cesium.Matrix4.inverseTransformation(this.enu, new Cesium.Matrix4());
    this.camL = new Cesium.Cartesian3();
    this.lod = {};
    this.built = false;
    this.failed = false;
    this.cmds = []; // {cmd, type, c:[x,y,z], r}
    this.res = []; // GPU resources to destroy
    this.drawn = 0;
    this._destroyed = false;
  }

  // ---------------------------------------------------------------- GPU setup (lazy, first frame)
  build(context) {
    this.built = true;
    const sp = Cesium.ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: FS, attributeLocations: LOC });
    this.sp = sp;
    const rs = Cesium.RenderState.fromCache({ depthTest: { enabled: true }, depthMask: true, cull: { enabled: false } });
    const vbuf = typedArray => {
      const b = Cesium.Buffer.createVertexBuffer({ context, typedArray, usage: Cesium.BufferUsage.STATIC_DRAW });
      b.vertexArrayDestroyable = false;
      this.res.push(b);
      return b;
    };
    const ibuf = (typedArray, indexDatatype) => {
      const b = Cesium.Buffer.createIndexBuffer({ context, typedArray, usage: Cesium.BufferUsage.STATIC_DRAW, indexDatatype });
      b.vertexArrayDestroyable = false;
      this.res.push(b);
      return b;
    };
    const F = Cesium.ComponentDatatype.FLOAT, U8 = Cesium.ComponentDatatype.UNSIGNED_BYTE;
    const self = this;
    for (const [name, T] of Object.entries(TYPES)) {
      const d = this.data.types[name];
      if (!d || !d.count) continue;
      const m = T.mesh();
      const pos = vbuf(m.pos), nrm = vbuf(m.nrm), col = vbuf(m.col), idx = ibuf(m.idx, Cesium.IndexDatatype.UNSIGNED_SHORT);
      const inst = vbuf(new Uint8Array(d.buf));
      const lod = this.lod[name] = { maxDist: T.lo };
      const uniformMap = {
        u_cam: () => self.camL, u_maxDist: () => lod.maxDist, u_disp: () => T.disp, u_wind: () => (T.wind ? self.time : 0),
        u_night: () => self.night, u_ao: () => T.ao,
      };
      for (const ch of d.chunks) {
        if (!validChunk(ch)) continue;
        const off = ch.start * 32;
        const va = new Cesium.VertexArray({
          context,
          attributes: [
            { index: LOC.position, vertexBuffer: pos, componentsPerAttribute: 3, componentDatatype: F },
            { index: LOC.normal, vertexBuffer: nrm, componentsPerAttribute: 3, componentDatatype: F },
            { index: LOC.vcolor, vertexBuffer: col, componentsPerAttribute: 4, componentDatatype: U8, normalize: true },
            { index: LOC.uvm, value: [0, 0, 0], componentsPerAttribute: 3 },
            { index: LOC.iPos, vertexBuffer: inst, componentsPerAttribute: 4, componentDatatype: F, offsetInBytes: off, strideInBytes: 32, instanceDivisor: 1 },
            { index: LOC.iScale, vertexBuffer: inst, componentsPerAttribute: 3, componentDatatype: F, offsetInBytes: off + 16, strideInBytes: 32, instanceDivisor: 1 },
            { index: LOC.iColor, vertexBuffer: inst, componentsPerAttribute: 4, componentDatatype: U8, normalize: true, offsetInBytes: off + 28, strideInBytes: 32, instanceDivisor: 1 },
          ],
          indexBuffer: idx,
        });
        this.res.push(va);
        this.cmds.push({ type: name, c: ch.c, r: ch.r, cmd: this.command(va, sp, rs, uniformMap, ch, { instanceCount: ch.count }) });
      }
    }
    // merged static mesh (fences / walls)
    const M = this.data.mesh;
    if (M && M.ni > 0) {
      const pos = vbuf(new Float32Array(M.pos)), col = vbuf(new Uint8Array(M.col)), uvm = vbuf(new Float32Array(M.uvm));
      const idx = ibuf(new Uint32Array(M.idx), Cesium.IndexDatatype.UNSIGNED_INT);
      const one = new ArrayBuffer(32);
      new Float32Array(one).set([0, 0, 0, 0, 1, 1, 1]);
      new Uint8Array(one).set([255, 255, 255, 255], 28);
      const inst = vbuf(new Uint8Array(one));
      const va = new Cesium.VertexArray({
        context,
        attributes: [
          { index: LOC.position, vertexBuffer: pos, componentsPerAttribute: 3, componentDatatype: F },
          { index: LOC.normal, value: [0, 0, 0], componentsPerAttribute: 3 },
          { index: LOC.vcolor, vertexBuffer: col, componentsPerAttribute: 4, componentDatatype: U8, normalize: true },
          { index: LOC.uvm, vertexBuffer: uvm, componentsPerAttribute: 3, componentDatatype: F },
          { index: LOC.iPos, vertexBuffer: inst, componentsPerAttribute: 4, componentDatatype: F, offsetInBytes: 0, strideInBytes: 32, instanceDivisor: 1 },
          { index: LOC.iScale, vertexBuffer: inst, componentsPerAttribute: 3, componentDatatype: F, offsetInBytes: 16, strideInBytes: 32, instanceDivisor: 1 },
          { index: LOC.iColor, vertexBuffer: inst, componentsPerAttribute: 4, componentDatatype: U8, normalize: true, offsetInBytes: 28, strideInBytes: 32, instanceDivisor: 1 },
        ],
        indexBuffer: idx,
      });
      this.res.push(va);
      const lod = this.lod.mesh = { maxDist: MESH_LOD.lo };
      const uniformMap = {
        u_cam: () => self.camL, u_maxDist: () => 1e9, u_disp: () => 0, u_wind: () => 0, u_night: () => self.night, u_ao: () => 0.85,
      };
      for (const ch of M.chunks) {
        if (!validChunk(ch)) continue;
        this.cmds.push({ type: "mesh", c: ch.c, r: ch.r, cmd: this.command(va, sp, rs, uniformMap, ch, { instanceCount: 1, offset: ch.start, count: ch.count }), lod });
      }
    }
  }

  command(va, sp, rs, uniformMap, ch, extra) {
    const cWC = Cesium.Matrix4.multiplyByPoint(this.enu, new Cesium.Cartesian3(ch.c[0], ch.c[1], ch.c[2]), new Cesium.Cartesian3());
    return new Cesium.DrawCommand({
      vertexArray: va, shaderProgram: sp, renderState: rs, uniformMap, owner: this,
      primitiveType: Cesium.PrimitiveType.TRIANGLES, pass: Cesium.Pass.OPAQUE, modelMatrix: this.enu,
      boundingVolume: new Cesium.BoundingSphere(cWC, ch.r), cull: true, castShadows: false, receiveShadows: false,
      ...extra,
    });
  }

  // ---------------------------------------------------------------- per frame
  update(frameState) {
    if (!this.show || this.failed || this._destroyed || !frameState.passes.render) return;
    try {
      if (!this.built) {
        try { this.build(frameState.context); }
        finally { this.data = null; } // uploaded: the instance / mesh arrays (MBs) now live on the GPU only
      }
      const cam = frameState.camera;
      Cesium.Matrix4.multiplyByPoint(this.inv, cam.positionWC, this.camL);
      // LOD: hide each type once it shrinks below ~0.9 px (depends on the lens: diorama = 34°)
      const fovy = cam.frustum?.fovy || 1.0;
      const pxPerRad = (frameState.context.drawingBufferHeight || 900) / fovy;
      for (const [name, T] of TYPE_LIST) if (this.lod[name]) this.lod[name].maxDist = Cesium.Math.clamp((T.size * pxPerRad) / 0.9, T.lo, T.hi);
      if (this.lod.mesh) this.lod.mesh.maxDist = Cesium.Math.clamp((MESH_LOD.size * pxPerRad) / 0.9, MESH_LOD.lo, MESH_LOD.hi);
      const cx = this.camL.x, cy = this.camL.y, cz = this.camL.z;
      let n = 0;
      for (const e of this.cmds) {
        const lim = (e.lod || this.lod[e.type]).maxDist;
        const d = Math.hypot(e.c[0] - cx, e.c[1] - cy, e.c[2] - cz) - e.r;
        if (d > lim) continue;
        frameState.commandList.push(e.cmd);
        n++;
      }
      this.drawn = n;
    } catch (err) {
      this.failed = true;
      console.warn("[terrainfx] render disabled:", err?.message || err);
    }
  }

  isDestroyed() { return this._destroyed; }
  destroy() {
    if (this._destroyed) return undefined;
    this._destroyed = true;
    for (const r of this.res.reverse()) { try { r.destroy(); } catch { /* already gone */ } }
    try { this.sp?.destroy(); } catch { /* cached program */ }
    this.res = []; this.cmds = [];
    return Cesium.destroyObject(this);
  }
}

/** a chunk must have a finite bounding sphere (NaNs there break Cesium's frustum split) */
function validChunk(ch) {
  return ch && ch.count > 0 && Array.isArray(ch.c) && ch.c.every(Number.isFinite) && Number.isFinite(ch.r) && ch.r > 0 && ch.r < 5e4 && Math.hypot(ch.c[0], ch.c[1]) < 5e4;
}
