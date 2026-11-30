// GPU particle batch for the aircraft effects (tyre smoke, runway spray, engine-blown mist, rain mist,
// wingtip / flap-tip vortex condensation, over-wing vapour). One instanced draw for every particle:
// the CPU only writes a particle once, when it is born (ring buffer, one bufferSubData per frame for
// the freshly written range); motion (linear drag towards wind + buoyancy / droplet fall), growth,
// fading, ground contact and lighting all run in the vertex / fragment shader from the birth record.
// Dead slots collapse in the vertex shader. No ParticleSystem, nothing NaN can reach Cesium: every
// number is sanitised on the way in and the bounding sphere is rebuilt from finite values only.
import * as Cesium from "cesium";

const {
  Buffer, BufferUsage, VertexArray, ShaderProgram, RenderState, DrawCommand, Pass, BlendingState,
  ComponentDatatype, IndexDatatype, PrimitiveType, BoundingSphere, Cartesian3, Matrix4,
} = Cesium;

export const KIND = { SMOKE: 0, SPRAY: 1, MIST: 2, VORTEX: 3, VAPOR: 4 };
const FLOATS = 16; // per particle (4 x vec4)
const BYTES = FLOATS * 4;
const fin = v => (v === v && v !== Infinity && v !== -Infinity ? v : 0);

