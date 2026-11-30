// Weather on the airport surfaces: wet pavement (darker albedo, fresnel sky reflection, puddles with
// rain ripples, sun glints), mirrored light streaks on wet pavement at night, and snow (cleared
// runways with wet tracks and windrows, snowy shoulders / grass / roofs).
//
// Everything is driven by uniforms only: the pavement primitives are built once with these
// appearances, and a change of weather never rebuilds geometry.
//   * SURF      global surface state (wetness / puddles / rain / snow / sky colours), one update per frame
//   * SurfaceFx per-scene: pavement appearances (per surface kind), the pavement mask texture (built
//               once per layout), runway frames, and the light-reflection primitive.
// Weather source: window.__weatherState (sky & weather add-on) when present, else the weather
// add-on's current report (window.__weather.sys.wx: METAR / model). Debug: window.__airportWx.
import * as Cesium from "cesium";
import { workerGeometry, GuardedPrimitive } from "./mesh.js";
import { SURF } from "./surfaceState.js";
import { quality } from "../core/quality.js";

export { SURF, updateSurface } from "./surfaceState.js";

const { Cartesian3, Cartesian4, Matrix3 } = Cesium;

/** kill switch (no UI): localStorage "airportFx" = "0" builds airports with the plain appearances,
 *  no pavement mask / light streaks (A/B baseline, safety valve) */
export const FX_ON = (() => { try { return globalThis.localStorage?.getItem("airportFx") !== "0"; } catch { return true; } })();

/** surface kinds (pavement appearance variants; uniform u_kind) */
export const K = { rwy: 0, rwyShoulder: 1, rwyMark: 2, twy: 3, twyShoulder: 4, twyMark: 5, apron: 6, grass: 7, grassEdge: 8, lot: 9 };
// per kind: puddle tendency, edge bonus, snow-clearing (1 = ploughed), paint
const KIND = [
  { pud: 0.08, edge: 0.45, clear: 1.0 }, // runway: grooved + crowned, water stands near the edges
  { pud: 0.3, edge: 0.3, clear: 0.0 }, // runway shoulder
  { pud: 0.07, edge: 0.4, clear: 1.0, paint: 1 },
  { pud: 0.14, edge: 0.5, clear: 0.8 }, // taxiway: puddles along the edges
  { pud: 0.32, edge: 0.3, clear: 0.0 }, // taxiway shoulder
  { pud: 0.12, edge: 0.4, clear: 0.75, paint: 1 },
  { pud: 0.2, edge: 0.38, clear: 0.5 }, // apron: flat slabs, puddles in the low spots
  { pud: 0.0, edge: 0.0, clear: 0.0, soft: 1 }, // grass
  { pud: 0.0, edge: 0.0, clear: 0.0, soft: 1 },
  { pud: 0.22, edge: 0.3, clear: 0.3 }, // car park
];

// ------------------------------------------------------------------ GLSL
/** shared noise / puddle / ripple / sky code (pavement + light streaks + detail meshes) */
export const GLSL_COMMON = `
float ax_h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 ax_h22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float ax_vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(ax_h12(i), ax_h12(i + vec2(1.0, 0.0)), u.x), mix(ax_h12(i + vec2(0.0, 1.0)), ax_h12(i + vec2(1.0, 1.0)), u.x), u.y);
}
// low-frequency standing-water field (mean ~0.5); fw = metres per pixel (fine octave fades out)
float ax_pfield(vec2 p, float fw) {
  float n = ax_vn(p * 0.071) * 0.52 + ax_vn(p * 0.19 + 13.7) * 0.3;
  n += mix(0.09, ax_vn(p * 0.83 + 41.3) * 0.18, clamp(1.0 - fw / 1.5, 0.0, 1.0));
  return n;
}
// standing water coverage 0..1; cov = target coverage fraction (shrinks as the puddles dry)
float ax_puddle(vec2 p, float cov, float fw) {
  if (cov <= 0.002) return 0.0;
  float n = ax_pfield(p, fw);
  float thr = 0.77 - 0.62 * clamp(cov, 0.0, 0.45);
  return smoothstep(thr, thr + 0.018 + fw * 0.012, n);
}
// expanding rain rings in standing water -> surface slope (xy)
vec2 ax_ripples(vec2 p, float t) {
  vec2 g = vec2(0.0);
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    vec2 q = p * (2.3 + fk * 0.85) + fk * vec2(3.7, 9.1);
    vec2 id = floor(q);
    vec2 h = ax_h22(id + fk * 17.0);
    vec2 d = q - (id + 0.3 + 0.4 * h);
    float r = length(d);
    float ph = fract(t * (0.9 + 0.5 * h.x) + h.y);
    float x = (r - ph * 0.3) * 40.0;
    float env = (1.0 - ph) * (1.0 - ph) * exp(-x * x * 0.08);
    g += d / max(r, 1e-3) * sin(x) * env;
  }
  return g * 0.16;
}
// pavement mask lookup with an isotropic LOD from the finer screen derivative (long thin streaks /
// grazing views would otherwise pick a coarse, smeared mip)
vec4 ax_mask(sampler2D m, vec2 uv) {
  vec2 ts = vec2(textureSize(m, 0));
  float d = min(length(dFdx(uv) * ts), length(dFdy(uv) * ts));
  return textureLod(m, uv, log2(max(d, 1.0)));
}
// sky gradient seen in a reflection: z = sin(elevation) of the reflected ray
vec3 ax_sky(float z, vec3 zen, vec3 hor) {
  vec3 c = mix(hor, zen, pow(clamp(z, 0.0, 1.0), 0.55));
  // distant tree lines / buildings just above the horizon
  return c * (1.0 - 0.4 * (1.0 - smoothstep(0.0, 0.05, z)));
}
`;

