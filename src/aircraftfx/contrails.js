// Contrails: camera-facing ribbons, one per engine, rendered for every trail in a single draw.
//
// Each trail owns a row of a float data texture: a 5-texel header (engine layout, wind, sink rate,
// altitude) and a ring of committed points (position relative to the trail's own centre, birth
// time, right vector, odometer, formation strength, life, spread rate, head scale). The live head
// (the engines right now) and the trail centre relative to the camera live in a small per-frame
// texture, so the per-frame upload is one tiny texSubImage; committed points are written once.
// The vertex shader turns a point + its age into the real thing: per-engine trails that roll up
// into the two wake vortices, sink with the wake, drift with the wind, widen and dissipate - and
// lights them (sunlit at altitude after ground sunset with Earth-shadow reddening, moonlight,
// skylight, forward scattering towards the sun). The fragment shader adds the billowy structure.
import * as Cesium from "cesium";

const {
  Buffer, BufferUsage, VertexArray, ShaderProgram, RenderState, DrawCommand, Pass, BlendingState,
  ComponentDatatype, IndexDatatype, PrimitiveType, BoundingSphere, Cartesian3, Cartesian4, Matrix4,
  Texture, Sampler, PixelFormat, PixelDatatype, TextureMinificationFilter, TextureMagnificationFilter,
} = Cesium;

export const HEAD = 5; // header texels per row
const ENG = 4;
const fin = v => (v === v && v !== Infinity && v !== -Infinity ? v : 0);

