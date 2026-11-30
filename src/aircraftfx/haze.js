// Engine heat haze: post-process stage "aero-20-haze". The exhaust plumes of nearby engines (ground
// and take-off only) are passed as analytic cones in eye space; for each pixel the view ray is
// tested against them (closest approach to the cone axis, inside the radius, in front of the scene
// depth) and the scene behind the plume is refracted by a turbulent flow that streams along the
// plume. A screen rectangle around all plumes lets every other pixel return after one texture read;
// with no plume in range the stage is disabled (zero cost).
import * as Cesium from "cesium";

const { PostProcessStage, Cartesian3, Cartesian4, Matrix4 } = Cesium;
export const MAX_PLUMES = 12;
export const STAGE_NAME = "aero-20-haze";

const FS = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
in vec2 v_textureCoordinates;
uniform vec4 u_pa[${MAX_PLUMES}]; // exhaust exit (eye space, m), radius at the exit
uniform vec4 u_pb[${MAX_PLUMES}]; // plume end (eye space), radius at the end
uniform vec4 u_pk[${MAX_PLUMES}]; // intensity, seed, length (m), -
uniform vec4 u_rect;              // screen-space bounds of all plumes (uv min xy, max xy)
uniform vec4 u_hz;                // count, time (s), strength (px), -

float h31(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float vn3(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  vec3 w = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(h31(i), h31(i + vec3(1, 0, 0)), w.x), mix(h31(i + vec3(0, 1, 0)), h31(i + vec3(1, 1, 0)), w.x), w.y);
  float b = mix(mix(h31(i + vec3(0, 0, 1)), h31(i + vec3(1, 0, 1)), w.x), mix(h31(i + vec3(0, 1, 1)), h31(i + vec3(1, 1, 1)), w.x), w.y);
  return mix(a, b, w.z);
}

