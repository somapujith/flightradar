// One-draw-call instanced box renderer for city life (cars, buses, trucks, train cars, guideways).
// Every box is a GPU instance of a unit box (5 faces, no bottom) with per-instance centre, heading,
// size and colour; the CPU only writes 36 bytes per box per frame into a reused ArrayBuffer.
// Positions are in a local ENU frame (metres) around the airport and the command's modelMatrix
// carries the ENU->ECEF transform, so float precision is never an issue.
// Far away boxes are grown in the vertex shader to stay ~1.5 px wide (tinysfo-like dashes).
import * as Cesium from "cesium";

const {
  Buffer, BufferUsage, VertexArray, ShaderProgram, RenderState, DrawCommand, Pass, ComponentDatatype,
  PrimitiveType, IndexDatatype, BoundingSphere, Matrix4,
} = Cesium;

const STRIDE = 36; // bytes per instance: vec4 pos(x,y,z,lz) + vec4 dir(fx,fy,lx,ly) + ubyte4 colour(rgb, emissive)
const FLOATS = 9;

const VS = `
in vec3 position;
in vec3 normal;
in vec4 a_pos;
in vec4 a_dir;
in vec4 a_col;
uniform float u_bright;
uniform float u_grow;
out vec4 v_color;
void main() {
  vec2 f = a_dir.xy;
  vec2 l = vec2(-f.y, f.x);
  vec3 size = vec3(a_dir.z, a_dir.w, a_pos.w);
  // keep far boxes visible: at least ~u_grow px wide
  vec4 cEC = czm_modelView * vec4(a_pos.xyz, 1.0);
  float mpp = czm_metersPerPixel(cEC);
  float k = clamp(u_grow * mpp / max(size.y, 0.5), 1.0, 6.0);
  vec3 lp = position * size * vec3(k, k, mix(1.0, k, 0.35));
  vec3 p = a_pos.xyz + vec3(f * lp.x + l * lp.y, lp.z);
  vec3 n = vec3(f * normal.x + l * normal.y, normal.z);
  vec3 nEC = normalize(czm_normal * n);
  float d = max(dot(nEC, czm_lightDirectionEC), 0.0);
  float lit = (0.52 + 0.62 * d) * u_bright;
  float e = a_col.a;
  v_color = vec4(a_col.rgb * mix(lit, 1.25, e), 1.0);
  gl_Position = czm_modelViewProjection * vec4(p, 1.0);
}`;
const FS = `
in vec4 v_color;
void main() { out_FragColor = v_color; }`;

// unit box: x,y in [-0.5,0.5], z in [0,1]; faces: top, +x, -x, +y, -y
function unitBox() {
  const pos = [], nor = [], idx = [];
  const face = (n, corners) => {
    const b = pos.length / 3;
    for (const c of corners) { pos.push(...c); nor.push(...n); }
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  };
  const h = 0.5;
  face([0, 0, 1], [[-h, -h, 1], [h, -h, 1], [h, h, 1], [-h, h, 1]]);
  face([1, 0, 0], [[h, -h, 0], [h, h, 0], [h, h, 1], [h, -h, 1]]);
  face([-1, 0, 0], [[-h, h, 0], [-h, -h, 0], [-h, -h, 1], [-h, h, 1]]);
  face([0, 1, 0], [[h, h, 0], [-h, h, 0], [-h, h, 1], [h, h, 1]]);
  face([0, -1, 0], [[-h, -h, 0], [h, -h, 0], [h, -h, 1], [-h, -h, 1]]);
  return { pos: new Float32Array(pos), nor: new Float32Array(nor), idx: new Uint16Array(idx) };
}

export class BoxMesh {
  constructor(capacity, enuToFixed, radius = 12000) {
    this.capacity = capacity;
    this.ab = new ArrayBuffer(capacity * STRIDE);
    this.f32 = new Float32Array(this.ab);
    this.u8 = new Uint8Array(this.ab);
    this.count = 0;
    this.show = true;
    this.bright = 1;
    this.grow = 1.6;
    this.dirty = true;
    this.modelMatrix = Matrix4.clone(enuToFixed);
    const center = Matrix4.getTranslation(enuToFixed, new Cesium.Cartesian3());
    this.bounds = new BoundingSphere(center, radius);
    this._cmd = null;
    this._destroyed = false;
    this._views = new Map();
  }