const PAVE_UNIFORMS = `
uniform float u_wet;
uniform float u_puddle;
uniform float u_rain;
uniform float u_snow;
uniform float u_time;
uniform float u_kind;
uniform float u_pudBias;
uniform float u_edgeBias;
uniform float u_clear;
uniform float u_paint;
uniform float u_soft;
uniform vec3 u_skyZen;
uniform vec3 u_skyHor;
uniform vec3 u_sunCol;
uniform vec3 u_oHigh;
uniform vec3 u_oLow;
uniform mat3 u_toLocal;
uniform vec4 u_maskRect;
uniform sampler2D u_mask;
uniform vec4 u_rwA[6];
uniform vec4 u_rwB[6];
uniform float u_rwN;
uniform float u_detail;
`;

function paveVS(apron) {
  return `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
${apron ? "in vec2 st;" : "in vec4 color;"}
in float batchId;
uniform vec3 u_oHigh;
uniform vec3 u_oLow;
uniform mat3 u_toLocal;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_color;
out vec3 v_local;
out vec2 v_st;
void main() {
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_local = u_toLocal * ((position3DHigh - u_oHigh) + (position3DLow - u_oLow));
${apron ? "  v_st = st;\n  v_color = vec4(1.0);" : "  v_st = vec2(0.0);\n  v_color = color;"}
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;
}

function paveFS(apron) {
  return `
${PAVE_UNIFORMS}
${apron ? "uniform vec4 u_apronColor;" : ""}
in vec3 v_positionEC;
in vec3 v_normalEC;
in vec4 v_color;
in vec3 v_local;
in vec2 v_st;
${GLSL_COMMON}
${apron ? APRON_GLSL : ""}
// runway frame of a point: (along, lateral, length, half width); w = 0 when not on a runway
vec4 ax_runway(vec2 p) {
  for (int i = 0; i < 6; i++) {
    if (float(i) >= u_rwN) break;
    vec4 a = u_rwA[i], b = u_rwB[i];
    vec2 d = p - a.xy;
    float al = dot(d, a.zw), la = dot(d, vec2(-a.w, a.z));
    if (al > -70.0 && al < b.x + 70.0 && abs(la) < b.y + 10.0) return vec4(al, la, b.x, b.y);
  }
  return vec4(0.0);
}
void main() {
  vec3 toEyeEC = -v_positionEC;
  vec3 nEC = normalize(v_normalEC);
  vec4 col = czm_gammaCorrect(${apron ? "u_apronColor" : "v_color"});
  vec3 base = col.rgb;
  czm_materialInput mi;
  mi.normalEC = nEC;
  mi.positionToEyeEC = toEyeEC;
  czm_material m = czm_getDefaultMaterial(mi);
${apron ? "  base = ax_apron(base, v_st);\n  m.specular = 0.02;" : ""}
  m.alpha = col.a;
  vec3 eye = normalize(toEyeEC);
  if (u_wet + u_snow < 0.002) {
    m.diffuse = base;
    out_FragColor = czm_phong(eye, m, czm_lightDirectionEC);
    return;
  }
  vec2 p = v_local.xy;
  float dist = length(toEyeEC);
  float fw = max(length(fwidth(p)), 1e-3);
  vec4 mk = ax_mask(u_mask, (p - u_maskRect.xy) * u_maskRect.zw);
  float edge = 1.0 - smoothstep(0.55, 0.96, mk.b); // 1 at the pavement edge, 0 well inside
  vec4 rw = u_kind < 2.5 ? ax_runway(p) : vec4(0.0);
  // eye -> fragment in airport-local axes (z up)
  vec3 V = normalize(u_toLocal * (czm_inverseViewRotation * v_positionEC));
  // ---- snow: ploughed runways / taxiways, windrows on the edges, covered shoulders and grass
  float sn = 0.0;
  float track = 0.0;
  if (u_snow > 0.002) {
    float n1 = ax_vn(p * 0.21 + 7.1), n2 = ax_vn(p * 0.9 + 3.3);
    float nn = n1 * 0.65 + mix(0.17, n2 * 0.35, clamp(1.0 - fw / 2.0, 0.0, 1.0));
    if (u_soft > 0.5) {
      // grass: a full blanket, a few tufts through it while it is thin
      sn = smoothstep(0.08, 0.55, u_snow) * (0.82 + 0.18 * smoothstep(0.3, 0.6, nn + u_snow * 0.25));
    } else {
      // the uncleared share lies as an even layer; ragged windrows along the ploughed edges
      float layer = u_snow * (1.0 - u_clear) * (0.72 + 0.28 * nn);
      float rim;
      if (rw.w > 0.0) {
        float lat = abs(rw.y) / rw.w;
        rim = smoothstep(0.8, 0.95, lat + (nn - 0.5) * 0.12);
        float tk = abs(abs(rw.y) - 3.2) / 2.2;
        track = (1.0 - smoothstep(0.2, 1.0, tk)) * step(lat, 0.8);
      } else {
        rim = smoothstep(0.45, 0.9, edge + (nn - 0.5) * 0.3) * u_clear;
      }
      sn = max(layer, u_snow * rim);
    }
  }
  // ---- water: film + puddles (more along pavement edges); melt water on ploughed snow surfaces.
  // Drying is patchy: high spots and the trafficked middle of runways dry first, edges last.
  float dn = ax_vn(p * 0.045 + 1.7) * 0.55 + ax_vn(p * 0.23 + 9.2) * 0.3 + mix(0.075, ax_vn(p * 1.1) * 0.15, clamp(1.0 - fw / 2.0, 0.0, 1.0));
  float traffic = rw.w > 0.0 ? 1.0 - smoothstep(0.12, 0.5, abs(rw.y) / rw.w) : 0.0;
  float dryAt = clamp(dn * 0.8 + traffic * 0.25 - edge * 0.3, 0.0, 1.0) * 0.88;
  float wetLocal = smoothstep(dryAt, dryAt + 0.12, u_wet) * (0.55 + 0.45 * u_wet);
  float film = max(wetLocal, u_snow * u_clear * 0.65) * (1.0 - u_soft) * (1.0 - sn);
  float cov = u_puddle * (u_pudBias + u_edgeBias * edge * edge) * (1.0 - u_soft);
  if (rw.w > 0.0) cov *= 0.35 + 0.9 * smoothstep(0.45, 0.95, abs(rw.y) / rw.w);
  float pud = ax_puddle(p, cov, fw) * (1.0 - sn);
  film = max(film, track * u_snow * u_clear * 0.9);
  float darkK = u_paint > 0.5 ? 0.74 : 0.56;
  vec3 alb = base * mix(1.0, darkK, film) * mix(1.0, 0.88, pud);
  alb *= 1.0 - 0.3 * track * u_snow;
  if (u_soft > 0.5) alb *= 1.0 - 0.18 * u_wet; // wet grass: darker, no mirror
  // normal: flat water, rain rings in the puddles close up, a faint wind ripple on the film
  vec3 N = vec3(0.0, 0.0, 1.0);
  if (pud > 0.01 && u_rain > 0.01 && dist < 260.0 && u_detail > 0.5) {
    vec2 g = ax_ripples(p, u_time) * u_rain * (1.0 - smoothstep(90.0, 260.0, dist));
    N = normalize(vec3(-g, 1.0));
  }
  float cosV = clamp(-V.z, 0.0, 1.0);
  float F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);
  vec3 R = reflect(V, N);
  vec3 sky = ax_sky(R.z, u_skyZen, u_skyHor);
  // the thin film is rough: its reflection is a blurred, dimmer sky
  vec3 skyRough = mix(ax_sky(max(R.z, 0.0) * 0.5 + 0.12, u_skyZen, u_skyHor), (u_skyZen + u_skyHor) * 0.5, 0.35);
  float refl = F * (0.62 * film * (1.0 - pud) + pud);
  vec3 refCol = mix(skyRough, sky, pud);
  vec3 Ls = normalize(u_toLocal * (czm_inverseViewRotation * czm_sunDirectionEC));
  float sg = max(dot(R, Ls), 0.0);
  vec3 glint = u_sunCol * F * (pud * (pow(sg, 900.0) * 40.0 + pow(sg, 90.0) * 0.6) + film * (1.0 - pud) * pow(sg, 24.0) * 0.35);
  // snow: bright, matte (sparkle close up)
  vec3 snowCol = vec3(0.9, 0.93, 0.97);
  alb = mix(alb, snowCol, sn);
  m.diffuse = alb;
  m.specular = mix(m.specular, 0.0, sn);
  vec3 lit = czm_phong(eye, m, czm_lightDirectionEC).rgb;
  float wetMask = 1.0 - sn;
  vec3 c = mix(lit, refCol, refl * wetMask) + glint * wetMask;
  if (sn > 0.01 && dist < 120.0) c += snowCol * sn * step(0.985, ax_h12(floor(p * 9.0))) * 0.25 * (1.0 - dist / 120.0) * (1.0 - u_soft * 0.5);
  out_FragColor = vec4(c, m.alpha);
}`;
}

// concrete slab joints (metre texture coordinates aligned with the apron)
const APRON_GLSL = `
float apj_lines(float x, float p, float w) {
  float aa = max(fwidth(x), 1e-4);
  float d = abs(fract(x / p + 0.5) - 0.5) * p;
  float l = 1.0 - smoothstep(0.5 * w - 0.5 * aa, 0.5 * w + 0.5 * aa, d);
  return mix(l, w / p, clamp(aa * 1.5 / p, 0.0, 1.0));
}
vec3 ax_apron(vec3 color, vec2 p) {
  const float slab = 6.0, joint = 0.24;
  float aa = max(fwidth(p.x), fwidth(p.y));
  vec2 cell = floor(p / slab);
  float n = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
  float n2 = fract(sin(dot(floor(p / (slab * 5.0)), vec2(39.3468, 11.135))) * 24634.6345);
  float fade = clamp(1.0 - aa / (slab * 0.35), 0.0, 1.0);
  vec3 c = color * (1.0 + ((n - 0.5) * 0.055 * fade) + (n2 - 0.5) * 0.035);
  float j = max(apj_lines(p.x, slab, 0.13), apj_lines(p.y, slab, 0.13));
  float edge = max(apj_lines(p.x, slab, 0.42), apj_lines(p.y, slab, 0.42));
  c += color * 0.045 * max(0.0, edge - j) * fade;
  vec2 grainCell = floor(p * 6.0);
  float grain = fract(sin(dot(grainCell, vec2(27.169, 91.137))) * 15731.743);
  c *= 1.0 + (grain - 0.5) * 0.018 * clamp(1.0 - aa * 8.0, 0.0, 1.0);
  c *= 1.0 - joint * j;
  return c;
}`;

// ------------------------------------------------------------------ light streak (reflection) shaders
const REFL_VS = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec4 refl;
in float batchId;
uniform vec3 u_oHigh;
uniform vec3 u_oLow;
uniform mat3 u_toLocal;
uniform sampler2D u_lightTex;
uniform float u_sigMax;
out vec3 v_rte;
out vec3 v_local;
out float v_side;
out float v_along;
flat out vec3 v_L;
flat out vec3 v_n;
flat out vec3 v_s;
flat out vec4 v_col;
const float PI = 3.14159265;
// in-plane tilt of the half vector at x (metres from the light's foot toward the camera)
float tiltAt(float x, float D, float Hc, float h) { return 0.5 * (atan(Hc, D - x) + atan(h, -x) - PI); }
void main() {
  float id = floor(refl.w);
  float size = fract(refl.w) * 2.0;
  int idx = int(id + 0.5);
  v_col = texelFetch(u_lightTex, ivec2(idx % 256, idx / 256), 0);
  v_rte = vec3(0.0); v_local = vec3(0.0); v_L = vec3(0.0); v_n = vec3(0.0, 0.0, 1.0); v_s = vec3(1.0, 0.0, 0.0); v_side = 0.0; v_along = 0.0;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  if (v_col.a < 0.01) return;
  vec3 B = czm_computePosition().xyz; // light foot on the reflecting plane, relative to the eye
  // behind the camera: its streak runs toward the camera, so it is behind it too
  if (dot(B, czm_inverseViewRotation * vec3(0.0, 0.0, -1.0)) < -30.0) return;
  vec3 w = position3DHigh + position3DLow;
  vec3 n = normalize(w * vec3(2.4581e-14, 2.4581e-14, 2.4747e-14));
  vec3 toCam = -B;
  float Hc = dot(toCam, n);
  vec3 hor = toCam - Hc * n;
  float D = length(hor);
  if (Hc < 0.4 || D < 4.0 || D > 14000.0) return;
  vec3 f = hor / D, s = cross(n, f);
  float h = refl.z;
  if (h > 5.0) v_col.rgb *= 0.6; // mast floods: a broad, softer sheen
  float T = 2.4 * u_sigMax;
  // lobe ends: where the half-vector tilt reaches -T (far) / +T (near the camera), by bisection
  float hi = 0.9 * D;
  float a = -max(15.0, 3.0 * h), b = hi;
  for (int i = 0; i < 11; i++) { float m = 0.5 * (a + b); if (tiltAt(m, D, Hc, h) > -T) b = m; else a = m; }
  float xf = b;
  a = xf; b = hi;
  if (tiltAt(hi, D, Hc, h) < T) a = hi;
  else for (int i = 0; i < 12; i++) { float m = 0.5 * (a + b); if (tiltAt(m, D, Hc, h) < T) a = m; else b = m; }
  float xn = max(a, xf + 0.5);
  float x = refl.y < 0.25 ? xf : refl.y > 0.75 ? xn : mix(xf, xn, 0.3);
  // across: about the size of the light's glow (constant angular width), floods spread wider
  float pc = sqrt((D - x) * (D - x) + Hc * Hc);
  float hw = (0.22 + 0.0038 * pc) * clamp(size / 0.3, 0.6, 1.6) * (h > 5.0 ? 1.7 : 1.0);
  vec3 off = f * x + s * (refl.x * hw);
  vec3 P = B + off;
  v_rte = P;
  v_L = B + n * h;
  v_n = n;
  v_s = s;
  v_side = refl.x;
  v_along = (x - xf) / max(xn - xf, 1.0);
  v_local = u_toLocal * ((position3DHigh - u_oHigh) + (position3DLow - u_oLow) + off);
  gl_Position = czm_modelViewProjectionRelativeToEye * vec4(P, 1.0);
}`;

