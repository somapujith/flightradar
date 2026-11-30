// Miniature weather for the diorama ("Tiny <ICAO>"): soft cotton-wool clouds floating over the table
// with their soft shadows drifting across it, rain / snow shafts falling from them, low mist and fog
// wisps lying on the table and thunderstorms flashing inside the clouds - all driven by
// window.__weatherState (and the weather add-on's lightning strokes, so thunder audio stays in sync).
//
// The real-scale weather (volumetric clouds, billboard puffs, rain particles) is switched off while
// the diorama is on (diorama.js weatherClouds): at tabletop scale it would bury the model. This module
// draws a miniature version instead, inside the diorama's own post stages (post.js):
//   * half-res cloud pass: raymarches the cotton clusters (soft SDF metaballs - exponential smooth
//     union with a flat-ish base - plus a cotton noise edge), the precipitation shafts and the
//     lightning bolt; composited with the cloud ring by depth
//   * full-res main pass: cloud shadows on the table (and the aircraft), mist / fog wisps, wet /
//     snowy / gloomy table, lightning glow on the ground
// Per-cluster data travels in one small float texture (TEXW x 16 texels), so the uniform count stays
// far below WebGL2's guaranteed 224 vectors.
//
// Miniature scale: clouds hang ~0.4 x the table radius above it (low ceilings mostly show as greyer
// light), so rain shafts and bolts below them stay visible from the ~57 deg tabletop camera; cloud
// shadows use a high "studio light" that keeps the sun's azimuth (see wx_ground). Clouds drift with
// the wind as a time-lapse (a few minutes across the table), fading in upwind / out downwind.
//
// Readability: clusters prefer to spawn away from the airfield, and every pixel whose line of sight
// ends on the runways / the airfield core (or passes near the focused aircraft) only lets a ghost of
// the weather through (clouds, shafts and mist alike); clouds close to the camera fade out too.
// Cost (see TIERS): the march runs at half resolution, only inside the clusters' bounding spheres
// (empty space is sphere-traced), and nothing is marched on a clear day.
//
// Safety: post.js only swaps these shaders in after they compiled off the render path, and every
// stage update / draw is guarded; any failure drops back to the plain diorama look.
// Debug: __diorama.post.wx.info(), .debug = 1 (shadow) / 2 (light dir) / 3 (precip alpha),
// .holdFlash, .stroke(R, groundH, true); __diorama.post.info(), .measure (GPU timer).
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";
import { clamp, lerp, smoothstep, mulberry32, toLocal, KT, D2R } from "../core/geo.js";
import { CameraController } from "../core/camera.js";

export const WX_MAXC = 16;
const PER = 6; // puffs (spheres) per cluster
const TEXW = PER + 3; // texels per cluster row: puffs, bound, D, E
// per quality tier: clusters, march steps, cotton noise octaves, self shadowing, per-puff ground
// shadows, cumulonimbus towers in a thunderstorm
const TIERS = [
  { maxC: 6, steps: 18, oct: 1, self: 0, sph: 0, cb: 1 },
  { maxC: 9, steps: 24, oct: 1, self: 0, sph: 0, cb: 2 },
  { maxC: 12, steps: 32, oct: 2, self: 1, sph: 1, cb: 2 },
  { maxC: 16, steps: 40, oct: 2, self: 1, sph: 1, cb: 2 },
];
const CU = 0, SC = 1, CB = 2;
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);
const C4 = () => new Cesium.Cartesian4();

// ------------------------------------------------------------------------------------------ GLSL
/** uniforms + helpers shared by both passes (needs HEAD from post.js: dirLocal, dio_noise ...) */
export const WX_COMMON = `
uniform highp sampler2D u_wxTex;
uniform vec4 u_wxN;    // x clusters, y table ground height (local z), z time (s), w table radius
uniform vec4 u_wxQ;    // x march steps, y cotton noise octaves, z self shadow, w per-puff ground shadows
uniform vec4 u_wxW;    // x rain, y snow, z table-wide precipitation veil, w gloom
uniform vec4 u_wxP;    // xy rain lean (m per m of fall), z veil top (local z), w precipitation keep floor
uniform vec4 u_wxM;    // x mist 0..1, y mist depth (m), zw mist drift (m)
uniform vec4 u_wxK;    // xy airfield centre (local), z airfield radius, w keep-clear strength
uniform vec4 u_wxK2;   // x runways, y runway keep margin (m), z ghost level over the runways, w -
uniform vec4 u_wxRw[4];// runway centre lines a.xy, b.xy (local)
uniform vec4 u_wxA;    // focused aircraft: local xyz, keep radius (0 = none)
uniform vec4 u_wxF;    // lightning flash: local xyz, intensity
uniform vec4 u_wxB[8]; // lightning bolt polyline (local xyz); [0].w brightness
uniform vec4 u_wxL;    // x light (0 sun, 1 moon, 2 sky), y ground shadow strength, z snow cover, w wetness
uniform vec4 u_wxCs;   // direct light on the clouds (rgb), w night
uniform vec4 u_wxCa;   // sky ambient (rgb), w dusk
uniform vec4 u_wxCg;   // light from below: ground bounce by day, city glow at night (rgb), w strength
#define WX_MAXC ${WX_MAXC}
#define WX_PER ${PER}
vec4 wxS(int i, int j) { return texelFetch(u_wxTex, ivec2(j, i), 0); }
vec4 wxC(int i) { return texelFetch(u_wxTex, ivec2(${PER}, i), 0); }
vec4 wxD(int i) { return texelFetch(u_wxTex, ivec2(${PER + 1}, i), 0); }   // alpha, rain, base z, size
vec4 wxE(int i) { return texelFetch(u_wxTex, ivec2(${PER + 2}, i), 0); }   // dark, glow, seed, height
float wx_h3(vec3 p) { p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419)); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float wx_n3(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(wx_h3(i), wx_h3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(wx_h3(i + vec3(0.0, 1.0, 0.0)), wx_h3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(wx_h3(i + vec3(0.0, 0.0, 1.0)), wx_h3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(wx_h3(i + vec3(0.0, 1.0, 1.0)), wx_h3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
vec3 wx_light() {
  vec3 L = u_wxL.x < 0.5 ? dirLocal(czm_sunDirectionEC) : u_wxL.x < 1.5 ? dirLocal(czm_moonDirectionEC) : vec3(0.0, 0.0, 1.0);
  L = normalize(L);
  return normalize(vec3(L.xy, max(L.z, 0.06)));
}
// 0..1: how much weather may stand over this point of the table (ghost level over the runways,
// partly cleared over the airfield core)
float wx_keepGround(vec2 g) {
  if (u_wxK.w <= 0.0) return 1.0;
  float kc = smoothstep(u_wxK.z * 0.45, u_wxK.z, length(g - u_wxK.xy));
  float dr = 1e9;
  int nr = int(u_wxK2.x + 0.5);
  for (int i = 0; i < 4; i++) {
    if (i >= nr) break;
    vec4 r = u_wxRw[i];
    vec2 pa = g - r.xy, ba = r.zw - r.xy;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1.0), 0.0, 1.0);
    dr = min(dr, length(pa - ba * h));
  }
  float kr = smoothstep(u_wxK2.y * 0.35, u_wxK2.y * 1.5, dr);
  float k = min(mix(0.5, 1.0, kc), mix(u_wxK2.z, 1.0, kr));
  return mix(1.0, k, u_wxK.w);
}
`;

