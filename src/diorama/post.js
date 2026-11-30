// Screen-space "diorama" look: a soft hole in a layered, slowly drifting cloud deck around the
// airport (world-anchored: every cloud layer is a plane at its own altitude, so the edge has
// parallax as the camera orbits), animated water (waves, sun glints, shoreline foam) driven by a
// water mask, rim mist, warm colour grading, then tilt-shift blur + vignette.
// Cost control: the clouds render at half resolution; inside the hole they early-out.
// The miniature weather (cotton clouds over the table, rain / snow shafts, mist, lightning - see
// weather.js) is drawn by the same two passes: its clusters are marched in the half-res cloud pass
// and depth-sorted with the ring layers; its shadows / mist / wet-snowy table go in the main pass.
// Robustness: the stages start as the plain diorama ("base", weather stubbed out); the weather
// variant is compiled off the render path first and swapped in only once it links. Every stage
// update / draw is wrapped in try/catch, so no shader or runtime error can reach Cesium's render
// loop: a failure drops back to "base" at the next frame (and to no diorama post if even that fails).
import * as Cesium from "cesium";
import { DioramaWeather, WX_COMMON, WX_CLOUD, WX_GROUND, WX_STUB_COMMON, WX_STUB_CLOUD, WX_STUB_GROUND } from "./weather.js";

const COMMON = `
float dio_hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float dio_noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(dio_hash(i), dio_hash(i + vec2(1.0, 0.0)), u.x), mix(dio_hash(i + vec2(0.0, 1.0)), dio_hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float dio_fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { v += a * dio_noise(p); p = m * p; a *= 0.5; }
  return v;
}
float dio_fbm3(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 3; i++) { v += a * dio_noise(p); p = m * p; a *= 0.5; }
  return v / 0.875;
}
`;

const HEAD = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform float u_maskHalf;
uniform float u_R;
uniform float u_time;
uniform float u_strength;
uniform float u_night;
uniform float u_dusk;
uniform float u_cloudH;
uniform float u_cover;
uniform vec3 u_c;
uniform vec3 u_e;
uniform vec3 u_n;
uniform vec3 u_u;
in vec2 v_textureCoordinates;
${COMMON}
vec3 toLocal(vec3 pEC) { vec3 d = pEC - u_c; return vec3(dot(d, u_e), dot(d, u_n), dot(d, u_u)); }
vec3 dirLocal(vec3 d) { return vec3(dot(d, u_e), dot(d, u_n), dot(d, u_u)); }
// view ray (eye coords) + distance along it to the scene surface (1e12 for sky)
vec3 viewRay(vec2 uv, out float sceneT, out bool sky) {
  vec4 q = czm_inverseProjection * vec4(uv * 2.0 - 1.0, 0.0, 1.0);
  vec3 dir = normalize(q.xyz / q.w);
  float raw = texture(depthTexture, uv).r;
  sky = raw >= 1.0;
  sceneT = 1e12;
  if (!sky) {
    float zEye;
#ifdef LOG_DEPTH
    float near = czm_currentFrustum.x;
    zEye = exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + near;
#else
    float near = czm_currentFrustum.x, far = czm_currentFrustum.y;
    float ndcZ = raw * 2.0 - 1.0;
    zEye = 2.0 * near * far / (far + near - ndcZ * (far - near));
#endif
    sceneT = zEye / max(1e-6, -dir.z);
  }
  return dir;
}
`;

// half-resolution pass: the layered cloud deck + the miniature weather, premultiplied rgb + coverage alpha
const CLOUD_FS = (wxCommon, wxCloud) => HEAD + wxCommon + wxCloud + `
vec4 cloudLayer(vec2 Q, float idx, vec3 sunL, float layerA) {
  float R = u_R;
  float r = length(Q);
  if (r < R * 0.5) return vec4(0.0);
  vec2 drift = vec2(u_time * 7.0, u_time * 2.6) * (1.0 + idx * 0.35);
  vec2 q = Q + drift;
  float n1 = dio_fbm3(q / (R * 0.30) + idx * 7.31);
  float edge = R * (0.96 + 0.07 * idx) + (n1 - 0.5) * R * 0.6;
  float cov = smoothstep(edge - R * 0.10, edge + R * 0.32, r);
  if (cov <= 0.0) return vec4(0.0);
  float n2 = dio_fbm(q / (R * 0.16) + idx * 3.17);
  float dens = cov * (0.62 + 0.75 * n2 + (u_cover - 0.5) * 0.4);
  float a = smoothstep(0.3, 0.64, dens) * layerA;
  // lighting: brighter where density falls off toward the sun, darker in the bellies
  float nS = dio_fbm3(q / (R * 0.16) + idx * 3.17 + sunL.xy * 0.7);
  float lit = clamp(0.66 + (n2 - nS) * 2.2 + 0.22 * (n1 - 0.5) + 0.15 * idx, 0.0, 1.15);
  vec3 day = mix(vec3(0.66, 0.70, 0.78), vec3(1.0, 0.985, 0.955), lit);
  day = mix(day, day * vec3(1.10, 0.86, 0.74), u_dusk * (0.35 + 0.5 * lit));
  day = mix(day, day * vec3(0.70, 0.72, 0.78), u_wxW.w * 0.75); // storm / overcast gloom
  vec3 col = day;
  if (u_night > 0.01) {
    vec3 nightC = mix(vec3(0.045, 0.06, 0.10), vec3(0.15, 0.18, 0.26), lit);
    // city glow under the deck: strongest at the rim of the hole, patchy further out
    float glow = (1.0 - smoothstep(R * 0.85, R * 2.6, r)) * (0.35 + 0.65 * n1) * (1.0 - 0.25 * idx);
    nightC += vec3(0.62, 0.36, 0.16) * glow * 0.42 * (1.15 - lit * 0.6);
    col = mix(day, nightC, u_night);
  }
  // lightning in the miniature storm lights the near deck
  if (u_wxF.w > 0.01) col += vec3(0.7, 0.75, 0.92) * u_wxF.w * 0.07 * exp(-length(Q - u_wxF.xy) / (R * 0.7));
  return vec4(col * a, a);
}