const REFL_FS = `
uniform float u_wet;
uniform float u_puddle;
uniform float u_rain;
uniform float u_snow;
uniform float u_gain;
uniform vec4 u_maskRect;
uniform sampler2D u_mask;
in vec3 v_rte;
in vec3 v_local;
in float v_side;
in float v_along;
flat in vec3 v_L;
flat in vec3 v_n;
flat in vec3 v_s;
flat in vec4 v_col;
${GLSL_COMMON}
void main() {
  vec3 P = v_rte;
  vec3 v = normalize(-P), l = normalize(v_L - P);
  // in-plane half vector (the streak's width is the glow's, not the lobe's)
  vec3 hv = v + l;
  hv = normalize(hv - dot(hv, v_s) * v_s);
  float ch = dot(hv, v_n);
  if (ch < 0.5) discard;
  vec2 p = v_local.xy;
  vec4 mk = ax_mask(u_mask, (p - u_maskRect.xy) * u_maskRect.zw);
  float pave = smoothstep(0.35, 0.65, mk.r);
  if (pave < 0.01) discard;
  float fw = max(length(fwidth(p)), 1e-3);
  float edge = 1.0 - smoothstep(0.55, 0.96, mk.b);
  float pud = ax_puddle(p, u_puddle * (0.14 + 0.4 * edge * edge) * mix(0.5, 1.0, 1.0 - mk.g), fw);
  float sig = mix(0.034, 0.013, pud) + 0.012 * u_rain * pud;
  float t2 = (1.0 - ch * ch) / (ch * ch);
  float Dm = exp(-t2 / (sig * sig));
  float lat = exp(-4.0 * v_side * v_side);
  float F = 0.02 + 0.98 * pow(1.0 - clamp(dot(v, hv), 0.0, 1.0), 5.0);
  float amt = max(u_wet * 0.45, pud * 1.2) * (1.0 - smoothstep(0.2, 0.7, u_snow) * 0.7);
  // brightest under the light, fading toward the viewer
  float I = Dm * lat * F * amt * pave * u_gain * (1.0 - 0.65 * v_along * v_along) / (1.0 + dot(v_L, v_L) / 9.0e6);
  if (I < 0.003) discard;
  // soft knee: a bright streak saturates gracefully instead of clipping into a flat white bar
  out_FragColor = vec4(v_col.rgb * v_col.a * (1.0 - exp(-1.5 * I)), 1.0);
}`;