const VS = /* glsl */ `
in vec2 a_corner;
in vec4 a_p0; // rel pos (to system centre), birth
in vec4 a_p1; // velocity (ECEF m/s), life
in vec4 a_p2; // size0, size1, height above ground at birth, seed
in vec4 a_p3; // kind, alpha0, tint, extra (stretch / spin)
uniform vec3 u_cEye;   // system centre - camera (ECEF, m)
uniform vec4 u_up;     // local up at the centre, xyz; w = time (s)
uniform vec4 u_wind;   // wind (ECEF m/s), w = minimum valid birth
uniform vec4 u_view;   // near fade start, near fade end, max sprite px, pixel scale (2 tan(fov/2) / height)
uniform float u_dbg;
out vec2 v_q;
out vec4 v_c;          // albedo rgb, alpha
out vec4 v_m;          // seed, roughness, soft-ground height (m, interpolated), sprite size
out vec3 v_l;          // light direction in sprite space

const vec3 HIDE = vec3(0.0, 0.0, 2.0);

void main() {
  float t = u_up.w;
  float birth = a_p0.w, life = a_p1.w;
  float age = t - birth;
  int kind = int(a_p3.x + 0.5);
  if (life <= 0.0 || age < 0.0 || age > life || birth < u_wind.w) { gl_Position = vec4(HIDE, 1.0); return; }

  // kind table: drag time constant, vertical terminal speed (+ = rise), growth time, albedo, roughness
  float tau = 0.6, vterm = 0.0, gtau = 1.2, rough = 0.6, fadeIn = 0.08;
  vec3 alb = vec3(0.9);
  if (kind == 0) { tau = 0.45; vterm = 1.1; gtau = 1.6; alb = vec3(0.72, 0.73, 0.76); rough = 0.85; fadeIn = 0.05; }
  else if (kind == 1) { tau = 0.55; vterm = -5.5; gtau = 0.55; alb = vec3(0.86, 0.89, 0.93); rough = 0.9; fadeIn = 0.03; }
  else if (kind == 2) { tau = 1.4; vterm = 0.15; gtau = 1.8; alb = vec3(0.90, 0.92, 0.95); rough = 0.55; fadeIn = 0.25; }
  else if (kind == 3) { tau = 0.35; vterm = -0.6; gtau = 0.45; alb = vec3(0.97, 0.98, 1.0); rough = 0.35; fadeIn = 0.04; }
  else { tau = 40.0; vterm = 0.0; gtau = 0.12; alb = vec3(0.97, 0.98, 1.0); rough = 0.25; fadeIn = 0.03; }
  alb *= a_p3.z;

  vec3 up = u_up.xyz;
  // linear drag towards the terminal velocity u (wind + rise / fall): exact solution
  vec3 u = u_wind.xyz + up * vterm;
  float k = tau * (1.0 - exp(-age / tau));
  vec3 disp = u * age + (a_p1.xyz - u) * k;
  float s0 = a_p2.x, s1 = a_p2.y;
  float size = s0 + (s1 - s0) * (1.0 - exp(-age / gtau));

  // ground contact: particles settle on the ground instead of sinking through it
  float hag = a_p2.z + dot(disp, up);
  float floorH = size * 0.28;
  if (a_p2.z > -0.5 && hag < floorH) { disp += up * (floorH - hag); hag = floorH; }

  // vortex condensation: a thin twisting tube along its flight path
  float seed = a_p2.w;
  vec3 relEye = u_cEye + a_p0.xyz + disp;
  vec3 pe = (czm_modelViewRelativeToEye * vec4(relEye, 1.0)).xyz;
  float dist = length(pe);
  if (kind == 3) {
    // coherent corkscrew: the phase follows the birth time, so neighbours twist together
    float ang = a_p0.w * 21.0 + age * 7.0;
    vec3 ax = normalize(czm_viewRotation * (length(a_p1.xyz) > 0.01 ? a_p1.xyz : up));
    vec3 side = normalize(cross(ax, vec3(0.0, 0.0, 1.0)) + 1e-4);
    vec3 side2 = cross(ax, side);
    pe += (side * cos(ang) + side2 * sin(ang)) * (0.08 + 0.3 * age) * s1;
  }

  // alpha envelope
  float a = a_p3.y * smoothstep(0.0, fadeIn, age);
  float x = age / life;
  if (kind == 0) a *= (1.0 - smoothstep(0.25, 1.0, x)) * (1.0 - 0.35 * smoothstep(0.0, 0.3, x));
  else if (kind == 1) a *= pow(1.0 - x, 1.6);
  else if (kind == 2) a *= 1.0 - smoothstep(0.35, 1.0, x);
  else if (kind == 3) a *= pow(1.0 - x, 1.3);
  else a *= 1.0 - smoothstep(0.4, 1.0, x);

  // near-camera fade (no screen-filling sprites) and a screen-size cap
  a *= smoothstep(u_view.x * size, u_view.y * size, dist);
  float mpp = max(dist * u_view.w, 1e-4);
  float px = size / mpp;
  // fill-rate guard: sprites that grow huge on screen (camera inside the cloud) fade away
  a *= 1.0 - smoothstep(u_view.z * 0.5, u_view.z, px);
  if (px < 1.2) { a *= px / 1.2; size = 1.2 * mpp; }
  if (u_dbg > 0.5 && u_dbg < 1.5) a = 1.0;
  if (a < 0.003) { gl_Position = vec4(HIDE, 1.0); return; }

  // sprite basis in eye space: camera facing, rotated; vortex / vapour stretched along their motion
  float rot = seed * 6.2832 + (a_p3.w > 0.0 ? 0.0 : age * (seed - 0.5) * 0.8);
  vec2 bx = vec2(cos(rot), sin(rot));
  vec2 by = vec2(-bx.y, bx.x);
  float sx = size, sy = size;
  if (a_p3.w > 1.0) {
    vec3 ve = czm_viewRotation * (length(a_p1.xyz) > 0.01 ? a_p1.xyz : up);
    vec2 d2 = ve.xy - pe.xy * dot(ve, pe) / max(dist * dist, 1e-3);
    float l = length(d2);
    if (l > 1e-4) { bx = d2 / l; by = vec2(-bx.y, bx.x); }
    sx = size * max(1.0, a_p3.w);
    sy = size * (kind == 4 ? 0.55 : 1.0);
  }
  vec3 corner = vec3(bx * a_corner.x * sx + by * a_corner.y * sy, 0.0);
  vec3 p = pe + corner * 0.5;
  gl_Position = czm_projection * vec4(p, 1.0);

  // soft ground: height of this corner above the ground (interpolated per fragment)
  vec3 cornerWC = czm_inverseViewRotation * corner * 0.5;
  float hCorner = a_p2.z > -0.5 ? hag + dot(cornerWC, up) : 1e4;

  vec3 L = czm_lightDirectionEC;
  v_l = vec3(dot(L.xy, bx), dot(L.xy, by), L.z);
  v_q = a_corner;
  v_c = vec4(alb, a);
  v_m = vec4(seed, rough, hCorner, size);
}
`;

