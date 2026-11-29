// Livery texture baker: renders a model's triangles into its livery-UV space (gl_Position = uv) with a
// fragment shader that evaluates the airline paint at each texel's model-space position, i.e. classic
// texture baking. Runs in its own small WebGL2 context; the result is read back as RGBA8 (sRGB colour,
// alpha 1 = painted, 0.5 = keep the model's original material there, e.g. glass / gear) and gutters are
// dilated so mip-mapping doesn't bleed chart edges. Pure data in, pixels out (Cesium-agnostic, so the
// flight-card three.js viewer uses the very same bake).
import { schemeFor, hexToRgb } from "./liveryData.js";

const VS = `#version 300 es
in vec2 a_uvL; in vec3 a_pos; in vec2 a_uv0; in float a_reg; in vec3 a_col; in float a_still;
out vec3 v_p; out vec2 v_uv0; flat out float v_reg; out vec3 v_col;
void main() { v_p = a_pos; v_uv0 = a_uv0; v_reg = a_still > 0.5 ? a_reg : 6.0; v_col = a_col; gl_Position = vec4(a_uvL * 2.0 - 1.0, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
uniform vec3 u_tail, u_accent, u_tail3, u_crown, u_belly, u_c1, u_c2, u_eng, u_tip, u_stab;
uniform vec4 u_bands, u_bands2, u_fus, u_fin, u_fin2, u_eng0, u_eng1, u_win, u_tbox, u_lbox, u_door, u_doors;
uniform vec2 u_engL, u_wing;
uniform float u_motif, u_mode, u_winX, u_rough, u_hasBase, u_hasTitle, u_hasLogo, u_doorN;
uniform sampler2D u_base, u_title, u_logo;
in vec3 v_p; in vec2 v_uv0; flat in float v_reg; in vec3 v_col;
out vec4 o;
float lv_aa(float e, float x) { float w = max(fwidth(x) * 0.8, 1e-5); return smoothstep(e - w, e + w, x); }
float lv_band(float a, float b, float x) { return lv_aa(a, x) * (1.0 - lv_aa(b, x)); }
float inBox(vec2 t) { return step(0.0, t.x) * step(t.x, 1.0) * step(0.0, t.y) * step(t.y, 1.0); }
// side-aware box coordinates: left side (+x) reads nose -> tail, right side tail -> nose, never mirrored
vec2 sideUv(vec3 p, float zFront, float zBack, float y0, float y1) {
  float len = max(zFront - zBack, 0.01);
  float u = p.x >= 0.0 ? (zFront - p.z) / len : (p.z - zBack) / len;
  return vec2(u, (p.y - y0) / max(y1 - y0, 0.01));
}
vec3 over(vec3 c, sampler2D tex, vec2 t) {
  vec4 s = textureLod(tex, t, 0.0);
  float a = s.a * inBox(t);
  return a > 0.002 ? mix(c, s.rgb / max(s.a, 1e-3), a) : c;
}
vec3 lv_tail(vec3 p) {
  float finH = max(u_fin.y - u_fin.x, 0.1);
  float h = clamp((p.y - u_fin.x) / finH, 0.0, 1.0);
  float le = mix(u_fin.z, u_fin.w, h), te = mix(u_fin2.x, u_fin2.y, h);
  float ch = max(le - te, 0.1);
  float s = (le - p.z) / ch;
  float mp = u_bands2.w;
  int m = int(u_motif + 0.5);
  vec3 c = u_tail;
  if (m == 1) c = mix(u_tail, u_accent, lv_aa(mp, h + 0.8 * s));
  else if (m == 2) { float q = h + 0.9 * s; c = mix(c, u_accent, lv_band(mp - 0.14, mp + 0.14, q)); c = mix(c, u_tail3, lv_band(mp + 0.19, mp + 0.29, q)); }
  else if (m == 3) { float r = length(vec2((s - 0.5) * ch, (h - 0.55) * finH)) / finH; c = mix(c, u_accent, 1.0 - lv_aa(mp, r)); c = mix(c, u_tail3, 1.0 - lv_aa(mp * 0.7, r)); }
  else if (m == 4) c = mix(u_tail, u_accent, smoothstep(0.0, 1.0, h));
  else if (m == 5) { c = mix(c, u_accent, lv_band(mp, mp + 0.2, h)); c = mix(c, u_tail3, lv_band(mp + 0.2, mp + 0.36, h)); }
  else if (m == 6) { float q = s * 1.15 + h * 0.5; c = mix(u_accent, u_tail, lv_aa(0.5, q)); c = mix(c, u_tail3, lv_aa(0.95, q)); }
  if (u_hasLogo > 0.5) c = over(c, u_logo, sideUv(p, u_lbox.x + u_lbox.z * 0.5, u_lbox.x - u_lbox.z * 0.5, u_lbox.y - u_lbox.w * 0.5, u_lbox.y + u_lbox.w * 0.5));
  return c;
}
vec3 lv_fus(vec3 p) {
  float yn = p.y / u_fus.x;
  vec3 c = mix(u_belly, u_crown, lv_aa(u_bands.x, yn));
  c = mix(c, u_c1, lv_band(u_bands.y, u_bands.z, yn));
  c = mix(c, u_c2, lv_band(u_bands2.x, u_bands2.y, yn));
  if (u_bands2.z > 0.0) {
    float zt = (p.z - u_fus.z) / (u_fus.w - u_fus.z);
    c = mix(c, u_tail, 1.0 - lv_aa(u_bands2.z, zt - 0.08 * yn));
  }
  float side = step(0.3 * u_fus.y, abs(p.x));
  if (u_hasTitle > 0.5 && side > 0.5) c = over(c, u_title, sideUv(p, u_tbox.x, u_tbox.y, u_tbox.z, u_tbox.w));
  // door outlines (models without baked-in door detail)
  if (u_doorN > 0.5 && abs(p.x) > 0.45 * u_fus.y) {
    for (int i = 0; i < 4; i++) {
      if (float(i) >= u_doorN) break;
      vec2 d = abs(vec2(p.z - u_doors[i], p.y - u_door.z));
      vec2 hh = u_door.xy * 0.5;
      float lw = u_door.w;
      float outer = step(d.x, hh.x) * step(d.y, hh.y), inner = step(d.x, hh.x - lw) * step(d.y, hh.y - lw);
      c = mix(c, c * 0.5, outer - inner);
    }
  }
  return c;
}
float lv_engine(vec3 p, vec4 e, float hl, inout float lip) {
  if (e.w <= 0.0) return 0.0;
  float d = length(vec2(abs(p.x) - e.x, p.y - e.y));
  float dz = p.z - e.z;
  float inside = step(d, e.w * 1.15) * step(abs(dz), hl * 1.05);
  lip = max(lip, inside * step(hl * 0.8, dz));
  return inside;
}
void main() {
  vec3 p = v_p;
  float ax = abs(p.x);
  vec3 base = v_col;
  if (u_hasBase > 0.5) base *= texture(u_base, v_uv0).rgb;
  vec3 lin = pow(base, vec3(2.2));
  float lum = dot(lin, vec3(0.2126, 0.7152, 0.0722));
  float mx = max(lin.r, max(lin.g, lin.b)), mn = min(lin.r, min(lin.g, lin.b));
  float sat = (mx - mn) / max(mx, 1e-4);
  float winBand = step(u_win.x, p.z) * step(p.z, u_win.y) * step(abs(p.y - u_win.z), u_win.w * 1.8);
  float lip = 0.0;
  int region = int(v_reg + 0.5);
  if (v_reg < -0.5) {
    float eng = lv_engine(p, u_eng0, u_engL.x, lip) + lv_engine(p, u_eng1, u_engL.y, lip);
    if (eng > 0.5) region = 2;
    else if (ax < u_fin2.z && p.y > u_fin.x - 0.15 && p.z < u_fin.z + 0.5) region = 1;
    else if (ax < u_fus.y * 1.12 && p.y > -u_fus.x * 1.1) region = 0;
    else if (p.z < u_fin.z + 0.5) region = 4;
    else region = 3;
  } else if (region == 2) { lv_engine(p, u_eng0, u_engL.x, lip); lv_engine(p, u_eng1, u_engL.y, lip); }
  bool keep = u_mode < 0.5 ? (region >= 5)
    : u_mode < 1.5 ? ((lum < 0.06 && sat < 0.6) || (winBand > 0.5 && lum < 0.04))
    : (u_rough < 0.32 || lum < 0.03);
  if (region >= 5) keep = true;
  vec3 col = base;
  bool paint = !keep;
  if (region == 1) { col = lv_tail(p); paint = true; }
  else if (region == 4) { col = u_stab; paint = true; }
  else if (region == 2) col = lip > 0.5 ? vec3(0.76, 0.78, 0.8) : u_eng;
  else if (region == 0) {
    col = lv_fus(p);
    if (u_mode < 0.5) {
      // procedural cabin windows (the runtime shader adds glass + night glow on top)
      float inBand = step(u_win.x, p.z) * step(p.z, u_win.y) * step(abs(p.y - u_win.z), u_win.w) * step(u_winX, ax);
      float f = fract(p.z / 0.53);
      if (inBand * step(0.3, f) * step(f, 0.72) > 0.5) col = vec3(0.16, 0.18, 0.22);
    }
  } else { paint = paint && ax > u_wing.x; col = u_tip; }
  o = paint ? vec4(col, 1.0) : vec4(base, 0.5);
}`;