// ------------------------------------------------------------------ per-scene surface FX
export class SurfaceFx {
  constructor(scene) {
    this.scene = scene; // AirportScene
    this.viewer = scene.viewer;
    // the effects need WebGL2 (texelFetch / textureLod / flat varyings); the kill switch turns them off
    this.on = FX_ON && !!scene.viewer?.scene?.context?.webgl2;
    // airport-local frame: ECEF origin (split high/low like Cesium's RTE encoding) and the inverse
    // Jacobian of the scene's own cart() (so shader coordinates match the layout exactly)
    const O = scene.cart(0, 0, 0);
    // same split as Cesium's EncodedCartesian3 (high = multiple of 65536 m, exact in float32)
    const hi = v => (v >= 0 ? Math.floor(v / 65536) * 65536 : -Math.floor(-v / 65536) * 65536);
    this.oHigh = new Cartesian3(hi(O.x), hi(O.y), hi(O.z));
    this.oLow = new Cartesian3(O.x - this.oHigh.x, O.y - this.oHigh.y, O.z - this.oHigh.z);
    const d = 500;
    const jx = Cartesian3.subtract(scene.cart(d, 0, 0), scene.cart(-d, 0, 0), new Cartesian3());
    const jy = Cartesian3.subtract(scene.cart(0, d, 0), scene.cart(0, -d, 0), new Cartesian3());
    const jz = Cartesian3.subtract(scene.cart(0, 0, d), scene.cart(0, 0, -d), new Cartesian3());
    const J = new Matrix3(jx.x / (2 * d), jy.x / (2 * d), jz.x / (2 * d), jx.y / (2 * d), jy.y / (2 * d), jz.y / (2 * d), jx.z / (2 * d), jy.z / (2 * d), jz.z / (2 * d));
    this.toLocal = Matrix3.inverse(J, new Matrix3());
    this.upW = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(O, new Cartesian3());
    this.maskRect = new Cartesian4(0, 0, 0, 0);
    this.maskTex = null;
    this.maskLayout = null;
    this.oldMasks = [];
    // runway frames for the runway shader: a = (ax, ay, ux, uy), b = (length, half width)
    this.rwA = []; this.rwB = [];
    for (const rw of scene.ap.runways.slice(0, 6)) {
      this.rwA.push(new Cartesian4(rw.a[0], rw.a[1], rw.u[0], rw.u[1]));
      this.rwB.push(new Cartesian4(rw.lenLocal, rw.widthM / 2, 0, 0));
    }
    while (this.rwA.length < 6) { this.rwA.push(new Cartesian4()); this.rwB.push(new Cartesian4()); }
    this.rwN = Math.min(6, scene.ap.runways.length);
    this.apps = new Map();
    // light reflections
    this.refl = null; // { prim, n }
    this.lightData = null;
    this.lightTex = null;
    this.lightDirty = false;
    this.lightN = 0;
  }

