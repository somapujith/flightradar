// Full-screen cumulus overlay (WebGL2, half resolution, CSS-upscaled). A soft back fog plus three
// parallax layers of Perlin-Worley "cauliflower" puffs, shaded as height fields (normal from the
// density gradient) along the screen-space sun / moon direction, rolled in from the screen edges
// (uClose) and parted from the centre outward (uOpen). Noise comes from one precomputed tileable
// RGBA texture (value noise + three Worley octaves), so a pixel costs ~25 texture fetches.
// Costs nothing when idle: the owner only calls draw() from its own RAF loop while the effect runs.

const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
uniform sampler2D uNoise;   // r: value fbm, g/b/a: inverted Worley (8 / 16 / 32 cells), all tileable
uniform vec2 uRes;
uniform float uTime, uClose, uOpen, uNight, uFade, uSeed;
uniform vec3 uLight;        // xy: screen-space light dir (y up), z: >0 = light behind the clouds
out vec4 outColor;

const mat2 R1 = mat2(0.80, 0.60, -0.60, 0.80);
const mat2 R2 = mat2(0.36, -0.93, 0.93, 0.36);

// cumulus density 0..1: dome-shaped Worley puffs (big heaps, medium and small bumps) eroded by value
// noise. p is in texture tiles (the screen spans ~half a tile, so the tiling never shows); the
// 1024^2 texture keeps magnification ~2x, so bilinear gradients stay smooth enough for lighting.
float shapeLQ(vec2 p) {
  vec4 a = texture(uNoise, p);
  vec4 b = texture(uNoise, R1 * p * 2.3 + 0.31);
  float puff = a.g * 0.60 + a.b * 0.26 + a.a * 0.09 + b.a * 0.05;
  float f = a.r * 0.65 + b.r * 0.35;
  return clamp(puff * 1.3 - 0.40 + (f - 0.5) * 0.7, 0.0, 1.0);
}
float shapeHQ(vec2 p) {
  float s = shapeLQ(p);
  vec4 c = texture(uNoise, R2 * p * 5.3 + 0.71);
  return clamp(s + (c.a - 0.5) * 0.10 + (c.b - 0.5) * 0.06, 0.0, 1.0);
}
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float asp = uRes.x / uRes.y;
  vec2 q0 = (uv - 0.5) * vec2(asp, 1.0);
  float rMax = length(vec2(asp, 1.0)) * 0.5;
  float r = length(q0) / rMax;                   // 0 centre .. 1 corner
  vec2 radial = q0 / max(1e-4, length(q0));
  float ec = uClose * uClose * (3.0 - 2.0 * uClose);
  float eo = uOpen * uOpen * (3.0 - 2.0 * uOpen);
  float back = clamp(uLight.z, 0.0, 1.0);
  vec3 L = normalize(vec3(uLight.xy, 0.85 - 0.5 * back));

  // palette: sunlit cumulus by day, moonlit slate-blue at night
  vec3 lit = mix(vec3(1.0, 0.975, 0.94), vec3(0.36, 0.43, 0.56), uNight);
  vec3 mid = mix(vec3(0.78, 0.82, 0.88), vec3(0.15, 0.19, 0.27), uNight);
  vec3 sh  = mix(vec3(0.47, 0.53, 0.63), vec3(0.04, 0.055, 0.09), uNight);
  vec3 sky = mix(vec3(0.70, 0.80, 0.95), vec3(0.10, 0.14, 0.22), uNight);

  vec2 seed = vec2(uSeed * 37.0, uSeed * 23.0);
  vec3 col = vec3(0.0);
  float alpha = 0.0;
  // front -> back (k = 0 nearest), early out once opaque
  for (int k = 0; k < 3; k++) {
    if (alpha > 0.985) break;
    float fk = float(k);
    float depth = 1.0 - 0.3 * fk;               // parallax strength
    // camera push: slow drift forward while closed, a fast fly-through while the clouds part
    float push = 1.0 + uTime * 0.045 * depth + eo * eo * (2.6 - 0.8 * fk);
    vec2 q = q0 / push;
    // roll in from the edges: each layer slides inward as it closes
    q += radial * ((1.0 - ec) * 0.42 * depth);
    q += vec2(uTime * 0.010 * (1.0 + fk), -uTime * 0.004);
    float scale = 0.22 + 0.14 * fk;             // near layers: big puffs
    vec2 p = (k == 1 ? R1 : k == 2 ? R2 : mat2(1.0)) * (q * scale) + seed * 0.05 + fk * vec2(0.37, 0.61);

    // coverage: a ragged front advancing from the edges, and (clearing) a hole growing from the centre
    float rag = (texture(uNoise, p * 0.5 + 0.5).r - 0.5) * 0.8;
    float front = mix(1.45, -0.85, clamp(ec * (1.0 + 0.12 * (2.0 - fk)) - 0.06 * (2.0 - fk), 0.0, 1.0));
    float cover = smoothstep(front - 0.30, front + 0.30, r + rag);
    float hole = mix(-0.7, 1.85, clamp(eo * (1.0 + 0.3 * (2.0 - fk)), 0.0, 1.0));
    cover *= smoothstep(hole - 0.35, hole + 0.35, r + rag * 1.3);
    if (cover < 0.01) continue;

    // macro structure: towering heaps and deep valleys between them
    float macro = smoothstep(0.25, 0.75, texture(uNoise, p * 0.35 + 0.13).r);
    float s = shapeHQ(p) * mix(0.62, 1.12, macro);
    float h = s + cover * 1.05 - 1.0 + 0.25 * cover * cover * ec * (1.0 - eo);
    if (h <= 0.0) continue;
    float d = smoothstep(0.0, 0.07 + 0.05 * fk + 0.12 * (1.0 - cover), h);   // crisp near puffs, softer far ones
    float t = smoothstep(0.0, 0.55, h) * smoothstep(0.15, 0.6, s); // thickness (follows the puffs, not the front)
    // height-field normal from the density gradient (dome profile: sqrt)
    float e = 0.0035;
    float s0 = shapeLQ(p), sx = shapeLQ(p + vec2(e, 0.0)), sy = shapeLQ(p + vec2(0.0, e));
    vec2 grad = vec2(sx - s0, sy - s0) / e * mix(0.62, 1.12, macro);
    vec3 n = normalize(vec3(-grad * (0.045 - 0.008 * fk), 1.0));
    float diff = clamp(dot(n, L) * 0.72 + 0.28, 0.0, 1.0);
    float ao = mix(0.6, 1.0, smoothstep(0.05, 0.85, s)) * mix(0.86, 1.0, macro);
    vec3 c = mix(sh, mid, diff);
    c = mix(c, lit, diff * diff * (0.6 + 0.4 * t));
    c *= ao;
   c += sky * 0.10 * clamp(n.y + 0.4, 0.0, 1.0);          // skylight on puff tops
    // silver lining on thin edges, strongest when backlit
    float rim = d * (1.0 - t) * back * smoothstep(0.3, 0.9, back);
    c += lit * rim * 0.45 * (1.0 - 0.5 * uNight);
    // aerial perspective: farther layers flatter and bluer
    c = mix(c, mix(mid, sky, 0.3), fk * 0.16);
    float a = d * (0.92 + 0.08 * t);
    col += (1.0 - alpha) * a * c;
    alpha += (1.0 - alpha) * a;
  }
  // back fog: the closed bank is always fully opaque, a soft luminous core behind the puffs
  if (alpha < 0.985) {
    vec2 fq = q0 / (1.0 + uTime * 0.02 + eo * 1.2) + seed * 0.1;
    float fn = texture(uNoise, fq * 0.9).r * 0.6 + texture(uNoise, R1 * fq * 2.1).r * 0.4;
    float rag = (fn - 0.5) * 0.6;
    // lags behind the puffs while closing, clears ahead of them while parting
    float ff = mix(1.7, -0.9, clamp((ec - 0.3) / 0.7, 0.0, 1.0));
    float fh = mix(-0.6, 2.1, clamp(eo * 1.7, 0.0, 1.0));
    float fcov = smoothstep(ff - 0.35, ff + 0.35, r + rag) * smoothstep(fh - 0.4, fh + 0.4, r + rag);
    vec3 fc = mix(mix(mid, lit, 0.25), mix(mid, lit, 0.8), fn) * (1.0 - 0.12 * r);
    float fa = fcov;
    col += (1.0 - alpha) * fa * fc;
    alpha += (1.0 - alpha) * fa;
  }
  // luminous core: inside the closed bank the centre glows (soft white by day, pale moonlight at night)
  float core = ec * (1.0 - eo) * (1.0 - smoothstep(0.0, 0.95, r));
  col = mix(col, mix(mid, lit, 0.85) * alpha, core * 0.38);
  outColor = vec4(col, alpha) * uFade;
}`;

// ---------------------------------------------------------------- tileable noise texture (GPU, once)
// r: value-noise fbm (periods 8..64), g/b/a: smooth-min Worley with sphere-cap profile (8/16/32 cells)
const GEN_FS = `#version 300 es
precision highp float;
uniform float uN;
out vec4 o;
float h1(vec2 c, float P, float s) { c = mod(c, P); return fract(sin(dot(c + s, vec2(127.1, 311.7))) * 43758.5453); }
vec2 h2(vec2 c, float P, float s) { c = mod(c, P); return fract(sin(vec2(dot(c + s, vec2(127.1, 311.7)), dot(c + s, vec2(269.5, 183.3)))) * 43758.5453); }
float value(vec2 uv, float P, float s) {
  vec2 x = uv * P, i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h1(i, P, s), h1(i + vec2(1, 0), P, s), f.x), mix(h1(i + vec2(0, 1), P, s), h1(i + vec2(1, 1), P, s), f.x), f.y);
}
float puffs(vec2 uv, float C, float s) {
  vec2 x = uv * C, i = floor(x), f = fract(x);
  float acc = 0.0;
  for (int y = -1; y <= 1; y++) for (int xx = -1; xx <= 1; xx++) {
    vec2 g = vec2(xx, y);
    vec2 r = g + h2(i + g, C, s) * 0.85 + 0.075 - f;
    acc += exp(-7.0 * length(r));
  }
  float d = max(0.0, -log(acc) / 7.0 + 0.16) * 1.15;   // smooth-min distance: no creases between cells
  d = min(d, 1.0);
  return sqrt(1.0 - d * d);                              // sphere-cap profile
}
void main() {
  vec2 uv = gl_FragCoord.xy / uN;
  float v = value(uv, 8.0, 1.0) * 0.5 + value(uv, 16.0, 2.0) * 0.27 + value(uv, 32.0, 3.0) * 0.15 + value(uv, 64.0, 4.0) * 0.08;
  o = vec4(v, puffs(uv, 8.0, 5.0), puffs(uv, 16.0, 6.0), puffs(uv, 32.0, 7.0));
}`;
export class CloudRenderer {
  constructor(canvas, scale = 0.5) {
    this.canvas = canvas;
    this.scale = scale;
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL2 unavailable");
    this.gl = gl;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram();
    const fs = sh(gl.FRAGMENT_SHADER, FS);
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, fs);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`cloud shader: ${gl.getShaderInfoLog(fs) || gl.getProgramInfoLog(p)}`);
    this.prog = p;
    this.vao = gl.createVertexArray();
    this.u = {};
    for (const n of ["uNoise", "uRes", "uTime", "uClose", "uOpen", "uNight", "uFade", "uSeed", "uLight"]) this.u[n] = gl.getUniformLocation(p, n);
    this.tex = this.makeNoise(1024);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.timer = gl.getExtension("EXT_disjoint_timer_query_webgl2");
    // warm up: first draw compiles / uploads on the driver side, off the effect's critical path
    this.draw({ time: 0, close: 1, open: 0, night: 0, fade: 0, seed: 0, light: [0, 1, 0] }, 64, 64);
  }

  /** render the tileable noise texture once (RGBA16F when renderable, else RGBA8) */
  makeNoise(N) {
    const gl = this.gl;
    const f16 = !!gl.getExtension("EXT_color_buffer_float");
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, Math.log2(N) + 1, f16 ? gl.RGBA16F : gl.RGBA8, N, N);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, GEN_FS));
    gl.linkProgram(p);
    gl.useProgram(p);
    gl.uniform1f(gl.getUniformLocation(p, "uN"), N);
    gl.viewport(0, 0, N, N);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteProgram(p);
    gl.generateMipmap(gl.TEXTURE_2D);
    return tex;
  }

  resize() {
    const c = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(64, Math.round(window.innerWidth * dpr * this.scale));
    const h = Math.max(64, Math.round(window.innerHeight * dpr * this.scale));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return [w, h];
  }

  /** p: { time, close, open, night, fade, seed, light:[x,y,z] } (w/h: explicit size, for warm-up / bench) */
  draw(p, w, h) {
    const gl = this.gl, u = this.u;
    if (w) { this.canvas.width = w; this.canvas.height = h; } else [w, h] = this.resize();
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(u.uNoise, 0);
    gl.uniform2f(u.uRes, w, h);
    gl.uniform1f(u.uTime, p.time);
    gl.uniform1f(u.uClose, p.close);
    gl.uniform1f(u.uOpen, p.open);
    gl.uniform1f(u.uNight, p.night);
    gl.uniform1f(u.uFade, p.fade);
    gl.uniform1f(u.uSeed, p.seed);
    gl.uniform3f(u.uLight, p.light[0], p.light[1], p.light[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** GPU ms of one draw at w x h: timer query when available, else glFinish wall-clock average */
  async bench(params, n = 60, w, h) {
    const gl = this.gl;
    const run = () => { for (let i = 0; i < n; i++) this.draw({ ...params, time: params.time + i * 0.016 }, w, h); };
    this.draw(params, w, h); gl.finish();
    if (this.timer) {
      const q = gl.createQuery();
      gl.beginQuery(this.timer.TIME_ELAPSED_EXT, q);
      run();
      gl.endQuery(this.timer.TIME_ELAPSED_EXT);
      for (let tries = 0; tries < 200; tries++) {
        await new Promise(r => setTimeout(r, 10));
        if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
          if (gl.getParameter(this.timer.GPU_DISJOINT_EXT)) break;
          return { method: "timer-query", ms: gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6 / n, w: this.canvas.width, h: this.canvas.height };
        }
      }
    }
    const t0 = performance.now();
    for (let i = 0; i < n; i++) { this.draw({ ...params, time: params.time + i * 0.016 }, w, h); gl.finish(); }
    return { method: "finish", ms: (performance.now() - t0) / n, w: this.canvas.width, h: this.canvas.height };
  }
}