// gutter dilation: empty texels take the average of their covered neighbours
const DVS = `#version 300 es
in vec2 a_q; out vec2 v_t; void main() { v_t = a_q * 0.5 + 0.5; gl_Position = vec4(a_q, 0.0, 1.0); }`;
const DFS = `#version 300 es
precision highp float;
uniform sampler2D u_src; uniform vec2 u_px; in vec2 v_t; out vec4 o;
void main() {
  vec4 c = texture(u_src, v_t);
  if (c.a > 0.0) { o = c; return; }
  vec4 acc = vec4(0.0); float n = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    vec4 s = texture(u_src, v_t + vec2(float(x), float(y)) * u_px);
    if (s.a > 0.0) { acc += s; n += 1.0; }
  }
  o = n > 0.0 ? acc / n : vec4(0.0);
}`;

let G = null; // { gl, prog, dprog, ... }
function ctx() {
  if (G) return G;
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(4, 4) : document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
  if (!gl) throw new Error("WebGL2 unavailable for livery baking");
  const sh = (type, src) => {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const program = (vs, fs) => {
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  };
  const prog = program(VS, FS), dprog = program(DVS, DFS);
  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const white = tex2d(gl, 1, 1, new Uint8Array([255, 255, 255, 255]));
  const clear = tex2d(gl, 1, 1, new Uint8Array([0, 0, 0, 0]));
  G = { gl, canvas, prog, dprog, quad, white, clear, uni: new Map() };
  return G;
}

function tex2d(gl, w, h, data, src) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  if (src) {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  } else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

/** Uploads a prepared model (liveryGeom.prepareModel result) into the bake context. */
async function uploadModel(prep) {
  if (prep._bake) return prep._bake;
  const { gl } = ctx();
  const bake = { groups: [], images: [] };
  for (const im of prep.images || []) {
    if (!im) { bake.images.push(null); continue; }
    try {
      const bmp = await createImageBitmap(new Blob([im.bytes], { type: im.mime }));
      // glTF UVs have v down: upload without flip so texture(uv0) matches
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      bmp.close?.();
      bake.images.push(t);
    } catch { bake.images.push(null); }
  }
  for (const g of prep.groups) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, g.verts, gl.STATIC_DRAW);
    const P = G.prog;
    const attr = (name, n, off) => { const l = gl.getAttribLocation(P, name); if (l < 0) return; gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, n, gl.FLOAT, false, 48, off * 4); };
    attr("a_uvL", 2, 0); attr("a_pos", 3, 2); attr("a_uv0", 2, 5); attr("a_reg", 1, 7); attr("a_col", 3, 8); attr("a_still", 1, 11);
    gl.bindVertexArray(null);
    bake.groups.push({ vao, buf, count: g.count, tex: g.texImage >= 0 ? bake.images[g.texImage] : null, rough: g.rough });
  }
  prep._bake = bake;
  return bake;
}