  get context() { return this.viewer.scene.context; }
  defaultTex() { return this.context.defaultTexture; }

  /** shared uniform getters (values are read by Cesium at draw time) */
  defineCommon(u) {
    const def = (k, get) => Object.defineProperty(u, k, { get, enumerable: true });
    def("u_wet", () => SURF.wet);
    def("u_puddle", () => SURF.puddle);
    def("u_rain", () => SURF.rain);
    def("u_snow", () => SURF.snow);
    def("u_time", () => SURF.time % 3600);
    def("u_skyZen", () => SURF.skyZen);
    def("u_skyHor", () => SURF.skyHor);
    def("u_sunCol", () => SURF.sunCol);
    def("u_oHigh", () => this.oHigh);
    def("u_oLow", () => this.oLow);
    def("u_toLocal", () => this.toLocal);
    def("u_maskRect", () => this.maskRect);
    def("u_mask", () => this.maskTex || this.defaultTex());
    def("u_detail", () => (quality.tier >= 2 ? 1 : 0));
    return u;
  }

  /** pavement appearance for one surface kind (per-instance colour, or the apron colour + slab joints) */
  appearance(kind, opts = {}) {
    const key = `${kind}:${opts.apron ? "a" : ""}`;
    let app = this.apps.get(key);
    if (app && !opts.color) return app;
    const k = KIND[kind] || KIND[0];
    const apron = !!opts.apron;
    app = new Cesium.Appearance({
      vertexShaderSource: paveVS(apron), fragmentShaderSource: paveFS(apron),
      translucent: false, closed: false,
      renderState: Cesium.Appearance.getDefaultRenderState(false, false),
    });
    // (read by the shader pre-warm helper: same vertex layout as the real pavement geometry)
    app.vertexFormat = apron ? Cesium.VertexFormat.POSITION_NORMAL_AND_ST : Cesium.VertexFormat.POSITION_AND_NORMAL;
    const u = this.defineCommon({});
    u.u_kind = kind; u.u_pudBias = k.pud; u.u_edgeBias = k.edge; u.u_clear = k.clear; u.u_paint = k.paint ? 1 : 0; u.u_soft = k.soft ? 1 : 0;
    Object.defineProperty(u, "u_rwA", { get: () => this.rwA, enumerable: true });
    Object.defineProperty(u, "u_rwB", { get: () => this.rwB, enumerable: true });
    Object.defineProperty(u, "u_rwN", { get: () => (kind <= K.rwyMark ? this.rwN : 0), enumerable: true });
    if (apron) u.u_apronColor = opts.color ? opts.color.clone() : new Cesium.Color(0.86, 0.77, 0.65, 1);
    app.uniforms = u;
    if (!opts.color) this.apps.set(key, app);
    return app;
  }