const VS = /* glsl */ `
in vec4 a_v; // slot, engine, logical point (0 = live head), side
uniform highp sampler2D u_pts;
uniform highp sampler2D u_dyn;
uniform vec4 u_t;    // time (s), ring size N, pixel scale (2 tan(fov/2) / height in px), global fade
uniform vec4 u_moon; // moon direction (world), strength
uniform vec4 u_cfg;  // min width px, haze distance (m), opacity scale, width scale
out vec3 v_sun;  // sunlight (incl. phase / Earth shadow) + moonlight reaching the trail
out vec3 v_amb;  // skylight
out vec2 v_l;    // light direction against the tube: across (side vector), towards the camera
out vec4 v_a;    // alpha, age (s), width (m), life (s)
out vec3 v_uv;   // across (-1..1), odometer (m), seed
out float v_lump;

const vec3 HIDE = vec3(0.0, 0.0, 2.0);
const int HEADN = ${HEAD};

vec4 pt(int slot, int m, int k) { return texelFetch(u_pts, ivec2(HEADN + m * 3 + k, slot), 0); }

// light reaching a point at height h (m) with the sun at sin(elevation) sinE: Earth's shadow and
// reddening by the air mass (Kasten-Young with a horizon dip for the height, scaled by pressure)
vec3 sunlight(float sinE, float h) {
  float dip = sqrt(2.0 * max(h, 0.0) / 6.371e6);
  float eff = asin(clamp(sinE, -1.0, 1.0)) + dip * 0.92;
  float lit = smoothstep(-0.006, 0.010, eff);
  float ed = max(degrees(eff), 0.0);
  float am = 1.0 / (sin(radians(ed)) + 0.15 * pow(ed + 3.885, -1.253));
  am *= exp(-max(h, 0.0) / 8500.0);
  vec3 tr = exp(-am * vec3(0.085, 0.19, 0.42));
  vec3 tint = pow(tr / max(max(tr.r, tr.g), 1e-3), vec3(1.25));
  float bright = mix(0.62, 1.0, smoothstep(0.0, 0.12, eff)) * mix(0.72, 1.0, tr.r);
  return tint * bright * lit;
}

void main() {
  int slot = int(a_v.x + 0.5);
  int e = int(a_v.y + 0.5);
  int j = int(a_v.z + 0.5);
  float side = a_v.w;
  vec4 D0 = texelFetch(u_dyn, ivec2(0, slot), 0);
  vec4 D1 = texelFetch(u_dyn, ivec2(1, slot), 0);
  if (D1.w <= 0.001) { gl_Position = vec4(HIDE, 1.0); return; }
  vec4 H0 = texelFetch(u_pts, ivec2(0, slot), 0); // engines, opacity, sink rate, vortex half separation
  if (float(e) >= H0.x - 0.5) { gl_Position = vec4(HIDE, 1.0); return; }
  vec4 H1 = texelFetch(u_pts, ivec2(1, slot), 0); // wind xyz, seed
  vec4 H2 = texelFetch(u_pts, ivec2(2, slot), 0); // engine lateral offsets (m, + right)
  vec4 H3 = texelFetch(u_pts, ivec2(3, slot), 0); // up xyz, engine vertical offset
  vec4 H4 = texelFetch(u_pts, ivec2(4, slot), 0); // altitude (m), -, -, -
  int N = int(u_t.y + 0.5);
  int packed = int(D0.w + 0.5);
  int head = packed - (packed / 1024) * 1024;
  int count = packed / 1024;
  int jj = min(j, count);

  // this point (logical 0 = live head from the dynamic texture)
  vec3 P; float birth; vec3 right; float odo; vec4 Q;
  if (jj == 0) {
    vec4 D2 = texelFetch(u_dyn, ivec2(2, slot), 0);
    vec4 D3 = texelFetch(u_dyn, ivec2(3, slot), 0);
    P = D1.xyz; birth = u_t.x; right = D2.xyz; odo = D2.w; Q = D3;
  } else {
    int m = head - (jj - 1); if (m < 0) m += N;
    vec4 T0 = pt(slot, m, 0), T1 = pt(slot, m, 1);
    Q = pt(slot, m, 2);
    P = T0.xyz; birth = T0.w; right = T1.xyz; odo = T1.w;
  }
  float age = max(u_t.x - birth, 0.0);
  // neighbours (centre line + drift only) for the tangent
  vec3 Pa, Pb;
  {
    int ja = max(jj - 1, 0), jb = min(jj + 1, count);
    if (ja == 0) Pa = D1.xyz; else { int m = head - (ja - 1); if (m < 0) m += N; vec4 T = pt(slot, m, 0); Pa = T.xyz + H1.xyz * max(u_t.x - T.w, 0.0); }
    if (jb == 0) Pb = D1.xyz; else { int m = head - (jb - 1); if (m < 0) m += N; vec4 T = pt(slot, m, 0); Pb = T.xyz + H1.xyz * max(u_t.x - T.w, 0.0); }
  }

  // engine trail -> wake vortex roll-up, wake descent, wind drift
  float lat0 = H2[e];
  float sc = mix(max(Q.w, 1.0), 1.0, smoothstep(0.0, 6.0, age));
  float merge = abs(lat0) > 0.01 ? smoothstep(1.5, 24.0, age) : 0.0;
  float lat = mix(lat0 * sc, sign(lat0) * H0.w, merge);
  float sink = H0.z * 75.0 * (1.0 - exp(-age / 75.0));
  vec3 up = H3.xyz;
  vec3 pos = P + right * lat + up * (H3.w * sc - sink) + H1.xyz * age;

  vec3 relEye = D0.xyz + pos;
  vec3 pe = (czm_modelViewRelativeToEye * vec4(relEye, 1.0)).xyz;
  float dist = max(length(pe), 1e-3);
  vec3 V = pe / dist;
  vec3 T = Pa - Pb;
  float tl = length(T);
  T = tl > 1e-3 ? T / tl : normalize(cross(up, right));
  vec3 Te = czm_viewRotation * T;
  vec3 sd = cross(Te, V);
  float sl = length(sd);
  sd = sl > 1e-5 ? sd / sl : vec3(1.0, 0.0, 0.0);

  // width / alpha over the life of the trail
  float strength = Q.x, life = max(Q.y, 0.5), spread = Q.z;
  float w = (2.2 + 3.0 * sqrt(age) + spread * age) * sc * u_cfg.w;
  float a = H0.y * u_cfg.z * strength;
  a *= 1.0 - smoothstep(life * 0.5, life, age);               // dissipation
  a *= clamp(pow(7.0 / max(w, 7.0), 0.42), 0.16, 1.0);       // optical depth falls as it spreads
  a *= 1.0 - smoothstep(float(count) - 8.0, float(count), float(jj)); // ring tail
  a *= 1.0 - smoothstep(0.9993, 1.0, abs(dot(Te, V)));       // exactly end-on (< ~2 deg): unstable side vector
  a *= smoothstep(w * 0.35, w * 1.6, dist);                   // camera inside the trail
  a *= D1.w * u_t.w;
  a *= exp(-dist / u_cfg.y);                                  // aerial perspective
  // minimum on-screen width: keep the coverage, widen to a stable line
  float mpp = dist * u_t.z;
  float px = w / max(mpp, 1e-5);
  if (px < u_cfg.x) { a *= px / u_cfg.x; w = u_cfg.x * mpp; }
  if (jj != j) a = 0.0; // points the ring does not hold yet

  pe += sd * side * w * 0.5;
  gl_Position = czm_projection * vec4(pe, 1.0);

  // ---- lighting (world space)
  vec3 sunW = czm_sunDirectionWC;
  float sinE = dot(up, sunW);
  vec3 sunC = sunlight(sinE, H4.x - sink);
  vec3 viewW = czm_inverseViewRotation * V;
  float ct = dot(viewW, sunW);
  float g = 0.55;
  float hg = pow((1.0 + g * g) / max(1.0 + g * g - 2.0 * g * ct, 1e-3), 1.5);
  float phase = 0.62 + 0.38 * min(hg, 3.4);
  float day = smoothstep(-0.16, 0.22, sinE);
  vec3 amb = mix(vec3(0.010, 0.012, 0.022), vec3(0.36, 0.43, 0.55), day);
  amb += vec3(0.20, 0.10, 0.14) * smoothstep(-0.14, -0.02, sinE) * (1.0 - smoothstep(-0.02, 0.12, sinE)); // twilight glow
  float mE = dot(up, u_moon.xyz);
  vec3 moonC = vec3(0.50, 0.57, 0.72) * u_moon.w * smoothstep(-0.03, 0.18, mE);
  vec3 sunLit = 0.94 * (sunC * phase * 0.95 + moonC);
  // invisible in darkness (no black smears over city lights)
  float lum = dot(sunLit + amb, vec3(0.3, 0.55, 0.15));
  a *= smoothstep(0.015, 0.16, lum);
  // light direction against the tube cross-section (side vector / towards the camera)
  vec3 Ls = czm_sunDirectionEC;
  if (dot(moonC, moonC) > dot(sunC, sunC)) Ls = normalize(czm_viewRotation * u_moon.xyz);
  v_l = vec2(dot(Ls, sd), dot(Ls, -V));
  v_sun = sunLit;
  v_amb = amb * 0.94;
  v_a = vec4(clamp(a, 0.0, 1.0), age, w, life);
  v_uv = vec3(side, odo, H1.w);
  v_lump = smoothstep(1.5, 30.0, age);
}
`;