void main() {
  vec2 uv = v_textureCoordinates;
  vec4 col = texture(colorTexture, uv);
  if (uv.x < u_rect.x || uv.y < u_rect.y || uv.x > u_rect.z || uv.y > u_rect.w) { out_FragColor = col; return; }
  // raw (log) depth: czm_windowToEyeCoordinates undoes the log encoding itself when LOG_DEPTH is set
  float depth = texture(depthTexture, uv).r;
  vec4 pe4 = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
  vec3 pe = pe4.xyz / pe4.w;
  float sceneD = depth >= 1.0 ? 1e7 : length(pe);
  vec3 rd = normalize(pe);
  int n = int(u_hz.x + 0.5);
  vec2 off = vec2(0.0);
  float nearest = 1e7;
  for (int i = 0; i < ${MAX_PLUMES}; i++) {
    if (i >= n) break;
    vec3 A = u_pa[i].xyz, B = u_pb[i].xyz;
    vec3 ab = B - A;
    float L2 = max(dot(ab, ab), 1e-4);
    // closest points between the view ray (origin, rd) and the plume axis A + s (B - A)
    float b = dot(rd, ab);
    float c = dot(rd, A), f = dot(ab, A);
    float den = L2 - b * b;
    float s = den > 1e-5 ? clamp((b * c - f) / den, 0.0, 1.0) : 0.0;
    vec3 q = A + ab * s;
    float t = max(dot(q, rd), 0.0);
    float d = length(rd * t - q);
    float r = mix(u_pa[i].w, u_pb[i].w, s);
    if (d >= r || t <= 0.5 || t >= sceneD) continue;
    float k = 1.0 - d / r;
    k *= k;
    k *= smoothstep(0.0, 0.06, s) * (1.0 - smoothstep(0.45, 1.0, s));
    k *= u_pk[i].x;
    float Lm = u_pk[i].z;
    // turbulent flow streaming away from the engine; finer close to the exhaust
    vec3 np = vec3(s * Lm * 0.55 - u_hz.y * 9.0, d * 1.3, u_pk[i].y * 17.0 + u_hz.y * 1.7);
    vec2 g = vec2(vn3(np), vn3(np + vec3(5.2, 1.3, 7.7))) - 0.5;
    g += 0.5 * (vec2(vn3(np * 2.1 + 3.0), vn3(np * 2.1 + 11.0)) - 0.5);
    off += g * k * clamp(70.0 / t, 0.25, 2.2);
    nearest = min(nearest, t);
  }
  if (nearest >= 1e7) { out_FragColor = col; return; }
  vec2 px = 1.0 / czm_viewport.zw;
  vec2 uv2 = clamp(uv + off * u_hz.z * px, vec2(0.0), vec2(1.0));
  // never pull foreground (the aircraft itself, closer than the plume) into the haze
  float d2 = texture(depthTexture, uv2).r;
  vec4 q4 = czm_windowToEyeCoordinates(uv2 * czm_viewport.zw + czm_viewport.xy, d2);
  float sd2 = d2 >= 1.0 ? 1e7 : length(q4.xyz / q4.w);
  if (sd2 < nearest) { out_FragColor = col; return; }
  vec4 c2 = texture(colorTexture, uv2);
  // hot air also lifts the contrast a touch
  out_FragColor = vec4(mix(c2.rgb, c2.rgb * 1.02 + 0.006, clamp(length(off) * 0.6, 0.0, 1.0)), col.a);
}
`;

const v4 = () => new Cartesian4();
const scratchP = new Cartesian3(), scratchE = new Cartesian3(), scratchW = new Cesium.Cartesian2();

export class HeatHaze {
  constructor(scene) {
    this.scene = scene;
    this.pa = Array.from({ length: MAX_PLUMES }, v4);
    this.pb = Array.from({ length: MAX_PLUMES }, v4);
    this.pk = Array.from({ length: MAX_PLUMES }, v4);
    this.rect = new Cartesian4(1, 1, 0, 0);
    this.hz = new Cartesian4(0, 0, 5.5, 0);
    this.n = 0;
    this.time = 0;
    this.strengthPx = 7;
    this.stage = null;
    this.broken = false;
    this.list = []; // pending plumes this frame (pooled records)
    this.pool = [];
  }

  install() {
    if (this.stage || this.broken) return;
    try {
      const self = this;
      this.stage = new PostProcessStage({
        name: STAGE_NAME,
        fragmentShader: FS,
        uniforms: {
          u_pa: () => self.pa, u_pb: () => self.pb, u_pk: () => self.pk,
          u_rect: () => self.rect, u_hz: () => self.hz,
        },
      });
      this.stage.enabled = false;
      insertOrdered(this.scene.postProcessStages, this.stage);
    } catch (e) {
      this.broken = true;
      console.warn("[aircraftfx] heat haze unavailable:", e?.message || e);
    }
  }

  begin() { for (const p of this.list) this.pool.push(p); this.list.length = 0; }

  /** world-space plume (ECEF): exhaust exit a, end b, radii, intensity 0..1 */
  add(a, b, r0, r1, k, seed, camPos) {
    if (!(k > 0.01) || !Number.isFinite(a.x + a.y + a.z + b.x + b.y + b.z + r0 + r1)) return;
    if (this.list.length >= 48) return;
    const p = this.pool.pop() || { a: new Cartesian3(), b: new Cartesian3(), r0: 0, r1: 0, k: 0, seed: 0, d: 0 };
    Cartesian3.clone(a, p.a); Cartesian3.clone(b, p.b);
    p.r0 = r0; p.r1 = r1; p.k = k; p.seed = seed; p.d = Cartesian3.distance(a, camPos);
    this.list.push(p);
  }

  /** after all add() calls of a frame */
  commit(now) {
    if (this.broken) return;
    const L = this.list;
    if (!L.length) { if (this.stage) this.stage.enabled = false; this.n = 0; return; }
    if (!this.stage) this.install();
    if (!this.stage) return;
    L.sort((p, q) => p.d - q.d);
    const scene = this.scene, view = scene.camera.viewMatrix;
    const W = scene.drawingBufferWidth || scene.canvas.width, H = scene.drawingBufferHeight || scene.canvas.height;
    let n = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of L) {
      if (n >= MAX_PLUMES) break;
      Matrix4.multiplyByPoint(view, p.a, scratchE);
      const A = this.pa[n]; A.x = scratchE.x; A.y = scratchE.y; A.z = scratchE.z; A.w = p.r0;
      Matrix4.multiplyByPoint(view, p.b, scratchE);
      const B = this.pb[n]; B.x = scratchE.x; B.y = scratchE.y; B.z = scratchE.z; B.w = p.r1;
      // both ends behind the camera: skip
      if (A.z > 0 && B.z > 0) continue;
      const K = this.pk[n]; K.x = p.k; K.y = p.seed; K.z = Cartesian3.distance(p.a, p.b); K.w = 0;
      // screen bounds: project both ends (+ radius) - if either end is behind, use the full screen
      let full = false;
      for (const [P, r] of [[p.a, p.r0], [p.b, p.r1]]) {
        const w = Cesium.SceneTransforms.worldToDrawingBufferCoordinates(scene, P, scratchW);
        if (!w || !Number.isFinite(w.x + w.y)) { full = true; continue; }
        const dist = Math.max(1, Cartesian3.distance(P, scene.camera.positionWC));
        const rp = (r * 1.3 * H) / (2 * Math.tan((scene.camera.frustum.fovy || 1) / 2) * dist) + 6;
        x0 = Math.min(x0, w.x - rp); x1 = Math.max(x1, w.x + rp);
        y0 = Math.min(y0, w.y - rp); y1 = Math.max(y1, w.y + rp);
      }
      if (full) { x0 = 0; y0 = 0; x1 = W; y1 = H; }
      n++;
    }
    this.n = n;
    if (!n || !(x1 > 0 && y1 > 0 && x0 < W && y0 < H)) { this.stage.enabled = false; return; }
    // drawing-buffer y points down; texture v points up
    this.rect.x = Math.max(0, x0 / W); this.rect.z = Math.min(1, x1 / W);
    this.rect.y = Math.max(0, 1 - y1 / H); this.rect.w = Math.min(1, 1 - y0 / H);
    for (let i = n; i < MAX_PLUMES; i++) { this.pk[i].x = 0; this.pa[i].w = 0; this.pb[i].w = 0; }
    this.hz.x = n; this.hz.y = (now % 1e6) / 1000; this.hz.z = this.strengthPx;
    this.stage.enabled = true;
  }

  disable() { if (this.stage) this.stage.enabled = false; this.n = 0; }

  destroy() {
    if (this.stage) { try { this.scene.postProcessStages.remove(this.stage); } catch { /* gone */ } this.stage = null; }
  }
}

/**
 * Adds a stage and keeps every "aero-<order>-<name>" stage of the collection in <order>
 * (other stages keep their slots). Shared contract with the other post-process add-ons.
 */
export function insertOrdered(col, stage) {
  col.add(stage);
  if (col.__aeroOrder) return; // src/post keeps the aero-* order itself
  const st = col._stages;
  if (!Array.isArray(st)) return;
  const ord = s => { const m = /^aero-(\d+)-/.exec(s?.name || ""); return m ? Number(m[1]) : null; };
  const idx = [], aero = [];
  st.forEach((s, i) => { if (s && ord(s) !== null) { idx.push(i); aero.push(s); } });
  if (aero.length < 2) return;
  aero.sort((a, b) => ord(a) - ord(b));
  idx.forEach((i, k) => { st[i] = aero[k]; st[i]._index = i; });
  col._textureCacheDirty = true;
}

export { scratchP };