  // ---------------------------------------------------------------- pavement mask
  /** job: rasterise the layout's pavement into the mask texture. R = paved (incl. shoulders),
   *  G = runway proper, B = blurred paved (edge distance). Skipped when the layout is unchanged. */
  *maskJob(layout, over) {
    if (this.maskLayout === layout && this.maskTex) return;
    const sc = this.scene, ap = sc.ap;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const grow = (x, y) => { if (Number.isFinite(x) && Number.isFinite(y)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } };
    for (const rw of ap.runways) for (const [X, Y] of [[-80, -rw.widthM], [rw.lenLocal + 80, rw.widthM]]) {
      grow(rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y);
      grow(rw.a[0] + rw.u[0] * X - rw.v[0] * Y, rw.a[1] + rw.u[1] * X - rw.v[1] * Y);
    }
    for (const t of layout.taxiways) for (const p of t.pts) grow(p[0], p[1]);
    for (const a of layout.aprons) for (const p of a) grow(p[0], p[1]);
    for (const l of layout.parking || []) for (const p of l.pts || []) grow(p[0], p[1]);
    if (!(x1 > x0 && y1 > y0)) return;
    x0 -= 120; y0 -= 120; x1 += 120; y1 += 120;
    const W = x1 - x0, Hh = y1 - y0;
    // ~2.5-3 m per pixel at the big hubs (edge distance has to resolve 23 m taxiways)
    const S = Math.min(ap.size === 3 && quality.tier >= 2 ? 2048 : 1024, Math.max(256, 2 ** Math.ceil(Math.log2(Math.max(W, Hh) / 2.6))));
    const k = S / Math.max(W, Hh);
    const cw = Math.max(16, Math.ceil(W * k)), ch = Math.max(16, Math.ceil(Hh * k));
    const cv = document.createElement("canvas");
    cv.width = cw; cv.height = ch;
    const g = cv.getContext("2d");
    const X = x => (x - x0) * k, Y = y => (y1 - y) * k;
    const poly = (pts, ctx2 = g) => { ctx2.beginPath(); pts.forEach((p, i) => (i ? ctx2.lineTo(X(p[0]), Y(p[1])) : ctx2.moveTo(X(p[0]), Y(p[1])))); ctx2.closePath(); ctx2.fill(); };
    const rwRect = (rw, ext, half) => {
      const R = (a, b) => [rw.a[0] + rw.u[0] * a + rw.v[0] * b, rw.a[1] + rw.u[1] * a + rw.v[1] * b];
      return [R(-ext, -half), R(rw.lenLocal + ext, -half), R(rw.lenLocal + ext, half), R(-ext, half)];
    };
    // paved layer (white) on a small canvas first, then composed into the channels
    const paved = document.createElement("canvas");
    paved.width = cw; paved.height = ch;
    const pg = paved.getContext("2d");
    // opaque black ground: the channel tints below multiply, and a transparent pixel would tint to full
    pg.fillStyle = "#000"; pg.fillRect(0, 0, cw, ch);
    pg.fillStyle = "#fff"; pg.strokeStyle = "#fff"; pg.lineJoin = "round"; pg.lineCap = "round";
    let n = 0;
    for (const a of layout.aprons) { if (a.length >= 3) poly(a, pg); if ((++n & 31) === 0 && over()) yield; }
    for (const t of layout.taxiways) {
      if (t.pts.length < 2) continue;
      pg.lineWidth = Math.max(1, (t.w + (t.lane ? 0 : 7)) * k);
      pg.beginPath();
      t.pts.forEach((p, i) => (i ? pg.lineTo(X(p[0]), Y(p[1])) : pg.moveTo(X(p[0]), Y(p[1]))));
      pg.stroke();
      if ((++n & 63) === 0 && over()) yield;
    }
    for (const rw of ap.runways) if (rw.paved) poly(rwRect(rw, 60, rw.widthM / 2 + (rw.widthM >= 40 ? 7.5 : 1)), pg);
    if (over()) yield;
    // R: paved, B: blurred paved; G: runway proper
    g.fillStyle = "#000"; g.fillRect(0, 0, cw, ch);
    g.globalCompositeOperation = "lighter";
    const tint = (src, color, blurPx) => {
      const t = document.createElement("canvas");
      t.width = cw; t.height = ch;
      const tg = t.getContext("2d");
      tg.fillStyle = "#000"; tg.fillRect(0, 0, cw, ch);
      if (blurPx) tg.filter = `blur(${blurPx}px)`;
      tg.drawImage(src, 0, 0);
      tg.filter = "none";
      tg.globalCompositeOperation = "multiply";
      tg.fillStyle = color; tg.fillRect(0, 0, cw, ch);
      return t;
    };
    g.drawImage(tint(paved, "#f00", 0), 0, 0);
    if (over()) yield;
    g.drawImage(tint(paved, "#00f", Math.max(1, 4.5 * k)), 0, 0);
    if (over()) yield;
    g.fillStyle = "#0f0";
    for (const rw of ap.runways) if (rw.paved) poly(rwRect(rw, 0, rw.widthM / 2));
    g.globalCompositeOperation = "source-over";
    if (over()) yield;
    const tex = new Cesium.Texture({
      context: this.context, source: cv, flipY: true,
      sampler: new Cesium.Sampler({
        wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE, wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
        minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR, magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
      }),
    });
    tex.generateMipmap();
    if (this.maskTex) this.oldMasks.push(this.maskTex);
    this.maskTex = tex;
    this.maskLayout = layout;
    this.maskRect.x = x0; this.maskRect.y = y0; this.maskRect.z = 1 / (cw / k); this.maskRect.w = 1 / (ch / k);
    this.maskInfo = { w: cw, h: ch, mPerPx: +(1 / k).toFixed(2) };
    if (globalThis.__airportWx?.keepMask) this.maskCanvas = cv; // debug: inspect the rasterised mask
  }