const FS = /* glsl */ `
in vec3 v_sun;
in vec3 v_amb;
in vec2 v_l;
in vec4 v_a;
in vec3 v_uv;
in float v_lump;
uniform float u_hdr;

float h21(vec2 p) { p = fract(p * vec2(234.34, 435.345)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), w.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), w.x), w.y);
}

void main() {
  float a = v_a.x;
  if (a < 0.002) discard;
  float x = v_uv.x;
  float age = v_a.y, w = max(v_a.z, 0.5), life = v_a.w;
  // exhaust is invisible right behind the engines, condenses ~20-100 m back
  a *= smoothstep(0.05, 0.42, age);
  float lump = v_lump;
  // billowy edges: domain-warped noise along the trail, scaled with its width
  float s = v_uv.y / (w * 1.6) + v_uv.z * 113.0;
  float warp = vn(vec2(s * 0.5, 7.1 + v_uv.z * 3.0));
  float n = vn(vec2(s + warp * 1.7, x * 0.8 + v_uv.z * 7.0)) * 0.6 + vn(vec2(s * 2.7 + warp, x * 2.3 + 3.1)) * 0.4;
  float r = abs(x) + (n - 0.5) * (0.12 + 0.85 * lump);
  float d = 1.0 - smoothstep(0.35 - 0.2 * lump, 1.0, r);
  d *= 1.0 - 0.45 * lump * smoothstep(0.35, 0.75, 1.0 - n); // older trails: puffs and gaps
  // dissipating trails break up into patches before they vanish
  float k = age / max(life, 0.5);
  float br = vn(vec2(v_uv.y / (w * 4.0 + 40.0) + v_uv.z * 51.0, 0.5));
  d *= smoothstep(k * 1.25 - 0.28, k * 1.25 + 0.05, br + 0.35);
  a *= d;
  if (a < 0.002) discard;
  // tube lighting: cylindrical normal across the ribbon, wrapped (thin ice cloud scatters light through)
  float xc = clamp(x, -1.0, 1.0);
  float nz = sqrt(max(0.0, 1.0 - xc * xc));
  // sun side brighter, far side darker; lit from behind it glows through (phase) instead of darkening
  float wrap = clamp(0.8 + 0.3 * xc * v_l.x + 0.12 * nz * v_l.y, 0.4, 1.12) * (0.9 + 0.2 * n);
  vec3 col = v_sun * wrap + v_amb * (0.8 + 0.25 * nz);
  col = czm_gammaCorrect(col);
#ifdef HDR
  col *= u_hdr;
#endif
  out_FragColor = vec4(col, clamp(a, 0.0, 1.0));
}
`;