/** half-res cloud pass: cotton clusters, precipitation shafts, bolt */
export const WX_CLOUD = `
// pixel-level keep-clear: the line of sight ends on the airfield / passes the focused aircraft
float wx_keep(vec3 ro, vec3 rd) {
  float k = 1.0;
  if (rd.z < -1e-3) {
    float tg = (u_wxN.y - ro.z) / rd.z;
    k = wx_keepGround(ro.xy + rd.xy * tg);
  }
  if (u_wxA.w > 0.0) {
    vec3 oa = u_wxA.xyz - ro;
    float ta = dot(oa, rd);
    float da = length(oa - rd * ta);
    k = min(k, mix(0.08, 1.0, smoothstep(u_wxA.w * 0.5, u_wxA.w * 1.7, da)));
  }
  return k;
}
// distance (m, conservative) to the puff union of cluster i; n: blended outward normal
float wx_sdf(int i, vec3 p, vec4 D, out vec3 n) {
  float k = D.w * 0.16;   // small blend: distinct lobes with soft creases between them
  float sum = 0.0;
  vec3 g = vec3(0.0);
  for (int j = 0; j < WX_PER; j++) {
    vec4 s = wxS(i, j);
    if (s.w <= 0.0) continue;
    float r = floor(s.w), sq = max(fract(s.w), 0.05);
    vec3 d = p - s.xyz;
    d.z /= sq;
    float l = max(length(d), 1.0);
    float w = exp(-(l - r) * sq / k);
    sum += w;
    g += w * vec3(d.xy, d.z / sq) / l;
  }
  float dist = -k * log(max(sum, 1e-30));
  n = normalize(g + vec3(0.0, 0.0, 1e-5));
  // flat-ish base (smooth max with the base plane)
  float b = D.z - p.z, kb = D.w * 0.22;
  float h = clamp(0.5 + 0.5 * (b - dist) / kb, 0.0, 1.0);
  n = normalize(mix(n, vec3(0.0, 0.0, -1.0), h * h));
  return mix(dist, b, h) + kb * h * (1.0 - h);
}
// cotton bumps (-0.5..0.5): two octaves of value noise, slowly billowing
float wx_detail(vec3 p, float s, float seed) {
  vec3 q = p / (s * 0.34) + vec3(seed * 37.0, seed * 11.0, u_wxN.z * 0.03);
  float n = wx_n3(q);
  if (u_wxQ.y > 1.5) n = n * 0.64 + wx_n3(q * 2.7 + 3.7) * 0.36;
  return n - 0.5;
}
vec3 wx_shade(int i, vec3 p, vec3 n, vec3 rd, vec3 L, vec4 D, vec4 E) {
  float s = D.w;
  float h01 = clamp((p.z - D.z) / max(E.w, 1.0), 0.0, 1.0);
  float wrap = clamp((dot(n, L) + 0.6) / 1.6, 0.0, 1.0);
  float sh, ao;
  if (u_wxQ.z > 0.5) {
    vec3 n2;
    sh = smoothstep(-0.4 * s, 0.15 * s, wx_sdf(i, p + L * s * 0.6, D, n2));             // self shadow
    ao = clamp(0.4 + 0.6 * wx_sdf(i, p + n * s * 0.32, D, n2) / (s * 0.32), 0.3, 1.0);  // creases between lobes
  } else {
    sh = mix(0.5, 1.0, smoothstep(0.15, 0.85, h01));
    ao = 1.0;
  }
  ao *= mix(0.6, 1.0, smoothstep(0.0, 0.7, h01));   // darker towards the base
  float dark = E.x * (1.25 - 0.75 * h01);   // storm clouds: slate bellies, paler tops
  vec3 col = u_wxCa.rgb * (0.8 + 0.2 * n.z) * ao * mix(1.0, 0.62, dark);
  col += u_wxCs.rgb * wrap * mix(0.12, 1.0, sh) * mix(0.72, 1.0, ao) * (1.0 - 0.55 * dark);
  // light from below: green-earth bounce by day, city / airport glow at night (per cluster: E.y)
  float under = clamp(0.4 - n.z * 0.75, 0.0, 1.0) * (1.0 - 0.7 * h01) + 0.06;   // cotton scatters a little all through
  col += u_wxCg.rgb * u_wxCg.w * mix(0.3, 1.0, E.y) * under;
  // thin, sunlit edges glow (light through the cotton)
  float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.0);
  col += u_wxCs.rgb * rim * 0.22 * wrap * (1.0 - dark);
  // lightning inside the cloud
  if (u_wxF.w > 0.01) col += vec3(0.72, 0.78, 1.0) * u_wxF.w * 0.3 * exp(-length(p - u_wxF.xyz) / (s * 0.8)) * (0.45 + 0.55 * ao);
  return col;
}
// premultiplied cotton clouds along the ray up to tMax; tOut: depth where they became opaque-ish
vec4 wx_clouds(vec3 ro, vec3 rd, float tMax, float keep, out float tOut) {
  tOut = 1e12;
  int nC = int(u_wxN.x + 0.5);
  if (nC <= 0) return vec4(0.0);
  uint mask = 0u;
  float tA = 1e12, tB = -1.0;
  for (int i = 0; i < WX_MAXC; i++) {
    if (i >= nC) break;
    vec4 b = wxC(i);
    if (b.w <= 0.0) continue;
    vec3 oc = ro - b.xyz;
    float pb = dot(oc, rd);
    float h = pb * pb - (dot(oc, oc) - b.w * b.w);
    if (h <= 0.0) continue;
    h = sqrt(h);
    float a = -pb - h, e = -pb + h;
    if (e <= 0.0 || a >= tMax) continue;
    mask |= 1u << uint(i);
    tA = min(tA, max(a, 0.0));
    tB = max(tB, min(e, tMax));
  }
  if (mask == 0u) return vec4(0.0);
  vec3 L = wx_light();
  vec3 acc = vec3(0.0);
  float T = 1.0;
  int steps = int(u_wxQ.x);
  float t = tA + dio_hash(gl_FragCoord.xy) * 12.0;
  for (int k = 0; k < 48; k++) {
    if (k >= steps || t > tB) break;
    vec3 p = ro + rd * t;
    float dMin = 1e9, dBound = 1e9;   // nearest evaluated puff surface / nearest unevaluated bound
    int ci = -1;
    vec3 n = vec3(0.0, 0.0, 1.0);
    vec4 D = vec4(0.0);
    for (int i = 0; i < WX_MAXC; i++) {
      if (i >= nC) break;
      if ((mask & (1u << uint(i))) == 0u) continue;
      vec4 b = wxC(i);
      float db = length(p - b.xyz) - b.w;
      if (db >= dMin) continue;
      if (db > 0.0) { dBound = min(dBound, db); continue; }
      vec4 Di = wxD(i);
      vec3 nn;
      float d = wx_sdf(i, p, Di, nn);
      if (d < dMin) { dMin = d; ci = i; n = nn; D = Di; }
    }
    if (ci < 0) { t += max(dBound, 20.0); continue; }
    float s = D.w;
    float soft = max(s * 0.17, 8.0);
    float amp = s * 0.34;
    float margin = soft + amp * 0.5;
    if (dMin > margin) { t += max(min(dMin - margin, dBound), soft * 0.5); continue; }
    vec4 E = wxE(ci);
    float d = dMin + wx_detail(p, s, E.z) * amp;
    float dens = smoothstep(soft, -soft, d) * D.x * keep * smoothstep(s * 1.2, s * 3.5, t);
    float stepL = d > 0.0 ? max(d * 0.6, soft * 0.4) : soft * 0.5;
    if (dens > 0.002) {
      float a = 1.0 - exp(-dens * stepL * 2.0 / soft);
      acc += T * a * wx_shade(ci, p, n, rd, L, D, E);
      // depth for sorting against the ring layers: the first cloud's centre (the same over its whole
      // silhouette, so soft edges never sort differently from the cloud's body)
      if (tOut > 1e11) tOut = dot(wxC(ci).xyz - ro, rd);
      T *= 1.0 - a;
      if (T < 0.02) break;
    }
    t += stepL;
  }
  return vec4(acc, 1.0 - T);
}
// rain / snow: soft cone-shaped shafts under the raining clusters (wider at the ground, leaning
// with the wind) plus a light veil over the whole table in heavy precipitation; sampled at 4 depths
vec4 wx_precip(vec3 ro, vec3 rd, float tMax, float keep, out float tOut) {
  tOut = 1e12;
  float rain = u_wxW.x, snow = u_wxW.y;
  if (rain + snow < 0.005) return vec4(0.0);
  int nC = int(u_wxN.x + 0.5);
  float hG = u_wxN.y, time = u_wxN.z;
  vec2 lean = u_wxP.xy;
  bool isSnow = snow > rain;
  float tau = 0.0, streak = 0.0;
  for (int i = -1; i < WX_MAXC; i++) {
    if (i >= nC) break;
    vec2 c; float top, r0, r1, rq;
    if (i < 0) { // the table-wide veil
      rq = u_wxW.z;
      if (rq < 0.005) continue;
      c = vec2(0.0); top = u_wxP.z; r0 = u_wxN.w * 1.1; r1 = r0;
    } else {
      vec4 D = wxD(i);
      rq = D.y * D.x;
      if (rq < 0.01) continue;
      c = wxC(i).xy; top = D.z; r0 = D.w * 0.75; r1 = D.w * 1.6;
    }
    float H = max(top - hG, 1.0);
    // bounding slanted cylinder (ground radius): axis(z) = c + lean * (top - z)
    vec2 o = ro.xy - c - lean * (top - ro.z);
    vec2 dv = rd.xy + lean * rd.z;
    float A = dot(dv, dv), B = dot(o, dv), C = dot(o, o) - r1 * r1;
    float h = B * B - A * C;
    if (h <= 0.0 || A < 1e-9) continue;
    h = sqrt(h);
    float t0 = (-B - h) / A, t1 = (-B + h) / A;
    if (abs(rd.z) > 1e-5) {
      float za = (top - ro.z) / rd.z, zb = (hG - ro.z) / rd.z;
      t0 = max(t0, min(za, zb)); t1 = min(t1, max(za, zb));
    }
    t0 = max(t0, 0.0); t1 = min(t1, tMax);
    if (t1 <= t0) continue;
    float seg = (t1 - t0) * 0.25;
    float nearK = max(r1, 300.0);
    float dsum = 0.0;
    for (int q = 0; q < 4; q++) {
      vec3 p = ro + rd * (t0 + seg * (float(q) + 0.5));
      float fz = clamp((top - p.z) / H, 0.0, 1.0);   // 0 at the cloud base .. 1 at the ground
      float dx = length(p.xy - c - lean * (top - p.z)) / mix(r0, r1, fz);
      float dn = (1.0 - smoothstep(0.3, 1.0, dx)) * smoothstep(0.0, 0.08, fz) * mix(1.0, 0.55, fz);
      dsum += dn * smoothstep(nearK, nearK * 2.5, length(p - ro));
    }
    if (dsum <= 0.0) continue;
    // texture on the side of the curtain facing the camera: falling streaks / drifting flakes
    vec3 pf = ro + rd * (t0 + seg * 0.6);
    vec2 rel = pf.xy - c - lean * (top - pf.z);
    float nz;
    if (isSnow) {
      vec2 sway = vec2(sin(time * 0.9 + pf.z * 0.02), cos(time * 0.7 + pf.z * 0.017)) * 26.0;
      nz = smoothstep(0.62, 0.86, wx_n3(vec3((pf.xy + sway) / 60.0, (pf.z + time * 80.0) / 60.0)));
    } else {
      float across = dot(rel, normalize(vec2(-rd.y, rd.x) + vec2(1e-4, 0.0)));
      nz = smoothstep(0.36, 0.8, wx_n3(vec3(across / 38.0, float(i) * 7.3, (pf.z + time * 520.0) / 320.0)));
    }
    tau += dsum * seg * rq / (i < 0 ? H : r1) * (isSnow ? 1.0 : 0.6 + 0.8 * nz);
    streak += nz * dsum * 0.25 * rq * (i < 0 ? 0.8 : 1.3);
    // sort by the middle of the shaft: it hangs below (behind) its own cloud
    tOut = min(tOut, 0.5 * (t0 + t1));
  }
  if (tau <= 0.0) return vec4(0.0);
  float kp = mix(u_wxP.w, 1.0, keep);
  float a = (1.0 - exp(-tau * (isSnow ? 0.45 : 0.75))) * kp;
  float sa = clamp(streak, 0.0, 1.0) * (isSnow ? 0.7 : 0.25) * kp;
  vec3 L = wx_light();
  vec3 lit = u_wxCs.rgb * (0.4 + 0.6 * L.z);
  vec3 glow = u_wxCg.rgb * u_wxCg.w;
  // rain: a slate-grey curtain; snow: a pale, bright one
  vec3 veil = isSnow ? u_wxCa.rgb * 1.05 + lit * 0.65 + glow * 0.45 : u_wxCa.rgb * 0.68 + lit * 0.14 + glow * 0.3;
  vec3 hi = isSnow ? u_wxCa.rgb * 1.3 + u_wxCs.rgb * 1.0 + glow * 0.6 : u_wxCa.rgb * 1.15 + u_wxCs.rgb * 0.55 + glow * 0.5;
  if (u_wxF.w > 0.01) { veil += vec3(0.5, 0.55, 0.7) * u_wxF.w * 0.05; hi += vec3(0.7, 0.75, 0.9) * u_wxF.w * 0.08; }
  float A2 = clamp(a + sa * (1.0 - a), 0.0, 0.9);
  return vec4(veil * a + hi * sa * (1.0 - a), A2);
}
bool wx_debugPrecip() { return u_wxK2.w > 2.5; }
// cloud-to-ground lightning bolt (emissive; premultiplied colour may exceed alpha)
vec4 wx_bolt(vec3 ro, vec3 rd, float tMax, out float tOut) {
  tOut = 1e12;
  float I = u_wxB[0].w;
  if (I <= 0.01) return vec4(0.0);
  float best = 1e9, tb = 1e12;
  for (int j = 0; j < 7; j++) {
    vec3 a = u_wxB[j].xyz, ab = u_wxB[j + 1].xyz - a, ao = ro - a;
    float d1 = dot(rd, ab), d2 = dot(ab, ab), d3 = dot(rd, ao), d4 = dot(ab, ao);
    float den = d2 - d1 * d1;
    float s = den > 1e-6 ? clamp((d4 - d1 * d3) / den, 0.0, 1.0) : 0.0;
    vec3 q = a + ab * s;
    float t = dot(q - ro, rd);
    if (t <= 0.0 || t > tMax + 80.0) continue;
    float dd = length(ro + rd * t - q);
    if (dd < best) { best = dd; tb = t; }
  }
  if (best > 1e8) return vec4(0.0);
  float w = 5.0 + tb * 0.0008;   // ~2 px core at the tabletop distance
  float core = exp(-best * best / (w * w));
  float halo = exp(-best / (w * 3.5));
  tOut = tb;
  return vec4(vec3(0.86, 0.9, 1.0) * I * (core * 1.2 + halo * 0.12), clamp(core * min(I, 1.0), 0.0, 1.0));
}
`;