  // ---------------------------------------------------------------- light reflections
  /** job: one primitive with a camera-facing ground streak (6 vertices) per light; colours come
   *  from a small data texture kept in sync with the light billboards (setLight / flush) */
  *reflJob(lights, parent, addPrim, over) {
    const list = [];
    for (const l of lights) {
      l.rIdx = undefined;
      if (!l.bb || l.bb.position === undefined || !Number.isFinite(l.h)) continue;
      if (l.h > 3 && !l.flood) continue; // tower beacons / obstruction lights: no
      list.push(l);
    }
    const n = Math.min(list.length, 256 * 256);
    if (!n) return;
    const rows = Math.ceil(n / 256);
    const data = new Uint8Array(256 * rows * 4);
    const V = n * 6, pos = new Float64Array(V * 3), refl = new Float32Array(V * 4);
    const idx = V > 65535 ? new Uint32Array(n * 12) : new Uint16Array(n * 12);
    const sc = this.scene;
    const P = new Cartesian3();
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const l = list[i];
      // reflecting plane: just above the runway markings for runway lights, the taxiway marks otherwise
      const plane = l.rw ? 1.3 : 0.82;
      const c = sc.cart(l.x, l.y, plane);
      Cartesian3.clone(c, P);
      const hl = Math.max(0.15, l.h - plane);
      for (let k = 0; k < 6; k++) {
        const v = i * 6 + k;
        pos[v * 3] = P.x; pos[v * 3 + 1] = P.y; pos[v * 3 + 2] = P.z;
        refl[v * 4] = k % 2 ? 1 : -1;
        refl[v * 4 + 1] = k < 2 ? 0 : k < 4 ? 0.5 : 1;
        refl[v * 4 + 2] = hl;
        refl[v * 4 + 3] = i + Math.min(0.49, (l.size || 0.3) / 2);
      }
      const b = i * 6, o = i * 12;
      idx[o] = b; idx[o + 1] = b + 1; idx[o + 2] = b + 2; idx[o + 3] = b + 1; idx[o + 4] = b + 3; idx[o + 5] = b + 2;
      idx[o + 6] = b + 2; idx[o + 7] = b + 3; idx[o + 8] = b + 4; idx[o + 9] = b + 3; idx[o + 10] = b + 5; idx[o + 11] = b + 4;
      x0 = Math.min(x0, P.x); y0 = Math.min(y0, P.y); z0 = Math.min(z0, P.z); x1 = Math.max(x1, P.x); y1 = Math.max(y1, P.y); z1 = Math.max(z1, P.z);
      l.rIdx = i;
      if ((i & 1023) === 1023 && over()) yield;
    }
    this.lightData = data;
    this.lightN = n;
    this.lightRows = rows;
    // current colours of the lights
    for (const l of list.slice(0, n)) this.syncLight(l);
    if (!this.lightTex || this.lightTex.height !== rows) {
      this.lightTex?.destroy();
      this.lightTex = new Cesium.Texture({
        context: this.context, width: 256, height: rows, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
        source: { width: 256, height: rows, arrayBufferView: data }, flipY: false,
        sampler: Cesium.Sampler.NEAREST,
      });
    }
    this.lightDirty = true;
    const attributes = new Cesium.GeometryAttributes();
    attributes.position = new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: pos });
    attributes.refl = new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 4, values: refl });
    const c = new Cartesian3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    const r = Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 2500; // streaks reach toward the camera
    const geometry = workerGeometry(new Cesium.Geometry({ attributes, indices: idx, primitiveType: Cesium.PrimitiveType.TRIANGLES, boundingSphere: new Cesium.BoundingSphere(c, r) }));
    const app = new Cesium.Appearance({ vertexShaderSource: REFL_VS, fragmentShaderSource: REFL_FS, translucent: false, closed: false });
    // "lighten" (MAX) blend, depth-tested, no depth write, drawn in the opaque pass after the
    // pavement: a streak brightens the wet surface, overlapping streaks never sum to white
    const MAXB = Cesium.BlendEquation.MAX, ONE = Cesium.BlendFunction.ONE;
    app.getRenderState = () => ({ depthTest: { enabled: true }, depthMask: false, blending: { enabled: true, equationRgb: MAXB, equationAlpha: MAXB, functionSourceRgb: ONE, functionSourceAlpha: ONE, functionDestinationRgb: ONE, functionDestinationAlpha: ONE } });
    const u = this.defineCommon({});
    Object.defineProperty(u, "u_lightTex", { get: () => this.lightTex || this.defaultTex(), enumerable: true });
    u.u_sigMax = 0.046;
    u.u_gain = 0.8;
    app.uniforms = u;
    const prim = yield* addPrim(parent, () => new GuardedPrimitive({
      geometryInstances: [new Cesium.GeometryInstance({ geometry })], appearance: app, allowPicking: false, compressVertices: false,
      vertexCacheOptimize: false, interleave: false, shadows: Cesium.ShadowMode.DISABLED, cull: true,
    }));
    if (prim) prim.show = false;
    this.refl = { prim, n };
  }

  /** mirror a light's current billboard colour (rgb 0..1, a = alpha) into the data texture */
  setLight(l, r, g, b, a) {
    const i = l.rIdx;
    if (i === undefined || !this.lightData) return;
    const o = i * 4, d = this.lightData;
    const R = (r * 255 + 0.5) | 0, G = (g * 255 + 0.5) | 0, B = (b * 255 + 0.5) | 0, A = (a * 255 + 0.5) | 0;
    if (d[o] === R && d[o + 1] === G && d[o + 2] === B && d[o + 3] === A) return;
    d[o] = R; d[o + 1] = G; d[o + 2] = B; d[o + 3] = A;
    this.lightDirty = true;
  }
  syncLight(l) {
    const bb = l.bb;
    if (!bb || bb.show === false || !bb.color) { this.setLight(l, 0, 0, 0, 0); return; }
    const c = bb.color;
    this.setLight(l, c.red, c.green, c.blue, c.alpha);
  }

  /** per frame: streak visibility, data texture upload */
  update(camDist) {
    const r = this.refl;
    if (r?.prim) {
      // (a palette rebuild keeps its new primitives hidden until the swap: so does this one)
      const on = SURF.wet > 0.015 && SURF.night > 0.08 && camDist < 16000 && quality.tier >= 1 && !this.scene.hidden?.includes(r.prim);
      r.prim.show = on;
      if (on && this.lightDirty && this.lightTex && this.lightData) {
        this.lightTex.copyFrom({ source: { width: 256, height: this.lightRows, arrayBufferView: this.lightData } });
        this.lightDirty = false;
      }
    }
  }

  /** after a rebuild swapped in: masks of the previous build are no longer drawn */
  releaseOld() {
    for (const t of this.oldMasks) t.destroy();
    this.oldMasks = [];
  }

  destroy() {
    this.releaseOld();
    this.maskTex?.destroy(); this.maskTex = null;
    this.lightTex?.destroy(); this.lightTex = null;
    this.refl = null;
  }
}