const scratchA = new Cartesian3(), scratchB = new Cartesian3();

export class ContrailBatch {
  constructor(scene, slots = 64, N = 256) {
    this.scene = scene;
    this.S = slots;
    this.N = N;
    this.W = HEAD + N * 3;
    this.pts = new Float32Array(this.S * this.W * 4);
    this.dyn = new Float32Array(this.S * 4 * 4);
    this.slots = [];
    for (let i = 0; i < slots; i++) {
      this.slots.push({
        i, used: false, id: null, center: new Cartesian3(), head: N - 1, count: 0, alive: 0, fade: 0, releasing: false,
        lastT: 0, lastHdg: 0, lastH: 0, odo: 0, min: new Cartesian3(), max: new Cartesian3(), rowDirty: false,
        last: new Cartesian3(),
      });
    }
    this.limit = slots;
    this.dirtyPts = []; // [slot, m]
    this.time = 0;
    this.fade = 1;
    this.show = true;
    this.broken = false;
    this.moon = new Cartesian4(0, 0, 1, 0);
    this.cfg = new Cartesian4(1.4, 160000, 1, 1);
    this.tU = new Cartesian4();
    this.hdrGain = 1.6;
    this.bs = new BoundingSphere(new Cartesian3(), 1);
    this.stats = { trails: 0, commits: 0 };
    this._cmd = null;
  }

  rowOff(slot, x) { return (slot * this.W + x) * 4; }

  /** allocate a trail slot (fresh, with a back-filled history so it never "grows" in view) */
  alloc(id) {
    for (let k = 0; k < this.limit; k++) {
      const s = this.slots[k];
      if (s.used) continue;
      s.used = true; s.id = id; s.count = 0; s.head = this.N - 1; s.alive = 0; s.fade = 1; s.releasing = false;
      s.odo = (Math.random() * 5000) | 0;
      return s;
    }
    return null;
  }

  release(s) { if (s && s.used) s.releasing = true; }

  /** header: engine lateral offsets (m, + = right), vertical engine offset, wind (ECEF m/s), etc. */
  setHeader(s, nEng, lats, engUp, opacity, sink, halfSep, wind, up, altM, seed) {
    const o = this.rowOff(s.i, 0), d = this.pts;
    d[o] = Math.min(ENG, Math.max(1, nEng | 0)); d[o + 1] = fin(opacity); d[o + 2] = fin(sink); d[o + 3] = fin(halfSep);
    d[o + 4] = fin(wind.x); d[o + 5] = fin(wind.y); d[o + 6] = fin(wind.z); d[o + 7] = fin(seed);
    for (let k = 0; k < 4; k++) d[o + 8 + k] = fin(lats[k] ?? 0);
    d[o + 12] = fin(up.x); d[o + 13] = fin(up.y); d[o + 14] = fin(up.z); d[o + 15] = fin(engUp);
    d[o + 16] = fin(altM); d[o + 17] = 0; d[o + 18] = 0; d[o + 19] = 0;
    s.rowDirty = true;
  }