/** full-res main pass: shadows, mist, wet / snowy / gloomy table, lightning glow on the ground */
export const WX_GROUND = `
float wx_shadow(vec3 P, vec3 L) {
  int nC = int(u_wxN.x + 0.5);
  float lit = 1.0;
  for (int i = 0; i < WX_MAXC; i++) {
    if (i >= nC) break;
    vec4 b = wxC(i);
    if (b.w <= 0.0) continue;
    vec3 oc = b.xyz - P;
    float tc = dot(oc, L);
    if (tc <= 0.0) continue;
    float dc2 = dot(oc, oc) - tc * tc;
    if (dc2 >= b.w * b.w) continue;
    vec4 D = wxD(i);
    float occ = 0.0;
    if (u_wxQ.w > 0.5) {
      for (int j = 0; j < WX_PER; j++) {
        vec4 s = wxS(i, j);
        if (s.w <= 0.0) continue;
        float r = floor(s.w) * (0.55 + 0.45 * max(fract(s.w), 0.05));
        vec3 os = s.xyz - P;
        float ts = dot(os, L);
        float ds = sqrt(max(dot(os, os) - ts * ts, 0.0));
        occ = max(occ, smoothstep(r * 1.2, r * 0.25, ds));
      }
    } else occ = smoothstep(b.w * 0.78, b.w * 0.22, sqrt(dc2));
    lit *= 1.0 - occ * D.x * 0.92;
  }
  return lit;
}
// where it is raining (snowing) on the table: wet, darker, hazy ground under each shaft
float wx_rainFoot(vec2 g) {
  int nC = int(u_wxN.x + 0.5);
  float f = 0.0;
  for (int i = 0; i < WX_MAXC; i++) {
    if (i >= nC) break;
    vec4 D = wxD(i);
    float rq = D.y * D.x;
    if (rq < 0.01) continue;
    vec2 c = wxC(i).xy + u_wxP.xy * (D.z - u_wxN.y);
    f = max(f, rq * (1.0 - smoothstep(0.3, 1.0, length(g - c) / (D.w * 1.6))));
  }
  return f;
}
vec3 wx_mist(vec3 col, vec3 gL, vec3 dL, float hAG) {
  float top = u_wxM.y;
  float h0 = max(hAG, 0.0);
  if (h0 >= top) return col;
  float vz = max(-dL.z, 0.08);
  float len = (top - h0) / vz;
  vec2 pe = gL.xy - dL.xy * len, pm = gL.xy - dL.xy * len * 0.5;
  float R = u_wxN.w;
  float w1 = dio_fbm3((pe + u_wxM.zw) / (R * 0.17));
  float w2 = dio_fbm3((pm + u_wxM.zw * 1.45) / (R * 0.065) + 5.3);
  float wisp = smoothstep(0.3, 0.78, w1 * 0.62 + w2 * 0.38);
  float dens = u_wxM.x * mix(0.15, 1.0, wisp) * mix(0.3, 1.0, wx_keepGround(gL.xy));
  float tau = dens * 2.3 * (len / (top * 1.2)) * (0.5 + 0.5 * (1.0 - h0 / top));
  float a = min(1.0 - exp(-tau), 0.9);
  vec3 L = wx_light();
  vec3 fogC = u_wxCa.rgb * 0.95 + u_wxCs.rgb * (0.42 + 0.3 * L.z);
  fogC += u_wxCg.rgb * u_wxCg.w * 0.25 + col * 0.5 * u_wxCs.w; // lights glow through the fog at night
  if (u_wxF.w > 0.01) fogC += vec3(0.6, 0.65, 0.85) * u_wxF.w * 0.1;
  return mix(col, fogC, a);
}
vec3 wx_ground(vec3 col, vec3 gL, vec3 dL, float alt) {
  float hAG = alt - u_wxN.y;
  if (u_wxK2.w > 0.5) {
    vec3 L = wx_light();
    if (u_wxK2.w < 1.5) return vec3(wx_shadow(gL, normalize(vec3(L.xy, max(L.z, 3.7)))));
    return L * 0.5 + 0.5;
  }
  if (hAG > 4000.0) return col;
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  // overcast / wet table: softer, cooler, a touch darker
  float gl = u_wxW.w;
  col = mix(col, vec3(lum) * vec3(0.94, 0.97, 1.03), 0.42 * gl) * (1.0 - 0.24 * gl - 0.07 * u_wxL.w);
  // lying snow: fields, gardens and roofs take it, dark asphalt (runways, roads) stays clear
  if (u_wxL.z > 0.01) {
    float mx = max(col.r, max(col.g, col.b)), mn = min(col.r, min(col.g, col.b));
    float sat = (mx - mn) / max(mx, 0.02);
    float takes = max(smoothstep(0.1, 0.28, sat), smoothstep(0.4, 0.58, lum));
    float nz = dio_fbm3(gL.xy / 150.0);
    float amt = u_wxL.z * takes * smoothstep(0.2, 0.5, nz * 0.7 + u_wxL.z * 0.45);
    vec3 snowC = u_wxCa.rgb * 0.85 + u_wxCs.rgb * 0.85 + col * 0.35 * u_wxCs.w;
    col = mix(col, clamp(snowC, 0.0, 1.0) * (0.86 + 0.2 * lum), amt * 0.88);
  }
  if (u_wxL.y > 0.001 && u_wxN.x > 0.5) {
    // a diorama's "studio" light: the shadow-casting light keeps the sun's azimuth but stays nearly
    // overhead (>= ~82 deg). A cloud seen from the tabletop camera (~57 deg) appears shifted away from
    // its footprint by ~0.65 x its height; a low sun from behind the camera would hide each shadow
    // exactly behind its own cloud. From high up, every shadow lies visibly beneath its cloud.
    vec3 L = wx_light();
    float e = max(L.z, 0.99);
    L = vec3(normalize(L.xy + vec2(1e-5, 0.0)) * sqrt(1.0 - e * e), e);
    float lit = wx_shadow(gL, L);
    col *= mix(vec3(1.0), vec3(0.55, 0.61, 0.76), (1.0 - lit) * u_wxL.y);
  }
  if (u_wxW.x + u_wxW.y > 0.005 && hAG < 800.0) {
    float rf = wx_rainFoot(gL.xy) * mix(0.45, 1.0, wx_keepGround(gL.xy));
    vec3 haze = u_wxW.y > u_wxW.x ? u_wxCa.rgb * 1.1 + u_wxCs.rgb * 0.6 : u_wxCa.rgb * 0.7 + u_wxCs.rgb * 0.2;
    col = mix(col, mix(col * (u_wxW.y > u_wxW.x ? 1.0 : 0.78), haze, 0.32), rf);
  }
  if (u_wxF.w > 0.01) col += vec3(0.6, 0.66, 0.85) * u_wxF.w * 0.06 * exp(-length(gL.xy - u_wxF.xy) / (u_wxN.w * 0.45));
  if (u_wxM.x > 0.01) col = wx_mist(col, gL, dL, hAG);
  return col;
}
`;