/** extra uniforms for the building detail material (glass reflections, snow on roofs) */
export function detailUniforms(fx) {
  const u = {};
  const def = (k, get) => Object.defineProperty(u, k, { get, enumerable: true });
  def("u_skyZen", () => SURF.skyZen);
  def("u_skyHor", () => SURF.skyHor);
  def("u_sunCol", () => SURF.sunCol);
  def("u_snow", () => SURF.snow);
  def("u_wet", () => SURF.wet);
  def("u_upW", () => fx.upW);
  return u;
}

// ------------------------------------------------------------------ shader pre-warm
// compile the pavement programs (per-instance colour + apron variants, shadow-receiving) before
// the first airport needs them (core/prewarm.js: hidden 1 cm primitives, async linking)
if (typeof window !== "undefined") {
  const task = ["airport-pavement", async h => {
    const fake = { viewer: h.viewer, ap: { runways: [] }, cart: (x, y, z) => Cesium.Cartesian3.fromDegrees(x * 1e-5, y * 1e-5, z) };
    const fx = new SurfaceFx(fake);
    if (!fx.on) return;
    const color = { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.WHITE) };
    await h.primitive({ appearance: fx.appearance(K.rwy), attributes: color, shadows: Cesium.ShadowMode.RECEIVE_ONLY });
    await h.primitive({ appearance: fx.appearance(K.apron, { apron: true, color: Cesium.Color.WHITE }), shadows: Cesium.ShadowMode.RECEIVE_ONLY });
  }, { when: "low" }];
  try {
    if (window.__prewarm?.register) window.__prewarm.register(...task);
    else (window.__prewarmQueue ||= []).push(task);
  } catch { /* pre-warm is optional */ }
}