void main() {
  vec2 uv = v_textureCoordinates;
  if (u_strength <= 0.001) { out_FragColor = vec4(0.0); return; }
  float sceneT; bool sky;
  vec3 dir = viewRay(uv, sceneT, sky);
  vec3 camL = toLocal(vec3(0.0));
  vec3 dirL = dirLocal(dir);
  vec3 sunL = normalize(dirLocal(czm_sunDirectionEC));
  vec3 acc = vec3(0.0);
  float T = 1.0;
  // miniature weather over the table: cotton clouds, rain / snow shafts, bolt - sorted by depth and
  // merged with the ring layers below (front to back)
  float keep = wx_keep(camL, dirL);
  float et0, et1, et2;
  vec4 ex0 = wx_clouds(camL, dirL, sceneT, keep, et0);
  vec4 ex1 = wx_precip(camL, dirL, sceneT, keep, et1);
  vec4 ex2 = wx_bolt(camL, dirL, sceneT, et2);
  if (wx_debugPrecip()) { out_FragColor = vec4(vec3(ex1.a), 1.0); return; }
  if (et1 < et0) { vec4 c = ex0; ex0 = ex1; ex1 = c; float q = et0; et0 = et1; et1 = q; }
  if (et2 < et1) { vec4 c = ex1; ex1 = ex2; ex2 = c; float q = et1; et1 = et2; et2 = q; }
  if (et1 < et0) { vec4 c = ex0; ex0 = ex1; ex1 = c; float q = et0; et0 = et1; et1 = q; }
  int nx = 0;
  float H = u_cloudH;
  bool above = camL.z > H;
  for (int k = 0; k < 3; k++) {
    float idx = above ? float(k) : float(2 - k);        // 0 = top layer
    float h = H * (1.0 - idx * 0.36);
    if (abs(dirL.z) < 1e-5) continue;
    float t = (h - camL.z) / dirL.z;
    if (t <= 0.0 || t >= sceneT) continue;
    if (nx == 0 && et0 < t) { acc += T * ex0.rgb; T *= 1.0 - ex0.a; nx = 1; }
    if (nx == 1 && et1 < t) { acc += T * ex1.rgb; T *= 1.0 - ex1.a; nx = 2; }
    if (nx == 2 && et2 < t) { acc += T * ex2.rgb; T *= 1.0 - ex2.a; nx = 3; }
    vec2 Q = (camL + dirL * t).xy;
    float layerA = idx < 0.5 ? 0.9 : idx < 1.5 ? 0.96 : 1.0;
    vec4 c = cloudLayer(Q, idx, sunL, layerA);
    { // every layer closes the deck completely far out (nothing but clouds beyond the painted area)
      float far = smoothstep(u_maskHalf * 0.72, u_maskHalf * 0.9, length(Q)) * (idx > 1.5 ? 1.0 : 0.85);
      if (far > 0.0) {
        vec3 base = c.a > 0.02 ? c.rgb / c.a : mix(vec3(0.86, 0.88, 0.92), vec3(0.07, 0.09, 0.14), u_night);
        c = mix(c, vec4(base, 1.0), far);
      }
    }
    acc += T * c.rgb;
    T *= 1.0 - c.a;
  }
  if (nx == 0) { acc += T * ex0.rgb; T *= 1.0 - ex0.a; nx = 1; }
  if (nx == 1) { acc += T * ex1.rgb; T *= 1.0 - ex1.a; nx = 2; }
  if (nx == 2) { acc += T * ex2.rgb; T *= 1.0 - ex2.a; }
  // horizon / sky pixels are fully clouded
  if (sky) {
    float tg = dirL.z < -1e-5 ? -camL.z / dirL.z : 1e9;
    vec2 g = (camL + dirL * tg).xy;
    if (length(g) > u_R * 1.2) { acc += T * mix(vec3(0.9, 0.92, 0.95), vec3(0.06, 0.08, 0.12), u_night); T = 0.0; }
  }
  out_FragColor = vec4(acc, 1.0 - T);
}
`;

// full-resolution pass: water, miniature weather on the table, rim mist, cloud composite, colour grade
const MAIN_FS = (wxCommon, wxGround) => HEAD + wxCommon + wxGround + `
uniform sampler2D u_mask;
uniform sampler2D u_clouds;
float waveH(vec2 p, float t, float s) {
  return dio_noise(p / s + vec2(t * 0.06, t * 0.035)) + 0.5 * dio_noise(p / (s * 0.47) - vec2(t * 0.05, -t * 0.07));
}
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 scene = texture(colorTexture, uv);
  if (u_strength <= 0.001) { out_FragColor = scene; return; }
  vec3 col = scene.rgb;
  float sceneT; bool sky;
  vec3 dir = viewRay(uv, sceneT, sky);
  if (!sky) {
    vec3 camL = toLocal(vec3(0.0));
    vec3 gL = toLocal(dir * sceneT);
    float rG = length(gL.xy);
    float alt = gL.z + dot(gL.xy, gL.xy) / 12742000.0;
    // ------------------------------------------------------------ water
    if (alt < 3.0 && max(abs(gL.x), abs(gL.y)) < u_maskHalf) {
      float m = texture(u_mask, gL.xy / (2.0 * u_maskHalf) + 0.5).r;
      float hue = smoothstep(0.015, 0.09, (col.g + col.b) * 0.5 - col.r) * step(col.r * 1.05, col.b + 0.03);
      float w = smoothstep(0.5, 0.6, m) * hue;
      if (w > 0.0) {
        vec3 sunL = normalize(dirLocal(czm_sunDirectionEC));
        float s = max(35.0, sceneT * 0.0028);  // wavelength follows the pixel footprint (no shimmer)
        float e = s * 0.15;
        float h0 = waveH(gL.xy, u_time, s), hx = waveH(gL.xy + vec2(e, 0.0), u_time, s), hy = waveH(gL.xy + vec2(0.0, e), u_time, s);
        vec3 nrm = normalize(vec3((h0 - hx) * 1.6, (h0 - hy) * 1.6, 1.0));
        vec3 V = normalize(camL - gL);
        vec3 Hh = normalize(sunL + V);
        float sunUp = smoothstep(-0.02, 0.12, sunL.z);
        { // fine ripples on top of the swell: small, sparkling glints instead of big blotches
          float sf = s * 0.16;
          vec2 q = gL.xy / sf + vec2(u_time * 0.35, u_time * 0.22);
          float f0 = dio_noise(q), f1 = dio_noise(q + vec2(0.3, 0.0)), f2 = dio_noise(q + vec2(0.0, 0.3));
          nrm = normalize(nrm + vec3((f0 - f1) * 1.4, (f0 - f2) * 1.4, 0.0));
        }
        float spec = pow(max(dot(nrm, Hh), 0.0), 260.0) * sunUp * (1.0 - u_night) * 0.5;
        vec3 wc = col * (0.93 + 0.16 * (h0 - 0.75));
        // fine wind streaks (stretched ripples, scale follows the pixel footprint like the waves)
        float fine = dio_noise(vec2(gL.x * 0.35 + gL.y * 0.12, gL.y * 1.4 - gL.x * 0.08) / (s * 0.09) + vec2(u_time * 0.25, 0.0));
        wc *= 0.965 + 0.07 * fine;
        wc = mix(wc, wc * vec3(0.84, 0.95, 1.02), smoothstep(0.75, 1.0, m) * 0.5);
        wc += spec * vec3(1.0, 0.94, 0.82) * 1.4;
        wc += u_night * pow(max(dot(nrm, normalize(vec3(0.3, 0.6, 1.0))), 0.0), 40.0) * vec3(0.15, 0.17, 0.22);
        // shoreline foam: bands rolling toward the shore
        float shore = 1.0 - smoothstep(0.52, 0.74, m);
        float fn = dio_noise(gL.xy / 60.0 + vec2(u_time * 0.12, 0.0));
        float bands = 0.5 + 0.5 * sin(m * 70.0 - u_time * 1.3 + fn * 5.0);
        float foam = shore * (0.22 + 0.6 * smoothstep(0.62, 0.95, bands));
        wc = mix(wc, vec3(0.95, 0.98, 0.98) * (1.0 - 0.72 * u_night), clamp(foam, 0.0, 1.0) * 0.75);
        col = mix(col, wc, w);
      }
    }
    // ------------------------------------------------------------ miniature weather on the table
    col = wx_ground(col, gL, normalize(gL - camL), alt);
    // ------------------------------------------------------------ mist at the rim of the hole
    float mist = smoothstep(u_R * 0.7, u_R * 1.05, rG) * 0.3 * (alt < 400.0 ? 1.0 : 0.3);
    col = mix(col, mix(vec3(0.94, 0.95, 0.96), vec3(0.08, 0.10, 0.16), u_night), mist);
  }
  vec4 cl = texture(u_clouds, uv);
  vec3 outC = cl.rgb + (1.0 - cl.a) * col;
  // ------------------------------------------------------------ grade
  float l = dot(outC, vec3(0.299, 0.587, 0.114));
  vec3 g = mix(vec3(l), outC, 1.12);
  g = (g - 0.5) * 1.05 + 0.5;
  g *= mix(vec3(1.0), vec3(1.035, 1.0, 0.95), smoothstep(0.45, 1.0, l) * (1.0 - u_night));
  g = mix(g, g * vec3(0.86, 0.93, 1.12), u_night * 0.45);
  out_FragColor = vec4(mix(scene.rgb, clamp(g, 0.0, 1.0), u_strength), scene.a);
}
`;

const TILT_FS = `
uniform sampler2D colorTexture;
uniform float u_amount;
uniform float u_strength;
in vec2 v_textureCoordinates;
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 base = texture(colorTexture, uv);
  if (u_strength <= 0.001) { out_FragColor = base; return; }
  vec2 d = uv - vec2(0.5, 0.5);
  // focus band through the middle; blur grows toward the top/bottom and the far corners
  float band = smoothstep(0.16, 0.5, abs(d.y) * 1.05 + 0.3 * abs(d.x));
  float rad = band * u_amount * u_strength;
  vec3 c = base.rgb;
  if (rad > 0.25) {
    vec2 px = 1.0 / czm_viewport.zw;
    vec3 sum = base.rgb;
    for (int i = 0; i < 12; i++) {
      float fi = float(i);
      float a = fi * 2.39996;
      float r = sqrt((fi + 0.5) / 12.0) * rad;
      sum += texture(colorTexture, uv + vec2(cos(a), sin(a)) * r * px).rgb;
    }
    c = sum / 13.0;
  }
  // vignette
  float v = smoothstep(0.42, 1.05, length(d * vec2(1.15, 1.0)) * 1.25);
  c *= 1.0 - 0.3 * v * u_strength;
  out_FragColor = vec4(c, base.a);
}`;

export class DioramaPost {
  constructor(viewer) {
    this.viewer = viewer;
    this.state = {
      R: 4000, time: 0, strength: 0, night: 0, dusk: 0, cloudH: 1200, cover: 0.5, maskHalf: 8000, tilt: 3.2,
      c: new Cesium.Cartesian3(), e: new Cesium.Cartesian3(1, 0, 0), n: new Cesium.Cartesian3(0, 1, 0), u: new Cesium.Cartesian3(0, 0, 1),
    };
    this.maskCanvas = blankMask();
    this.maskTex = null; // Cesium.Texture created lazily from maskCanvas (a function uniform: never undefined)
    this.maskDirty = true;
    this.wx = new DioramaWeather(viewer); // miniature weather (weather.js)
    this.stages = viewer.scene.postProcessStages;
    this.measure = false; this.gpuMs = 0; this.gpuLog = []; this.openQ = null;
    this.on = false;
    this.broken = null; // {variant, where, msg}: a stage threw; heal() rebuilds at the next frame
    this.failures = [];
    // Never let the miniature weather break the diorama (or Cesium's render loop): the plain
    // diorama look ("base", weather stubbed out) goes in first; the weather variant's programs are
    // compiled off the render path (validateWx) and only swapped in once they link. Any later
    // exception in a stage is caught (guard) and drops back to "base".
    this.build("base");
    this.wxState = this.wx.webgl2 ? "pending" : "off";
    this.setEnabled(false);
  }

  /** creates and adds the stages: "wx" (with the miniature weather) or "base" (the plain diorama) */
  build(variant) {
    const S = this.state, wx = variant === "wx";
    const U = () => ({
      u_maskHalf: () => S.maskHalf, u_R: () => S.R, u_time: () => S.time, u_strength: () => S.strength,
      u_night: () => S.night, u_dusk: () => S.dusk, u_cloudH: () => S.cloudH, u_cover: () => S.cover,
      u_c: () => S.c, u_e: () => S.e, u_n: () => S.n, u_u: () => S.u,
      ...this.wx.uniforms(wx),
    });
    const fs = this.sources(variant);
    this.clouds = new Cesium.PostProcessStage({ name: "diorama_clouds", fragmentShader: fs.clouds, uniforms: U(), textureScale: 0.5 });
    this.mainStage = new Cesium.PostProcessStage({ name: "diorama_main", fragmentShader: fs.main, uniforms: { ...U(), u_mask: () => this.texture(), u_clouds: "diorama_clouds" } });
    this.main = new Cesium.PostProcessStageComposite({ name: "diorama_comp", stages: [this.clouds, this.mainStage], inputPreviousStageTexture: false });
    this.tilt = new Cesium.PostProcessStage({
      name: "diorama_tilt",
      fragmentShader: TILT_FS,
      uniforms: { u_amount: () => S.tilt, u_strength: () => S.strength },
    });
    this.guard(this.clouds, "begin");
    this.guard(this.mainStage, "end");
    this.guard(this.tilt, null);
    this.stages.add(this.main);
    this.stages.add(this.tilt);
    this.variant = variant;
    this.setEnabled(this.on);
  }

  sources(variant) {
    const wx = variant === "wx";
    return {
      clouds: CLOUD_FS(wx ? WX_COMMON : WX_STUB_COMMON, wx ? WX_CLOUD : WX_STUB_CLOUD),
      main: MAIN_FS(wx ? WX_COMMON : WX_STUB_COMMON, wx ? WX_GROUND : WX_STUB_GROUND),
    };
  }

  removeStages() {
    for (const s of [this.main, this.tilt]) {
      try { if (s && this.stages.contains?.(s)) this.stages.remove(s); } catch (e) { console.warn("[diorama] post remove", e); }
    }
  }

  /** every stage update / draw runs inside try/catch: an exception (shader compile / link error,
   *  lost texture...) marks the post broken instead of reaching Cesium's render loop */
  guard(stage, timer) {
    const self = this;
    stage.update = function (...a) {
      if (self.broken) { this._ready = false; return; }
      try { Cesium.PostProcessStage.prototype.update.apply(this, a); }
      catch (e) { self.fail(e, `${this.name} update`); this._ready = false; }
    };
    stage.execute = function (context, ...a) {
      if (self.broken) return;
      try {
        if (timer) self.timer(context, timer === "begin");
        Cesium.PostProcessStage.prototype.execute.call(this, context, ...a);
        if (timer === "end") self.timer(context, false);
      } catch (e) { self.fail(e, `${this.name} draw`); }
    };
  }

  fail(e, where) {
    if (this.broken) return;
    this.broken = { variant: this.variant, where, msg: String(e?.message || e).slice(0, 400) };
    this.failures.push({ ...this.broken, t: Date.now() });
    console.warn(`[diorama] post stage failed (${where}): ${this.variant === "wx" ? "back to the diorama look without the miniature weather" : "diorama post-processing off"}`, e);
  }

  /** per frame from Diorama.frame (preRender - outside the render loop's stage execution):
   *  validates / swaps in the weather variant, rebuilds after a failure */
  tick() {
    if (this.broken) {
      const was = this.broken.variant;
      this.removeStages();
      this.broken = null;
      if (was === "wx") { this.wxState = "failed"; this.safeBuild("base"); }
      else this.kill();
      return;
    }
    if (this.wxState === "pending" || this.wxState === "compiling") {
      const st = this.validateWx();
      if (st === "ok") {
        this.wxState = "on";
        this.removeStages();
        this.safeBuild("wx");
      } else if (st === "failed") this.wxState = "failed";
    }
  }

  safeBuild(variant) {
    try { this.build(variant); }
    catch (e) {
      console.warn(`[diorama] post build (${variant}) failed`, e);
      this.removeStages();
      if (variant === "wx") { this.wxState = "failed"; this.safeBuild("base"); } else this.kill();
    }
  }

  /** last resort: no diorama post at all (the painted table still works) */
  kill() {
    this.dead = true;
    this.main = { enabled: false, destroy() {} };
    this.tilt = { enabled: false, destroy() {} };
  }

  /** compiles + links the weather variant's two programs with raw GL (KHR_parallel_shader_compile:
   *  in the background) from the exact text Cesium will generate -> "ok" | "failed" | "compiling".
   *  A failure is logged as a warning only (Cesium never sees the program). Chrome's program cache
   *  then makes Cesium's own link of the same text cheap. */
  validateWx() {
    const scene = this.viewer.scene, context = scene.context, gl = context?._gl;
    const v = this.val || (this.val = { jobs: null, t0: performance.now() });
    try {
      if (!v.jobs) {
        if (!gl || !Cesium.ShaderSource || typeof context.createViewportQuadCommand !== "function") return "ok"; // can't pre-check: rely on the guard
        this.khr = gl.getExtension("KHR_parallel_shader_compile") || null;
        const logDepth = !!(scene.frameState?.useLogDepth ?? scene.logarithmicDepthBuffer);
        const fs = this.sources("wx");
        v.jobs = [fs.clouds, fs.main].map(src => {
          const cmd = context.createViewportQuadCommand(new Cesium.ShaderSource({ defines: [logDepth ? "LOG_DEPTH" : ""], sources: [src] }), { uniformMap: {} });
          const sp = cmd.shaderProgram;
          const vt = sp?._vertexShaderText, ft = sp?._fragmentShaderText, locs = sp?._attributeLocations;
          try { sp?.destroy(); } catch { /* cached */ }
          if (typeof vt !== "string" || typeof ft !== "string") return { skip: true };
          const vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, vt); gl.compileShader(vs);
          const f = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(f, ft); gl.compileShader(f);
          const prog = gl.createProgram();
          gl.attachShader(prog, vs); gl.attachShader(prog, f);
          if (locs) for (const a in locs) if (Object.prototype.hasOwnProperty.call(locs, a)) gl.bindAttribLocation(prog, locs[a], a);
          gl.linkProgram(prog);
          return { prog, vs, fs: f };
        });
        this.wxState = "compiling";
      }
      let pending = false, failed = null;
      for (const j of v.jobs) {
        if (j.skip || j.done) continue;
        if (this.khr && !gl.getProgramParameter(j.prog, this.khr.COMPLETION_STATUS_KHR) && performance.now() - v.t0 < 20000) { pending = true; continue; }
        j.ok = !!gl.getProgramParameter(j.prog, gl.LINK_STATUS);
        if (!j.ok) failed = gl.getShaderInfoLog(j.fs) || gl.getProgramInfoLog(j.prog) || "link failed";
        gl.deleteShader(j.vs); gl.deleteShader(j.fs); gl.deleteProgram(j.prog);
        j.done = true;
      }
      if (failed) {
        console.warn("[diorama] miniature weather shaders did not compile - keeping the plain diorama look", String(failed).slice(0, 800));
        this.failures.push({ variant: "wx", where: "compile", msg: String(failed).slice(0, 400), t: Date.now() });
        return "failed";
      }
      if (pending) return "compiling";
      this.wxCompileMs = Math.round(performance.now() - v.t0);
      return "ok";
    } catch (e) {
      console.warn("[diorama] miniature weather shader check failed - keeping the plain diorama look", e);
      return "failed";
    }
  }

  timer(context, begin) {
    try {
      const gl = context._gl;
      if (this.openQ) { gl.endQuery(this.tq.TIME_ELAPSED_EXT); this.openQ = null; }
      if (begin && this.measure) this.openQ = this.timerBegin(context);
    } catch { this.measure = false; this.openQ = null; }
  }

  setMask(canvas, half) {
    this.state.maskHalf = half;
    this.maskCanvas = canvas || blankMask();
    this.maskDirty = true;
  }

  /** no bundle shown: drop the 2048² mask canvas + texture (texture() makes a blank one on demand) */
  releaseMask() {
    this.maskTex?.destroy();
    this.maskTex = null;
    this.maskCanvas = blankMask();
    this.maskDirty = true;
  }

  /** (re)creates the water mask texture on demand — called from the uniform function while drawing */
  texture() {
    if (this.maskDirty || !this.maskTex) {
      const context = this.viewer.scene.context;
      const tex = new Cesium.Texture({
        context, source: this.maskCanvas, flipY: true,
        sampler: new Cesium.Sampler({ minificationFilter: Cesium.TextureMinificationFilter.LINEAR, magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR }),
      });
      this.maskTex?.destroy();
      this.maskTex = tex;
      this.maskDirty = false;
    }
    return this.maskTex;
  }

  setEnabled(v) {
    this.on = !!v;
    if (this.dead) return;
    this.main.enabled = this.on;
    this.tilt.enabled = this.on && this.state.tilt > 0.01;
  }

  get enabled() { return this.main.enabled; }

  /** debug GPU timer around the clouds + main composite (EXT_disjoint_timer_query_webgl2):
   *  set post.measure = true, read post.gpuMs (smoothed) / post.gpuLog */
  timerBegin(context) {
    const gl = context._gl;
    if (this.tq === undefined) this.tq = gl.getExtension?.("EXT_disjoint_timer_query_webgl2") || null;
    if (!this.tq || typeof gl.createQuery !== "function") return null;
    const pend = (this.pendingQ ||= []);
    for (let i = pend.length - 1; i >= 0; i--) {
      const q = pend[i];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      if (!gl.getParameter(this.tq.GPU_DISJOINT_EXT)) {
        const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        this.gpuLog.push(+ms.toFixed(3));
        if (this.gpuLog.length > 120) this.gpuLog.shift();
        if (ms < 200) this.gpuMs = this.gpuMs ? this.gpuMs * 0.9 + ms * 0.1 : ms;
      }
      gl.deleteQuery(q); pend.splice(i, 1);
    }
    if (pend.length > 4) return null;
    const q = gl.createQuery();
    gl.beginQuery(this.tq.TIME_ELAPSED_EXT, q);
    pend.push(q);
    return q;
  }

  /** world frame of the diorama centre expressed in eye coordinates (computed in double precision) */
  updateFrame(centerWC, enu) {
    const V = this.viewer.scene.camera.viewMatrix;
    const S = this.state;
    Cesium.Matrix4.multiplyByPoint(V, centerWC, S.c);
    const col = (i, out) => {
      out.x = enu[i * 4]; out.y = enu[i * 4 + 1]; out.z = enu[i * 4 + 2];
      return Cesium.Cartesian3.normalize(Cesium.Matrix4.multiplyByPointAsVector(V, out, out), out);
    };
    col(0, S.e); col(1, S.n); col(2, S.u);
  }

  info() {
    return { variant: this.variant, wx: this.wxState, compileMs: this.wxCompileMs, dead: !!this.dead, broken: this.broken, failures: this.failures.slice(-5), gpuMs: +this.gpuMs.toFixed(3) };
  }

  destroy() {
    this.maskTex?.destroy();
    this.wx?.destroy();
    this.removeStages();
  }
}

function blankMask() {
  const c = document.createElement("canvas");
  c.width = c.height = 4;
  const g = c.getContext("2d");
  g.fillStyle = "#000"; g.fillRect(0, 0, 4, 4);
  return c;
}