/** stubs for WebGL1 contexts (no texelFetch / uint): the miniature weather is simply absent */
export const WX_STUB_CLOUD = `
float wx_keep(vec3 ro, vec3 rd) { return 1.0; }
vec4 wx_clouds(vec3 ro, vec3 rd, float tMax, float keep, out float tOut) { tOut = 1e12; return vec4(0.0); }
vec4 wx_precip(vec3 ro, vec3 rd, float tMax, float keep, out float tOut) { tOut = 1e12; return vec4(0.0); }
vec4 wx_bolt(vec3 ro, vec3 rd, float tMax, out float tOut) { tOut = 1e12; return vec4(0.0); }
bool wx_debugPrecip() { return false; }
`;
export const WX_STUB_GROUND = `vec3 wx_ground(vec3 col, vec3 gL, vec3 dL, float alt) { return col; }`;
export const WX_STUB_COMMON = `uniform vec4 u_wxW; uniform vec4 u_wxF; uniform vec4 u_wxN;`;

// ------------------------------------------------------------------------------------------ CPU
/** puff template in units of the cluster size s; z measured up from the cloud base */
function template(kind, rnd) {
  const P = [], a0 = rnd() * Math.PI * 2;
  const at = (a, d, z, r, sq) => P.push([Math.cos(a) * d, Math.sin(a) * d, z, r, sq]);
  if (kind === CB) { // cumulonimbus: a stacked tower under a flat anvil
    at(0, 0, 0.55, 1.0, 0.9);
    at(a0 + 2.2, 0.75, 0.42, 0.72, 0.85);
    at(a0, 0.22, 1.45, 0.86, 0.92);
    at(a0 + 3.4, 0.2, 2.25, 0.74, 0.92);
    at(a0 + 0.5, 0.4, 2.95, 1.75, 0.3); // anvil
    at(a0 + 4.4, 0.68, 0.5, 0.66, 0.85);
  } else if (kind === SC) { // stratocumulus: a long, flat, lumpy roll
    const c = Math.cos(a0), s = Math.sin(a0);
    for (let k = 0; k < PER; k++) {
      const u = (k / (PER - 1) - 0.5) * 2.7 + (rnd() - 0.5) * 0.35, v = (rnd() - 0.5) * 0.8;
      P.push([u * c - v * s, u * s + v * c, 0.2 + (rnd() - 0.5) * 0.14, 0.62 + 0.28 * rnd(), 0.6]);
    }
  } else { // fair-weather cumulus: a big central puff, three shoulders, two cauliflower tops
    at(0, 0, 0.38, 1.0, 0.92);
    for (let k = 0; k < 3; k++) at(a0 + k * 2.09 + (rnd() - 0.5) * 0.7, 0.74 + 0.26 * rnd(), 0.16 + 0.1 * rnd(), 0.6 + 0.18 * rnd(), 0.88);
    for (let k = 0; k < 2; k++) at(a0 + 1 + k * 3.1 + rnd(), 0.3 + 0.2 * rnd(), 0.95 + 0.25 * rnd(), 0.5 + 0.14 * rnd(), 0.95);
  }
  let tall = 0;
  for (const p of P) tall = Math.max(tall, p[2] + p[3] * p[4]);
  const cz = tall / 2;
  let B = 0;
  for (const p of P) B = Math.max(B, Math.hypot(p[0], p[1], p[2] - cz) + p[3]);
  return { P, tall, cz, B: B + 0.24 };
}