const FS = /* glsl */ `
in vec2 v_q;
in vec4 v_c;
in vec4 v_m;
in vec3 v_l;
uniform vec4 u_amb; // ambient rgb, sun factor
uniform float u_hdr;
uniform float u_dbg;

float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), w.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), w.x), w.y);
}

void main() {
  float r2 = dot(v_q, v_q);
  if (u_dbg > 0.5 && u_dbg < 1.5) { out_FragColor = vec4(1.0, 0.0, 0.0, 1.0); return; }
  if (r2 >= 1.0) discard;
  vec2 o = vec2(v_m.x * 37.0, v_m.x * 91.0);
  float n = vn(v_q * 2.3 + o) * 0.62 + vn(v_q * 5.1 + o.yx) * 0.38;
  float d = 1.0 - smoothstep(0.15, 1.0, r2 + (n - 0.5) * v_m.y);
  float a = v_c.a * d;
  // soft contact with the ground plane
  float soft = smoothstep(0.0, max(0.25 * v_m.w, 0.15), v_m.z);
  if (u_dbg > 2.5) { out_FragColor = vec4(v_c.a * 2.0, soft, clamp(v_m.z / 10.0, 0.0, 1.0), 1.0); return; }
  a *= soft;
  if (a < 0.002) discard;
  // fake spherical normal: lit side / shaded side of the puff
  vec3 N = normalize(vec3(v_q * 0.85, sqrt(max(0.0, 1.0 - r2)) + 0.35));
  float lam = clamp(dot(N, normalize(v_l)) * 0.5 + 0.55, 0.0, 1.0);
  vec3 sun = czm_lightColor;
#ifdef HDR
  sun = czm_lightColorHdr;
#endif
  vec3 col = v_c.rgb * (u_amb.rgb + sun * lam * u_amb.w) * (0.92 + 0.16 * n);
  col = czm_gammaCorrect(col);
#ifdef HDR
  col *= u_hdr;
#endif
  if (u_dbg > 1.5) { out_FragColor = vec4(col, 1.0); return; }
  out_FragColor = vec4(col, clamp(a, 0.0, 1.0));
}
`;

const scratchC = new Cartesian3();

export class ParticleBatch {
  /** @param {Cesium.Scene} scene  @param {number} cap maximum particles (ring buffer) */
  constructor(scene, cap) {
    this.scene = scene;
    this.cap = cap;
    this.limit = cap; // active part of the ring (quality tier)
    this.data = new Float32Array(cap * FLOATS);
    this.head = 0; // next slot to write
    this.used = 0; // slots ever written (draw count until the ring has wrapped)
    this.dirtyLo = Infinity; this.dirtyHi = -1; this.dirtyWrap = false;
    this.center = new Cartesian3(NaN, NaN, NaN);
    this.up = new Cartesian3(0, 0, 1);
    this.lastDeath = -1; // time (s) after which every particle is dead
    this.minBirth = -1e9;
    this.time = 0;
    this.wind = new Cartesian3();
    this.ambient = new Cesium.Cartesian4(0.35, 0.38, 0.42, 1);
    this.view = new Cesium.Cartesian4(1.2, 3.0, 420, 0.001);
    this.hdrGain = 1.5;
    this.debug = 0;
    this.show = true;
    this.broken = false;
    this.stats = { spawned: 0, drawn: 0 };
    // bounding sphere of what was spawned recently (finite values only)
    this.bMin = new Cartesian3(Infinity, Infinity, Infinity);
    this.bMax = new Cartesian3(-Infinity, -Infinity, -Infinity);
    this.bs = new BoundingSphere(new Cartesian3(), 1);
    this.cEye = new Cartesian3();
    this.upT = new Cesium.Cartesian4();
    this.windT = new Cesium.Cartesian4();
    this._cmd = null;
  }

  /** (re)centre the batch: kills every particle; called when the camera moved far away */
  recenter(pos) {
    Cartesian3.clone(pos, this.center);
    Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(pos, this.up);
    this.minBirth = this.time + 1e-3;
    this.lastDeath = -1;
    this.bMin.x = this.bMin.y = this.bMin.z = Infinity;
    this.bMax.x = this.bMax.y = this.bMax.z = -Infinity;
  }