  /** update only the wind / altitude part of the header (cheap, no full row upload needed) */
  setWind(s, wind, altM) {
    const o = this.rowOff(s.i, 0), d = this.pts;
    d[o + 4] = fin(wind.x); d[o + 5] = fin(wind.y); d[o + 6] = fin(wind.z);
    d[o + 16] = fin(altM);
    s.hdrDirty = true;
  }

  /** start a trail: centre at `pos`, then N-2 back-filled points along -vel (straight flight) */
  begin(s, pos, vel, right, q, dtc, strengthAt) {
    Cartesian3.clone(pos, s.center);
    s.count = 0; s.head = this.N - 1;
    s.min.x = s.min.y = s.min.z = 0; s.max.x = s.max.y = s.max.z = 0;
    const n = this.N - 2, t = this.time;
    for (let k = n; k >= 1; k--) {
      const back = k * dtc;
      scratchA.x = pos.x - vel.x * back; scratchA.y = pos.y - vel.y * back; scratchA.z = pos.z - vel.z * back;
      const st = strengthAt ? strengthAt(back) : q[0];
      this.writePoint(s, scratchA, t - back, right, s.odo - back * Math.hypot(vel.x, vel.y, vel.z), st, q[1], q[2], 1, true);
    }
    s.lastT = t;
    Cartesian3.clone(pos, s.last);
    s.rowDirty = true;
  }

  writePoint(s, pos, birth, right, odo, strength, life, spread, scale, bulk) {
    const N = this.N;
    const m = (s.head + 1) % N;
    s.head = m;
    if (s.count < N - 1) s.count++;
    const o = this.rowOff(s.i, HEAD + m * 3), d = this.pts;
    const rx = pos.x - s.center.x, ry = pos.y - s.center.y, rz = pos.z - s.center.z;
    d[o] = rx; d[o + 1] = ry; d[o + 2] = rz; d[o + 3] = birth;
    d[o + 4] = fin(right.x); d[o + 5] = fin(right.y); d[o + 6] = fin(right.z); d[o + 7] = fin(odo % 200000);
    d[o + 8] = fin(strength); d[o + 9] = fin(life); d[o + 10] = fin(spread); d[o + 11] = fin(scale);
    if (rx < s.min.x) s.min.x = rx; if (ry < s.min.y) s.min.y = ry; if (rz < s.min.z) s.min.z = rz;
    if (rx > s.max.x) s.max.x = rx; if (ry > s.max.y) s.max.y = ry; if (rz > s.max.z) s.max.z = rz;
    if (!bulk) this.dirtyPts.push(s.i, m);
    this.stats.commits++;
  }

  /** commit the live head as a permanent point */
  commit(s, pos, right, odo, strength, life, spread, scale) {
    this.writePoint(s, pos, this.time, right, odo, strength, life, spread, scale, false);
    s.lastT = this.time;
    Cartesian3.clone(pos, s.last);
  }

  /** move the trail centre (keeps float precision when the aircraft has flown far from it) */
  recenter(s, pos) {
    const dx = s.center.x - pos.x, dy = s.center.y - pos.y, dz = s.center.z - pos.z;
    const d = this.pts;
    for (let m = 0; m < this.N; m++) {
      const o = this.rowOff(s.i, HEAD + m * 3);
      d[o] += dx; d[o + 1] += dy; d[o + 2] += dz;
    }
    s.min.x += dx; s.min.y += dy; s.min.z += dz; s.max.x += dx; s.max.y += dy; s.max.z += dz;
    Cartesian3.clone(pos, s.center);
    s.rowDirty = true;
  }