const rgb = hex => hexToRgb(hex);

/**
 * Bakes one livery. info: { prep, mask, meta (fleet entry), airline, assets: { title, logo, logoBox }, size }
 * Returns { width, height, data: Uint8Array (RGBA, row 0 = v 0) }.
 */
export async function bakeLivery(info) {
  const { prep, mask, meta, airline, assets = {} } = info;
  const g0 = ctx();
  const { gl, prog } = g0;
  const bake = await uploadModel(prep);
  const asp = prep.aspect || 1;
  const W = Math.min(4096, Math.round(info.size * Math.sqrt(asp))), H = Math.round(info.size / Math.sqrt(asp));
  const s = schemeFor(airline);
  // targets
  const fbs = [0, 1].map(() => {
    const t = tex2d(gl, W, H, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, fb };
  });
  const extra = [];
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbs[0].fb);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);
    const U = n => gl.getUniformLocation(prog, n);
    const v3 = (n, c) => gl.uniform3f(U(n), c[0], c[1], c[2]);
    const v4 = (n, a, b, c, d) => gl.uniform4f(U(n), a, b, c, d);
    v3("u_tail", rgb(s.t)); v3("u_accent", rgb(s.t2)); v3("u_tail3", rgb(s.t3));
    v3("u_crown", rgb(s.f)); v3("u_belly", rgb(s.b));
    const c1 = s.c[0], c2 = s.c[1];
    v3("u_c1", rgb(c1 ? c1[0] : s.f)); v3("u_c2", rgb(c2 ? c2[0] : s.f));
    v3("u_eng", rgb(s.e)); v3("u_tip", rgb(s.wt)); v3("u_stab", rgb(s.st));
    const motif = assets.logo && s.m === 3 ? 0 : s.m;
    v4("u_bands", s.by, c1 ? c1[1] : 9, c1 ? c1[2] : 9, 0);
    v4("u_bands2", c2 ? c2[1] : 9, c2 ? c2[2] : 9, s.aft || 0, s.mp);
    gl.uniform1f(U("u_motif"), motif);
    gl.uniform1f(U("u_mode"), mask.mode || 0);
    v4("u_fus", mask.R, mask.W, mask.zt, mask.zn);
    v4("u_fin", ...mask.fin.slice(0, 4)); v4("u_fin2", mask.fin[4], mask.fin[5], mask.fin[6], 0);
    const e0 = mask.eng[0] || [0, 0, 0, 0, 0], e1 = mask.eng[1] || [0, 0, 0, 0, 0];
    v4("u_eng0", e0[0], e0[1], e0[2], e0[3]); v4("u_eng1", e1[0], e1[1], e1[2], e1[3]);
    gl.uniform2f(U("u_engL"), e0[4], e1[4]);
    gl.uniform2f(U("u_wing"), meta.span / 2 - Math.max(1.0, meta.span * 0.04), 0);
    const cab = meta.cabin || [0, 0, 0, 0, 99];
    v4("u_win", cab[0], cab[1], cab[2], cab[3]); gl.uniform1f(U("u_winX"), cab[4]);
    const tb = info.titleBox || [0, 1, 0, 0];
    v4("u_tbox", ...tb);
    const lb = assets.logoBox || [0, 0, 0, 0];
    v4("u_lbox", ...lb);
    // doors: front + rear (+ mid on long cabins), only where the model has no door detail of its own
    const L = mask.zn - mask.zt;
    const doors = cab[4] < 50 && (mask.mode || 0) !== 1 ? [cab[1] + L * 0.022, cab[0] - L * 0.012, ...(L > 45 ? [(cab[0] + cab[1]) / 2] : [])] : [];
    gl.uniform1f(U("u_doorN"), doors.length);
    v4("u_doors", doors[0] || 0, doors[1] || 0, doors[2] || 0, 0);
    v4("u_door", mask.R * 0.4, mask.R * 0.86, cab[2] - mask.R * 0.12, Math.max(0.025, mask.R * 0.016));
    // textures: 0 base, 1 title, 2 logo
    const bindTex = (unit, t) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); };
    gl.uniform1i(U("u_base"), 0); gl.uniform1i(U("u_title"), 1); gl.uniform1i(U("u_logo"), 2);
    let tt = g0.clear, lt = g0.clear;
    if (assets.title) { tt = tex2d(gl, 0, 0, null, assets.title); extra.push(tt); }
    if (assets.logo) { lt = tex2d(gl, 0, 0, null, assets.logo); extra.push(lt); }
    gl.uniform1f(U("u_hasTitle"), assets.title ? 1 : 0);
    gl.uniform1f(U("u_hasLogo"), assets.logo ? 1 : 0);
    bindTex(1, tt); bindTex(2, lt);
    for (const g of bake.groups) {
      bindTex(0, g.tex || g0.white);
      gl.uniform1f(U("u_hasBase"), g.tex ? 1 : 0);
      gl.uniform1f(U("u_rough"), g.rough);
      gl.bindVertexArray(g.vao);
      gl.drawArrays(gl.TRIANGLES, 0, g.count);
    }
    gl.bindVertexArray(null);
    // dilation passes (ping-pong): 3 x 2 px
    gl.useProgram(g0.dprog);
    gl.bindBuffer(gl.ARRAY_BUFFER, g0.quad);
    const ql = gl.getAttribLocation(g0.dprog, "a_q");
    gl.enableVertexAttribArray(ql); gl.vertexAttribPointer(ql, 2, gl.FLOAT, false, 0, 0);
    gl.uniform2f(gl.getUniformLocation(g0.dprog, "u_px"), 1 / W, 1 / H);
    gl.uniform1i(gl.getUniformLocation(g0.dprog, "u_src"), 0);
    let src = 0;
    for (let i = 0; i < 3; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbs[1 - src].fb);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, fbs[src].t);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = 1 - src;
    }
    gl.disableVertexAttribArray(ql);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbs[src].fb);
    const data = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, data);
    return { width: W, height: H, data };
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (const f of fbs) { gl.deleteFramebuffer(f.fb); gl.deleteTexture(f.t); }
    for (const t of extra) gl.deleteTexture(t);
  }
}