  /** true when any particle can still be alive */
  get alive() { return this.lastDeath > this.time; }

  /**
   * Writes one particle. Position in ECEF (m), velocity ECEF (m/s). Returns false when not written.
   * h0: height above the ground at birth (m), or -1 for "not ground relative".
   */
  spawn(px, py, pz, vx, vy, vz, life, s0, s1, h0, kind, alpha, tint, extra, seed) {
    const cx = this.center.x;
    if (!(cx === cx)) return false;
    const rx = px - cx, ry = py - this.center.y, rz = pz - this.center.z;
    if (!(rx * rx + ry * ry + rz * rz < 4e10) || !(life > 0) || !(life < 120)) return false; // > 200 km or bad input
    const i = this.head;
    const o = i * FLOATS, d = this.data;
    d[o] = rx; d[o + 1] = ry; d[o + 2] = rz; d[o + 3] = this.time;
    d[o + 4] = fin(vx); d[o + 5] = fin(vy); d[o + 6] = fin(vz); d[o + 7] = life;
    d[o + 8] = Math.max(0.01, fin(s0)); d[o + 9] = Math.max(0.01, fin(s1)); d[o + 10] = fin(h0); d[o + 11] = seed === undefined ? Math.random() : fin(seed);
    d[o + 12] = kind; d[o + 13] = Math.min(1, Math.max(0, fin(alpha))); d[o + 14] = Math.max(0, fin(tint)); d[o + 15] = fin(extra);
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
    this.head = i + 1 >= this.limit ? 0 : i + 1;
    if (this.head === 0) this.dirtyWrap = true;
    if (this.used < this.limit) this.used++;
    const death = this.time + life;
    if (death > this.lastDeath) this.lastDeath = death;
    // bounds (relative to the centre) grown by how far particles can travel / grow
    const r = s1 + Math.abs(vx) * 0.8 + Math.abs(vy) * 0.8 + Math.abs(vz) * 0.8 + 30;
    if (rx - r < this.bMin.x) this.bMin.x = rx - r; if (rx + r > this.bMax.x) this.bMax.x = rx + r;
    if (ry - r < this.bMin.y) this.bMin.y = ry - r; if (ry + r > this.bMax.y) this.bMax.y = ry + r;
    if (rz - r < this.bMin.z) this.bMin.z = rz - r; if (rz + r > this.bMax.z) this.bMax.z = rz + r;
    this.stats.spawned++;
    return true;
  }

  setLimit(n) {
    n = Math.max(0, Math.min(this.cap, n | 0));
    if (n === this.limit) return;
    this.limit = n;
    this.head = 0; this.used = 0;
    this.minBirth = this.time + 1e-3; // old slots may lie beyond the new limit: start over
    this.lastDeath = -1;
  }