export class DioramaWeather {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.webgl2 = !!viewer.scene.context?.webgl2;
    this.clusters = [];
    this.seq = 1;
    this.time = 0;
    this.drift = [0, 0];
    this.spec = null;
    this.tier = quality.tier;
    this.offQ = quality.on(t => { this.tier = t; });
    this.flashI = 0; this.boltI = 0; this.flashPos = null; this.bolt = null;
    this.sysStrike = undefined; this.sysFlash = 0; this.lastSysPulse = performance.now(); this.ownNext = 0; this.ownSeq = [];
    this.groundH = null; this.groundAt = 0;
    this.data = new Float32Array(TEXW * WX_MAXC * 4);
    this.tex = null;
    this.dirty = true;
    this.enabled = true; // debug / A-B switch
    this.U = {
      N: C4(), Q: C4(), W: C4(), P: C4(), M: C4(), K: C4(), K2: C4(), Rw: [C4(), C4(), C4(), C4()],
      A: C4(), F: C4(), B: Array.from({ length: 8 }, C4), L: C4(), Cs: C4(), Ca: C4(), Cg: C4(),
    };
  }

  /** uniform map entries for the diorama post stages. full: the weather variant of the stages;
   *  otherwise only what the stubbed (plain diorama) variant reads */
  uniforms(full = this.webgl2) {
    const U = this.U;
    if (!full || !this.webgl2) return { u_wxW: () => U.W, u_wxF: () => U.F, u_wxN: () => U.N };
    return {
      u_wxTex: () => this.texture(),
      u_wxN: () => U.N, u_wxQ: () => U.Q, u_wxW: () => U.W, u_wxP: () => U.P, u_wxM: () => U.M,
      u_wxK: () => U.K, u_wxK2: () => U.K2, u_wxRw: () => U.Rw, u_wxA: () => U.A, u_wxF: () => U.F,
      u_wxB: () => U.B, u_wxL: () => U.L, u_wxCs: () => U.Cs, u_wxCa: () => U.Ca, u_wxCg: () => U.Cg,
    };
  }

  /** the per-cluster float texture (created / refreshed from the uniform callback while drawing) */
  texture() {
    const context = this.scene.context;
    if (!this.tex) {
      this.tex = new Cesium.Texture({
        context, width: TEXW, height: WX_MAXC, pixelFormat: Cesium.PixelFormat.RGBA, pixelDatatype: Cesium.PixelDatatype.FLOAT,
        source: { arrayBufferView: this.data, width: TEXW, height: WX_MAXC }, sampler: Cesium.Sampler.NEAREST, flipY: false,
      });
      this.dirty = false;
    } else if (this.dirty) {
      this.tex.copyFrom({ source: { arrayBufferView: this.data, width: TEXW, height: WX_MAXC } });
      this.dirty = false;
    }
    return this.tex;
  }

  // ---------------------------------------------------------------- airport geometry
  /** bundle b was disposed by the diorama: drop its prepared area (MBs of map data) but keep the
   *  airport identity, so showing the same airport again keeps the weather clusters (see setBundle) */
  forget(b) {
    if (this.b !== b) return;
    this.b = { ap: b.ap };
    this.area = null;
  }

  /** the diorama now shows bundle b: airfield keep-clear area, runways, night light map */
  setBundle(b) {
    if (this.b === b && this.area === b?.area) return;
    const newAp = this.b?.ap !== b?.ap;
    this.b = b;
    this.area = b?.area || null;
    if (!b) return;
    const c = b.center;
    const ext = CameraController.airportExtent(b.ap);
    const [ex, ey] = toLocal(c.lat, c.lon, ext.lat, ext.lon);
    this.keep = { x: ex, y: ey, r: clamp(ext.r * 0.85, 900, b.R * 0.8) };
    // the longest runways first (at most 4 fit the shader)
    const rws = (b.ap.runways || []).filter(r => r.ends?.length === 2).sort((p, q) => (q.lenM || 0) - (p.lenM || 0)).slice(0, 4);
    this.rw = rws.map(r => {
      const [a, z] = r.ends;
      const [ax, ay] = toLocal(c.lat, c.lon, a.startLat, a.startLon), [bx, by] = toLocal(c.lat, c.lon, z.startLat, z.startLon);
      return [ax, ay, bx, by];
    });
    this.lightMap = this.buildLightMap(b);
    if (newAp) { this.clusters.length = 0; this.groundH = null; this.groundAt = 0; this.spec = null; }
  }

  /** coarse "how much light is down there at night" grid from the painted area (buildings, roads,
   *  the airfield's apron floodlights), blurred: lights the clouds' bellies from below */
  buildLightMap(b) {
    const N = 24, half = b.half, g = new Float32Array(N * N);
    const cell = (x, y) => {
      const i = Math.floor((x / (2 * half) + 0.5) * N), j = Math.floor((y / (2 * half) + 0.5) * N);
      return i >= 0 && j >= 0 && i < N && j < N ? j * N + i : -1;
    };
    const a = b.area;
    if (a?.hasData) {
      for (const bd of a.buildings) { const k = cell(bd.cx, bd.cy); if (k >= 0) g[k] += 1; }
      for (const rd of a.roads) {
        const r = rd.rings[0], wgt = 0.25 + 0.12 * (rd.rank || 0);
        for (let i = 0; i < r.length; i += 16) { const k = cell(r[i], r[i + 1]); if (k >= 0) g[k] += wgt; }
      }
    }
    let mx = 0;
    const sorted = Array.from(g).filter(v => v > 0).sort((p, q) => p - q);
    mx = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 0;
    for (let k = 0; k < g.length; k++) g[k] = mx > 0 ? Math.min(1, g[k] / mx) : 0.35;
    // the airfield itself is floodlit
    const kp = this.keep;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = ((i + 0.5) / N - 0.5) * 2 * half, y = ((j + 0.5) / N - 0.5) * 2 * half;
      const d = Math.hypot(x - kp.x, y - kp.y);
      g[j * N + i] = Math.max(g[j * N + i], 0.85 * (1 - smoothstep(kp.r * 0.4, kp.r * 1.1, d)));
    }
    // blur (two box passes)
    const tmp = new Float32Array(g.length);
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        let s = 0, n = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
          s += g[jj * N + ii]; n++;
        }
        tmp[j * N + i] = s / n;
      }
      g.set(tmp);
    }
    return { g, N, half };
  }

  lightAt(x, y) {
    const m = this.lightMap;
    if (!m) return 0.35;
    const fx = clamp((x / (2 * m.half) + 0.5) * m.N - 0.5, 0, m.N - 1), fy = clamp((y / (2 * m.half) + 0.5) * m.N - 0.5, 0, m.N - 1);
    const i = Math.floor(fx), j = Math.floor(fy), i1 = Math.min(i + 1, m.N - 1), j1 = Math.min(j + 1, m.N - 1), u = fx - i, v = fy - j;
    const g = m.g, N = m.N;
    return lerp(lerp(g[j * N + i], g[j * N + i1], u), lerp(g[j1 * N + i], g[j1 * N + i1], u), v);
  }

  // ---------------------------------------------------------------- weather -> miniature sky
  /** what the miniature sky should look like for __weatherState (sizes / heights in table units) */
  specFor(ws, R, prefs) {
    const T = TIERS[clamp(this.tier | 0, 0, 3)];
    const cloudsOn = !prefs || (prefs.fx !== false && prefs.clouds !== false);
    const precipOn = !prefs || (prefs.fx !== false && prefs.precip !== false);
    const cover = clamp(fin(ws?.cloudCover, 0), 0, 1);
    const base = fin(ws?.cloudBaseM, 1500);
    const rain = clamp(fin(ws?.rain, 0), 0, 1), snow = clamp(fin(ws?.snow, 0), 0, 1);
    const thunder = !!ws?.thunder;
    const fog = clamp(fin(ws?.fog, 0), 0, 1);
    const precip = Math.max(rain, snow);
    // fog reported as a cloud deck on the ground: the mist draws it, no clouds above
    const fogDeck = fog > 0.45 && base < 250 && !thunder;
    let n = cover < 0.06 || fogDeck ? 0 : Math.round(lerp(3, T.maxC, smoothstep(0.05, 0.92, cover)));
    if (!fogDeck && n < 3 && (precip > 0.02 || thunder)) n = 3; // the rain must fall from something
    if (!cloudsOn) n = 0;
    const nCb = thunder && n ? Math.min(T.cb, n) : 0;
    const nSc = Math.round((n - nCb) * smoothstep(0.62, 0.95, cover));
    const nCu = n - nCb - nSc;
    const gloom = clamp(0.5 * smoothstep(0.5, 1, cover) + 0.35 * precip + (thunder ? 0.3 : 0) + 0.25 * smoothstep(0.4, 0.9, fog), 0, 1);
    // miniature heights: clouds hang well above the table (a low ceiling only lowers them a little;
    // it shows mostly as greyer light). High enough that rain under them is seen from the tabletop
    // camera's angle instead of hiding behind the cloud.
    const hb = R * lerp(0.36, 0.46, smoothstep(100, 2500, base));
    const light = snow > rain ? 0.5 : 1; // snow clouds stay pale
    return {
      n, counts: [nCu, nSc, nCb], hb, gloom, thunder: thunder && cloudsOn, cover, rain: precipOn ? rain : 0, snow: precipOn ? snow : 0,
      size: [R * lerp(0.075, 0.095, smoothstep(0.1, 0.8, cover)), R * 0.085, R * 0.1],
      dark: [(0.06 + 0.2 * precip + 0.1 * gloom) * light, (0.16 + 0.2 * precip + 0.1 * gloom) * light, 0.34],
      rainFrac: precip > 0.02 ? lerp(0.45, 1, precip) : 0,
      veil: precipOn ? (clamp((precip - 0.3) * 0.45, 0, 0.3) + (thunder ? 0.06 : 0)) * (snow > rain ? 0.35 : 1) : 0,
      // the reported visibility drives the mist; in rain / snow the precipitation itself is the
      // reason for it, so only a little lies on the table then
      mist: smoothstep(0.12, 0.8, fog) * (precip > 0.02 ? 0.2 : 1),
      wind: [fin(ws?.windDir, 240), fin(ws?.windKt, 6)],
      snowCover: clamp(fin(ws?.snowCover, 0), 0, 1), wet: clamp(fin(ws?.wetness, 0), 0, 1),
    };
  }

  newCluster(kind, spec, R, pos) {
    const seed = (this.seq++ * 2654435761) >>> 0;
    const rnd = mulberry32(seed);
    const tpl = template(kind, rnd);
    return {
      id: seed, kind, tpl, x: pos[0], y: pos[1], s: spec.size[kind] * (0.78 + 0.44 * rnd()), hb: spec.hb * (0.9 + 0.2 * rnd()),
      alpha: 0, aT: 1, rain: 0, rainKey: rnd(), dark: spec.dark[kind], seed: rnd(), glow: 0.35,
    };
  }

  /** best-candidate spawn point inside the table, away from the airfield and the other clouds */
  spawnPos(R, edge) {
    const kp = this.keep || { x: 0, y: 0, r: R * 0.4 };
    const [wx, wy] = this.windUnit || [0, 1];
    let best = null, bestS = -Infinity;
    for (let k = 0; k < 14; k++) {
      let x, y;
      if (edge) { // upwind edge of the table: drifts in
        const v = (Math.random() * 2 - 1) * R * 0.7;
        x = -wx * R * 0.9 - wy * v; y = -wy * R * 0.9 + wx * v;
      } else {
        const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * R * 0.8;
        x = Math.cos(a) * r; y = Math.sin(a) * r;
      }
      let dmin = R;
      for (const c of this.clusters) if (c.aT > 0) dmin = Math.min(dmin, Math.hypot(c.x - x, c.y - y) - c.s * 1.6);
      const dAp = Math.hypot(x - kp.x, y - kp.y);
      // spacing first; the airfield core is avoided (the keep-clear ghosts whatever drifts over it)
      const score = Math.min(dmin, R * 0.35) - (dAp < kp.r * 0.55 ? R * 0.3 : 0) + Math.random() * R * 0.08;
      if (score > bestS) { bestS = score; best = [x, y]; }
    }
    return best;
  }

  /** keeps the population of each cloud kind at the spec's count (fades in / out) */
  populate(spec, R, initial) {
    for (const kind of [CU, SC, CB]) {
      const want = spec.counts[kind];
      const live = this.clusters.filter(c => c.kind === kind && c.aT > 0);
      // clouds drifting off downwind come back in upwind (update): they still count as wanted
      const leaving = this.clusters.filter(c => c.kind === kind && c.leaving).length;
      if (live.length > want) {
        live.sort((p, q) => Math.hypot(q.x, q.y) - Math.hypot(p.x, p.y));
        for (let i = 0; i < live.length - want; i++) live[i].aT = 0;
      } else if (live.length + leaving < want && this.clusters.length < WX_MAXC) {
        const add = initial ? want - live.length - leaving : 1; // later changes: one at a time (staggered)
        for (let i = 0; i < add && this.clusters.length < WX_MAXC; i++) this.clusters.push(this.newCluster(kind, spec, R, this.spawnPos(R, false)));
      }
    }
  }

  // ---------------------------------------------------------------- per frame
  /** f: { b, env, dusk, now, dt, radar } (called from Diorama.frame while the post is enabled) */
  update(f) {
    const b = f.b, dt = clamp(fin(f.dt, 0), 0, 0.2);
    this.setBundle(b);
    if (!b) return;
    const R = b.R, U = this.U, env = f.env || {};
    this.time += dt;
    const ws = this.enabled ? window.__weatherState : null;
    const sys = window.__weather?.sys;
    const fx = sys?.prefs ? sys.prefs.fx !== false : true;
    // re-derive the target sky at 4 Hz (the weather state's own rate)
    if (!this.spec || f.now - (this.specAt || 0) > 250) {
      this.specAt = f.now;
      this.spec = this.specFor(ws && fx ? ws : null, R, sys?.prefs);
      this.populate(this.spec, R, !this.clusters.length);
    }
    const spec = this.spec;
    const T = TIERS[clamp(this.tier | 0, 0, 3)];
    // wind: clouds cross the table in a few minutes (a time-lapse of the real drift)
    const toward = (spec.wind[0] + 180) * D2R;
    const wx = Math.sin(toward), wy = Math.cos(toward);
    this.windUnit = [wx, wy];
    const v = clamp(spec.wind[1] * KT * 2 + 6, 6, 45);
    // ground: the table height under the airport (terrain), refreshed every 2 s
    if (f.now - this.groundAt > 2000 || this.groundH === null) {
      this.groundAt = f.now;
      let h = null;
      try { h = this.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(b.center.lon, b.center.lat)); } catch { h = null; }
      this.groundH = Number.isFinite(h) ? h : fin(b.ap.elevM, 0);
    }
    const hG = this.groundH;
    // clusters: drift, fade, grow, respawn upwind
    const dark = spec.dark;
    for (let i = this.clusters.length - 1; i >= 0; i--) {
      const c = this.clusters[i];
      c.x += wx * v * dt; c.y += wy * v * dt;
      if (c.aT > 0 && c.x * wx + c.y * wy > R * 0.95) { c.aT = 0; c.leaving = true; }
      const rate = c.aT > c.alpha ? dt / 2.8 : dt / 2.2;
      c.alpha = c.aT > c.alpha ? Math.min(c.aT, c.alpha + rate) : Math.max(c.aT, c.alpha - rate);
      if (c.aT === 0 && c.alpha <= 0.002) {
        // drifted off downwind: come back in upwind (same kind) while the kind is still wanted
        const live = this.clusters.filter(o => o.kind === c.kind && o.aT > 0).length;
        if (c.leaving && live < spec.counts[c.kind]) this.clusters[i] = this.newCluster(c.kind, spec, R, this.spawnPos(R, true));
        else this.clusters.splice(i, 1);
        continue;
      }
      c.hb += (spec.hb * (0.9 + 0.2 * c.seed) - c.hb) * Math.min(1, dt / 4);
      c.dark += (dark[c.kind] - c.dark) * Math.min(1, dt / 3);
      const rainT = (c.kind === CB && (spec.rain > 0 || spec.snow > 0 || spec.thunder)) || c.rainKey < spec.rainFrac ? Math.max(0.35, Math.max(spec.rain, spec.snow)) : 0;
      c.rain += (rainT - c.rain) * Math.min(1, dt / 3);
      c.glow = this.lightAt(c.x, c.y);
    }
    this.lightning(f.now, dt, spec, sys, R, hG);
    this.drift[0] += wx * Math.min(v * 0.25, 12) * dt; this.drift[1] += wy * Math.min(v * 0.25, 12) * dt;

    // ---- pack the cluster texture
    const D = this.data;
    D.fill(0);
    const n = Math.min(this.clusters.length, WX_MAXC);
    for (let i = 0; i < n; i++) {
      const c = this.clusters[i], tpl = c.tpl;
      const edge = 1 - smoothstep(R * 1.0, R * 1.32, Math.hypot(c.x, c.y));
      const a = smoothstep(0, 1, c.alpha) * edge;
      const s = c.s * (0.7 + 0.3 * smoothstep(0, 1, c.alpha)); // puffs up as it fades in
      const zb = hG + c.hb;
      const row = i * TEXW * 4;
      for (let j = 0; j < PER; j++) {
        const p = tpl.P[j], o = row + j * 4;
        if (!p) continue;
        D[o] = c.x + p[0] * s; D[o + 1] = c.y + p[1] * s; D[o + 2] = zb + p[2] * s;
        D[o + 3] = Math.max(1, Math.floor(p[3] * s)) + clamp(p[4], 0.05, 0.99);
      }
      let o = row + PER * 4;
      D[o] = c.x; D[o + 1] = c.y; D[o + 2] = zb + tpl.cz * s; D[o + 3] = a > 0.004 ? tpl.B * s : 0;
      o += 4;
      D[o] = a; D[o + 1] = c.rain; D[o + 2] = zb; D[o + 3] = s;
      o += 4;
      D[o] = c.dark; D[o + 1] = c.glow; D[o + 2] = c.seed; D[o + 3] = tpl.tall * s;
    }
    this.dirty = true;

    // ---- uniforms
    U.N.x = n; U.N.y = hG; U.N.z = this.time % 3600; U.N.w = R;
    Cesium.Cartesian4.fromElements(T.steps, T.oct, T.self, T.sph, U.Q);
    const lean = 0.04 + Math.min(0.12, spec.wind[1] * 0.005);
    Cesium.Cartesian4.fromElements(spec.rain, spec.snow, spec.veil, spec.gloom, U.W);
    Cesium.Cartesian4.fromElements(wx * lean, wy * lean, hG + spec.hb, 0.4, U.P);
    Cesium.Cartesian4.fromElements(spec.mist, R * (0.025 + 0.035 * spec.mist), this.drift[0], this.drift[1], U.M);
    const kp = this.keep;
    Cesium.Cartesian4.fromElements(kp.x, kp.y, kp.r, 1, U.K);
    Cesium.Cartesian4.fromElements(this.rw.length, 300, 0.2, this.debug || 0, U.K2);
    for (let i = 0; i < 4; i++) { const r = this.rw[i]; if (r) Cesium.Cartesian4.fromElements(r[0], r[1], r[2], r[3], U.Rw[i]); }
    this.focusAircraft(f.radar, b);
    const inv = Cesium.Matrix4.inverseTransformation(b.enu, this._inv2 || (this._inv2 = new Cesium.Matrix4()));
    this.camL = Cesium.Matrix4.multiplyByPoint(inv, this.scene.camera.positionWC, this.camL || new Cesium.Cartesian3());
    this.lightColours(env, f.dusk, spec);
  }

  /** the selected aircraft (if it is on / over the table): the weather keeps out of its way */
  focusAircraft(radar, b) {
    const U = this.U;
    U.A.w = 0;
    const id = radar?.state?.selected;
    const e = id && radar.ctx?.layer?.entry?.(id);
    if (!e || !Number.isFinite(e.lat) || !Number.isFinite(e.lon)) return;
    const wc = Cesium.Cartesian3.fromDegrees(e.lon, e.lat, fin(e.h, 0), undefined, this._acW || (this._acW = new Cesium.Cartesian3()));
    const inv = Cesium.Matrix4.inverseTransformation(b.enu, this._inv || (this._inv = new Cesium.Matrix4()));
    const p = Cesium.Matrix4.multiplyByPoint(inv, wc, this._acL || (this._acL = new Cesium.Cartesian3()));
    if (Math.hypot(p.x, p.y) > b.R * 1.6) return;
    Cesium.Cartesian4.fromElements(p.x, p.y, p.z, Math.max(320, b.R * 0.07), U.A);
  }

  /** cloud / mist / shaft colours for the time of day and the weather */
  lightColours(env, dusk, spec) {
    const U = this.U;
    const night = clamp(fin(env.night, 0), 0, 1), el = fin(env.sunElev, 30);
    const g = clamp(fin(dusk, 0), 0, 1);
    const gloom = spec.gloom;
    const moonK = clamp(fin(env.moonIllum, 0.5), 0, 1) * smoothstep(-3, 12, fin(env.moonElev, -90));
    const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
    // sun on the clouds (direct) and sky ambient: lit tops sum to ~1, shaded sides stay soft blue-grey
    let Cs = mix3([0.54, 0.52, 0.49], [0.64, 0.42, 0.25], g);
    let Ca = mix3([0.55, 0.6, 0.71], [0.43, 0.38, 0.52], g * 0.85);
    const mk = 0.4 + 0.9 * moonK;
    Cs = mix3(Cs, [0.15 * mk, 0.175 * mk, 0.25 * mk], night);
    Ca = mix3(Ca, [0.09, 0.1, 0.14], night);
    // storm light: dimmer, flatter, greyer
    Cs = Cs.map(c => c * (1 - 0.35 * gloom));
    Ca = mix3(Ca, [0.47 * (1 - 0.92 * night), 0.5 * (1 - 0.92 * night), 0.55 * (1 - 0.9 * night)], gloom * 0.5);
    const day = 1 - night;
    // light from below: earth bounce by day, sodium-warm city / airport glow at night
    const Cg = mix3([0.3, 0.32, 0.25], [0.9, 0.6, 0.36], night);
    const glowK = lerp(0.2, 0.34, night) * (1 + 0.3 * gloom * night);
    Cesium.Cartesian4.fromElements(Cs[0], Cs[1], Cs[2], night, U.Cs);
    Cesium.Cartesian4.fromElements(Ca[0], Ca[1], Ca[2], g, U.Ca);
    Cesium.Cartesian4.fromElements(Cg[0], Cg[1], Cg[2], glowK, U.Cg);
    const kind = el > -3 ? 0 : moonK > 0.05 ? 1 : 2;
    const shadow = kind === 0 ? 0.7 * smoothstep(-1, 8, el) * (1 - 0.65 * gloom) : kind === 1 ? 0.28 * moonK * (1 - 0.7 * gloom) : 0;
    Cesium.Cartesian4.fromElements(kind, shadow * (day > 0.02 || kind === 1 ? 1 : 0), spec.snowCover, spec.wet, U.L);
  }

  // ---------------------------------------------------------------- lightning
  /** in step with the weather add-on's strokes (sys.lastStrike / sys.flash pulses: the global light
   *  pulse and thunder audio use the same ones); own strokes when the add-on isn't producing any */
  lightning(now, dt, spec, sys, R, hG) {
    const U = this.U;
    const storm = spec.thunder && this.clusters.some(c => c.alpha > 0.3);
    if (storm && sys) {
      if (sys.lastStrike !== this.sysStrike) {
        const first = this.sysStrike === undefined;
        this.sysStrike = sys.lastStrike;
        if (!first && sys.lastStrike) this.stroke(R, hG);
      }
      const sf = fin(sys.flash, 0);
      if (sf > this.sysFlash + 0.08) { this.pulse(sf); this.lastSysPulse = now; }
      this.sysFlash = sf;
    }
    if (storm && now - this.lastSysPulse > 20000) { // nobody else is striking: own schedule
      if (!this.ownNext) this.ownNext = now + 1500 + Math.random() * 3000;
      if (now >= this.ownNext) {
        this.stroke(R, hG);
        let t = now;
        for (let i = 0, k = 2 + Math.floor(Math.random() * 3); i < k; i++) { t += 40 + Math.random() * 110; this.ownSeq.push([t, 0.55 + Math.random() * 0.45]); }
        this.ownNext = now + 3500 + Math.random() * 8000;
      }
      while (this.ownSeq.length && this.ownSeq[0][0] <= now) this.pulse(this.ownSeq.shift()[1]);
    }
    if (!storm) { this.ownSeq.length = 0; this.ownNext = 0; }
    if (!this.holdFlash) { // holdFlash: debug / screenshots (keeps the last stroke lit)
      this.flashI *= Math.exp(-dt / 0.11);
      this.boltI *= Math.exp(-dt / 0.06);
    }
    if (this.flashI < 0.01) this.flashI = 0;
    if (this.boltI < 0.01) this.boltI = 0;
    const fp = this.flashPos;
    if (fp && this.flashI > 0) Cesium.Cartesian4.fromElements(fp[0], fp[1], fp[2], this.flashI, U.F);
    else U.F.w = 0;
    U.B[0].w = this.bolt && this.boltI > 0 ? this.boltI : 0;
  }

  /** a new stroke: pick a storm cloud, light it from inside; cloud-to-ground ones get a bolt */
  stroke(R, hG, forceCG = false) {
    const cands = this.clusters.filter(c => c.alpha > 0.3 && (c.kind === CB || c.rain > 0.2));
    if (!cands.length) return;
    const c = cands[Math.floor(Math.random() * cands.length)];
    const s = c.s, zb = hG + c.hb;
    const jx = (Math.random() - 0.5) * s, jy = (Math.random() - 0.5) * s;
    this.flashPos = [c.x + jx, c.y + jy, zb + c.tpl.tall * s * (0.25 + 0.3 * Math.random())];
    this.bolt = null;
    U_clear(this.U.B);
    if (forceCG || Math.random() < 0.6) {
      // jagged channel from the cloud base to the table (8 points), slanting out on the camera's
      // side of the cloud: seen from the tabletop angle a vertical bolt would hide behind its cloud
      const len = Math.max(50, zb - hG);
      const cam = this.camL;
      let ux = cam ? cam.x - c.x : 0, uy = cam ? cam.y - c.y : -1;
      const ul = Math.hypot(ux, uy) || 1; ux /= ul; uy /= ul;
      const reach = s * (1.5 + 0.7 * Math.random());
      const pts = [];
      for (let k = 0; k < 8; k++) {
        const f = k / 7, side = (Math.random() - 0.5) * len * 0.12 * (k > 0 && k < 7 ? 1 : 0);
        const off = s * 0.45 + reach * f;
        pts.push([c.x + ux * off - uy * side, c.y + uy * off + ux * side, k === 7 ? hG : zb + s * 0.1 - (len + s * 0.1) * f]);
      }
      pts.forEach((p, k) => Cesium.Cartesian4.fromElements(p[0], p[1], p[2], 0, this.U.B[k]));
      this.bolt = pts;
    }
  }

  pulse(k) {
    if (!this.flashPos) return;
    this.flashI = Math.max(this.flashI, 1.6 + 3.2 * clamp(k, 0, 1));
    if (this.bolt) this.boltI = Math.max(this.boltI, 1.2 + 2 * clamp(k, 0, 1));
  }

  info() {
    return {
      clusters: this.clusters.map(c => ({ kind: ["cu", "sc", "cb"][c.kind], x: Math.round(c.x), y: Math.round(c.y), s: Math.round(c.s), hb: Math.round(c.hb), a: +c.alpha.toFixed(2), rain: +c.rain.toFixed(2), glow: +c.glow.toFixed(2) })),
      spec: this.spec && { ...this.spec, size: this.spec.size.map(Math.round) }, groundH: this.groundH, tier: this.tier, flash: +this.flashI.toFixed(2),
    };
  }

  destroy() {
    this.offQ?.();
    try { this.tex?.destroy(); } catch { /* ignore */ }
    this.tex = null;
  }
}

function U_clear(arr) { for (const c of arr) { c.x = c.y = c.z = c.w = 0; } }