  /** live head (every frame) */
  setHead(s, pos, right, odo, strength, life, spread, scale) {
    const o = s.i * 16, d = this.dyn;
    d[o + 4] = pos.x - s.center.x; d[o + 5] = pos.y - s.center.y; d[o + 6] = pos.z - s.center.z;
    d[o + 8] = fin(right.x); d[o + 9] = fin(right.y); d[o + 10] = fin(right.z); d[o + 11] = fin(odo % 200000);
    d[o + 12] = fin(strength); d[o + 13] = fin(life); d[o + 14] = fin(spread); d[o + 15] = fin(scale);
  }

  createResources(context) {
    if (!context.webgl2) throw new Error("needs WebGL 2");
    const { S, N } = this;
    const nv = S * ENG * N * 2;
    const v = new Float32Array(nv * 4);
    let p = 0;
    for (let s = 0; s < S; s++) for (let e = 0; e < ENG; e++) for (let j = 0; j < N; j++) for (let k = 0; k < 2; k++) {
      v[p++] = s; v[p++] = e; v[p++] = j; v[p++] = k ? 1 : -1;
    }
    const ni = S * ENG * (N - 1) * 6;
    const idx = new Uint32Array(ni);
    p = 0;
    for (let s = 0; s < S; s++) for (let e = 0; e < ENG; e++) {
      const base = (s * ENG + e) * N * 2;
      for (let j = 0; j < N - 1; j++) {
        const a = base + j * 2;
        idx[p++] = a; idx[p++] = a + 1; idx[p++] = a + 2;
        idx[p++] = a + 2; idx[p++] = a + 1; idx[p++] = a + 3;
      }
    }
    this.perSlot = ENG * (N - 1) * 6;
    this.vb = Buffer.createVertexBuffer({ context, typedArray: v, usage: BufferUsage.STATIC_DRAW });
    this.ib = Buffer.createIndexBuffer({ context, typedArray: idx, usage: BufferUsage.STATIC_DRAW, indexDatatype: IndexDatatype.UNSIGNED_INT });
    this.va = new VertexArray({
      context,
      attributes: [{ index: 0, vertexBuffer: this.vb, componentsPerAttribute: 4, componentDatatype: ComponentDatatype.FLOAT }],
      indexBuffer: this.ib,
    });
    const sampler = new Sampler({ minificationFilter: TextureMinificationFilter.NEAREST, magnificationFilter: TextureMagnificationFilter.NEAREST });
    this.texPts = new Texture({
      context, width: this.W, height: S, pixelFormat: PixelFormat.RGBA, pixelDatatype: PixelDatatype.FLOAT, flipY: false, sampler,
      source: { width: this.W, height: S, arrayBufferView: this.pts },
    });
    this.texDyn = new Texture({
      context, width: 4, height: S, pixelFormat: PixelFormat.RGBA, pixelDatatype: PixelDatatype.FLOAT, flipY: false, sampler,
      source: { width: 4, height: S, arrayBufferView: this.dyn },
    });
    this.sp = ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: FS, attributeLocations: { a_v: 0 } });
    void this.sp.vertexAttributes; // compile + link now, inside the caller's try/catch
    this.rs = RenderState.fromCache({ depthTest: { enabled: true }, depthMask: false, blending: BlendingState.ALPHA_BLEND, cull: { enabled: false } });
    const self = this;
    this.uniformMap = {
      u_pts: () => self.texPts,
      u_dyn: () => self.texDyn,
      u_t: () => self.tU,
      u_moon: () => self.moon,
      u_cfg: () => self.cfg,
      u_hdr: () => self.hdrGain,
    };
    this._cmd = new DrawCommand({
      owner: this, primitiveType: PrimitiveType.TRIANGLES, vertexArray: this.va, shaderProgram: this.sp,
      uniformMap: this.uniformMap, renderState: this.rs, pass: Pass.TRANSLUCENT, boundingVolume: this.bs,
      modelMatrix: Matrix4.IDENTITY, count: 0, cull: true, castShadows: false, receiveShadows: false,
    });
  }

  /** Cesium primitive interface: uploads + the draw */
  update(frameState) {
    if (this.broken || !this.show || !frameState.passes.render) return;
    let active = 0, maxSlot = -1;
    for (const s of this.slots) if (s.used) { active++; maxSlot = s.i; }
    this.stats.trails = active;
    if (!active) return;
    if (!this._cmd) {
      try { this.createResources(frameState.context); }
      catch (e) { this.broken = true; console.warn("[aircraftfx] contrails unavailable:", e?.message || e); return; }
    }
    const cam = frameState.camera.positionWC;
    // per-frame dynamic rows + bounds
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    const d = this.dyn;
    for (const s of this.slots) {
      const o = s.i * 16;
      if (!s.used) { d[o + 7] = 0; continue; }
      d[o] = s.center.x - cam.x; d[o + 1] = s.center.y - cam.y; d[o + 2] = s.center.z - cam.z;
      d[o + 3] = s.head + s.count * 1024;
      d[o + 7] = s.alive;
      if (s.rowDirty) {
        s.rowDirty = false; s.hdrDirty = false;
        const off = this.rowOff(s.i, 0);
        this.texPts.copyFrom({ source: { width: this.W, height: 1, arrayBufferView: this.pts.subarray(off, off + this.W * 4) }, xOffset: 0, yOffset: s.i });
      } else if (s.hdrDirty) {
        s.hdrDirty = false;
        const off = this.rowOff(s.i, 0);
        this.texPts.copyFrom({ source: { width: HEAD, height: 1, arrayBufferView: this.pts.subarray(off, off + HEAD * 4) }, xOffset: 0, yOffset: s.i });
      }
      const pad = 3000;
      const cx = s.center.x, cy = s.center.y, cz = s.center.z;
      if (cx + s.min.x - pad < mnx) mnx = cx + s.min.x - pad; if (cx + s.max.x + pad > mxx) mxx = cx + s.max.x + pad;
      if (cy + s.min.y - pad < mny) mny = cy + s.min.y - pad; if (cy + s.max.y + pad > mxy) mxy = cy + s.max.y + pad;
      if (cz + s.min.z - pad < mnz) mnz = cz + s.min.z - pad; if (cz + s.max.z + pad > mxz) mxz = cz + s.max.z + pad;
    }
    // committed points written this frame (one small upload each; rows rewritten above are skipped)
    const dp = this.dirtyPts;
    for (let k = 0; k < dp.length; k += 2) {
      const si = dp[k], m = dp[k + 1];
      const off = this.rowOff(si, HEAD + m * 3);
      this.texPts.copyFrom({ source: { width: 3, height: 1, arrayBufferView: this.pts.subarray(off, off + 12) }, xOffset: HEAD + m * 3, yOffset: si });
    }
    dp.length = 0;
    this.texDyn.copyFrom({ source: { width: 4, height: maxSlot + 1, arrayBufferView: d.subarray(0, (maxSlot + 1) * 16) }, xOffset: 0, yOffset: 0 });
    if (!Number.isFinite(mnx + mny + mnz + mxx + mxy + mxz)) return;
    scratchB.x = (mnx + mxx) / 2; scratchB.y = (mny + mxy) / 2; scratchB.z = (mnz + mxz) / 2;
    const r = Math.hypot(mxx - mnx, mxy - mny, mxz - mnz) / 2;
    if (!(r > 0 && r < 4e6)) return;
    Cartesian3.clone(scratchB, this.bs.center);
    this.bs.radius = r;
    const fr = frameState.camera.frustum;
    const h = frameState.context.drawingBufferHeight || 860;
    this.tU.x = this.time; this.tU.y = this.N; this.tU.z = (2 * Math.tan((fr.fovy || 1) / 2)) / h; this.tU.w = this.fade;
    this._cmd.count = (maxSlot + 1) * this.perSlot;
    frameState.commandList.push(this._cmd);
  }

  isDestroyed() { return false; }
  destroy() {
    this.va?.destroy();
    this.texPts?.destroy(); this.texDyn?.destroy(); this.sp?.destroy();
    return Cesium.destroyObject(this);
  }
}