  createResources(context) {
    const quad = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
    this.quadVb = Buffer.createVertexBuffer({ context, typedArray: quad, usage: BufferUsage.STATIC_DRAW });
    this.vb = Buffer.createVertexBuffer({ context, sizeInBytes: this.cap * BYTES, usage: BufferUsage.DYNAMIC_DRAW });
    this.ib = Buffer.createIndexBuffer({ context, typedArray: new Uint16Array([0, 1, 2, 0, 2, 3]), usage: BufferUsage.STATIC_DRAW, indexDatatype: IndexDatatype.UNSIGNED_SHORT });
    const attr = (index, off) => ({ index, vertexBuffer: this.vb, componentsPerAttribute: 4, componentDatatype: ComponentDatatype.FLOAT, offsetInBytes: off, strideInBytes: BYTES, instanceDivisor: 1 });
    this.va = new VertexArray({
      context,
      attributes: [
        { index: 0, vertexBuffer: this.quadVb, componentsPerAttribute: 2, componentDatatype: ComponentDatatype.FLOAT },
        attr(1, 0), attr(2, 16), attr(3, 32), attr(4, 48),
      ],
      indexBuffer: this.ib,
    });
    const attributeLocations = { a_corner: 0, a_p0: 1, a_p1: 2, a_p2: 3, a_p3: 4 };
    this.sp = ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: FS, attributeLocations });
    // compile + link now (inside the caller's try/catch) instead of inside Cesium's render loop
    void this.sp.vertexAttributes;
    this.rs = RenderState.fromCache({ depthTest: { enabled: true }, depthMask: false, blending: BlendingState.ALPHA_BLEND, cull: { enabled: false } });
    const self = this;
    this.uniformMap = {
      u_cEye: () => self.cEye,
      u_up: () => self.upT,
      u_wind: () => self.windT,
      u_view: () => self.view,
      u_amb: () => self.ambient,
      u_hdr: () => self.hdrGain,
      u_dbg: () => self.debug,
    };
    this._cmd = new DrawCommand({
      owner: this, primitiveType: PrimitiveType.TRIANGLES, vertexArray: this.va, shaderProgram: this.sp,
      uniformMap: this.uniformMap, renderState: this.rs, pass: Pass.TRANSLUCENT, boundingVolume: this.bs,
      modelMatrix: Matrix4.IDENTITY, count: 6, instanceCount: 0, cull: true, castShadows: false, receiveShadows: false,
    });
  }

  upload() {
    if (this.dirtyHi < 0) return;
    const d = this.data;
    if (this.dirtyWrap || this.dirtyLo > this.dirtyHi) {
      // the ring wrapped this frame: [lo .. limit) and [0 .. hi]
      this.vb.copyFromArrayView(d.subarray(0, this.limit * FLOATS), 0);
    } else {
      this.vb.copyFromArrayView(d.subarray(this.dirtyLo * FLOATS, (this.dirtyHi + 1) * FLOATS), this.dirtyLo * BYTES);
    }
    this.dirtyLo = Infinity; this.dirtyHi = -1; this.dirtyWrap = false;
  }

  /** Cesium primitive interface */
  update(frameState) {
    if (this.broken || !this.show || !frameState.passes.render) return;
    if (!this._cmd) {
      try { this.createResources(frameState.context); }
      catch (e) { this.broken = true; console.warn("[aircraftfx] particles unavailable:", e?.message || e); return; }
    }
    this.upload();
    if (!this.alive || this.used === 0 || !(this.center.x === this.center.x)) { this.stats.drawn = 0; return; }
    const cam = frameState.camera.positionWC;
    Cartesian3.subtract(this.center, cam, this.cEye);
    this.upT.x = this.up.x; this.upT.y = this.up.y; this.upT.z = this.up.z; this.upT.w = this.time;
    this.windT.x = fin(this.wind.x); this.windT.y = fin(this.wind.y); this.windT.z = fin(this.wind.z); this.windT.w = this.minBirth;
    // bounding sphere from the finite spawn bounds (+ drift)
    const mn = this.bMin, mx = this.bMax;
    const ok = Number.isFinite(mn.x + mn.y + mn.z + mx.x + mx.y + mx.z);
    if (!ok) { this.stats.drawn = 0; return; }
    scratchC.x = this.center.x + (mn.x + mx.x) / 2; scratchC.y = this.center.y + (mn.y + mx.y) / 2; scratchC.z = this.center.z + (mn.z + mx.z) / 2;
    const r = Math.hypot(mx.x - mn.x, mx.y - mn.y, mx.z - mn.z) / 2 + 60;
    if (!(r < 5e5) || !Number.isFinite(scratchC.x + scratchC.y + scratchC.z)) { this.stats.drawn = 0; return; }
    Cartesian3.clone(scratchC, this.bs.center);
    this.bs.radius = r;
    this._cmd.instanceCount = this.used;
    this.stats.drawn = this.used;
    frameState.commandList.push(this._cmd);
  }

  /** forget the spawn bounds once everything is dead (keeps the sphere tight) */
  tidy() {
    if (!this.alive) {
      this.bMin.x = this.bMin.y = this.bMin.z = Infinity;
      this.bMax.x = this.bMax.y = this.bMax.z = -Infinity;
    }
  }

  isDestroyed() { return false; }
  destroy() {
    this.va?.destroy();
    this.sp?.destroy();
    return Cesium.destroyObject(this);
  }
}