  begin() { this.count = 0; }

  /** add one box; (x,y,z)= bottom-centre in ENU metres, (fx,fy)= unit heading, lx/ly/lz size, rgb 0..255, e emissive 0..255 */
  box(x, y, z, fx, fy, lx, ly, lz, r, g, b, e) {
    const i = this.count;
    if (i >= this.capacity) return;
    this.count = i + 1;
    const o = i * FLOATS, f = this.f32;
    f[o] = x; f[o + 1] = y; f[o + 2] = z; f[o + 3] = lz;
    f[o + 4] = fx; f[o + 5] = fy; f[o + 6] = lx; f[o + 7] = ly;
    const c = o * 4 + 32, u = this.u8;
    u[c] = r; u[c + 1] = g; u[c + 2] = b; u[c + 3] = e;
  }

  end() { this.dirty = true; }

  _create(context) {
    const ub = unitBox();
    const vbPos = Buffer.createVertexBuffer({ context, typedArray: ub.pos, usage: BufferUsage.STATIC_DRAW });
    const vbNor = Buffer.createVertexBuffer({ context, typedArray: ub.nor, usage: BufferUsage.STATIC_DRAW });
    const ib = Buffer.createIndexBuffer({ context, typedArray: ub.idx, usage: BufferUsage.STATIC_DRAW, indexDatatype: IndexDatatype.UNSIGNED_SHORT });
    this._inst = Buffer.createVertexBuffer({ context, sizeInBytes: this.capacity * STRIDE, usage: BufferUsage.DYNAMIC_DRAW });
    const F = ComponentDatatype.FLOAT;
    const attributeLocations = { position: 0, normal: 1, a_pos: 2, a_dir: 3, a_col: 4 };
    this._va = new VertexArray({
      context,
      indexBuffer: ib,
      attributes: [
        { index: 0, vertexBuffer: vbPos, componentsPerAttribute: 3, componentDatatype: F },
        { index: 1, vertexBuffer: vbNor, componentsPerAttribute: 3, componentDatatype: F },
        { index: 2, vertexBuffer: this._inst, componentsPerAttribute: 4, componentDatatype: F, offsetInBytes: 0, strideInBytes: STRIDE, instanceDivisor: 1 },
        { index: 3, vertexBuffer: this._inst, componentsPerAttribute: 4, componentDatatype: F, offsetInBytes: 16, strideInBytes: STRIDE, instanceDivisor: 1 },
        { index: 4, vertexBuffer: this._inst, componentsPerAttribute: 4, componentDatatype: ComponentDatatype.UNSIGNED_BYTE, normalize: true, offsetInBytes: 32, strideInBytes: STRIDE, instanceDivisor: 1 },
      ],
    });
    this._sp = ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: FS, attributeLocations });
    this._rs = RenderState.fromCache({ depthTest: { enabled: true }, depthMask: true, cull: { enabled: true } });
    const self = this;
    this._cmd = new DrawCommand({
      owner: this, primitiveType: PrimitiveType.TRIANGLES, vertexArray: this._va, shaderProgram: this._sp,
      renderState: this._rs, pass: Pass.OPAQUE, modelMatrix: this.modelMatrix, boundingVolume: this.bounds,
      count: ub.idx.length, instanceCount: 0,
      uniformMap: { u_bright: () => self.bright, u_grow: () => self.grow },
    });
  }

  update(frameState) {
    if (this._destroyed || !this.show || !frameState.passes.render) return;
    if (!this._cmd) this._create(frameState.context);
    if (this.dirty) {
      this.dirty = false;
      if (this.count > 0) {
        // reuse one view per size bucket (64 boxes) so steady state allocates nothing
        const n = Math.min(this.capacity, Math.ceil(this.count / 64) * 64);
        let v = this._views.get(n);
        if (!v) { v = new Uint8Array(this.ab, 0, n * STRIDE); this._views.set(n, v); }
        this._inst.copyFromArrayView(v, 0);
      }
    }
    if (this.count <= 0) return;
    this._cmd.instanceCount = this.count;
    frameState.commandList.push(this._cmd);
  }

  isDestroyed() { return this._destroyed; }
  destroy() {
    this._destroyed = true;
    this._va?.destroy();
    this._sp?.destroy();
    return Cesium.destroyObject(this);
  }
}
