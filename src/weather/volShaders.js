// GLSL for the volumetric cloud pass ("aero-10-clouds"). Three passes:
//   MARCH    (low resolution, MRT) raymarches every cloud layer, cirrus, fog banks and rain shafts
//            between the camera and the scene depth. out0 = premultiplied light + opacity,
//            out1 = (weighted cloud distance, scene distance, cloud front distance [km], ground shadow)
//   RESOLVE  (low resolution) temporal reprojection of the previous result + neighbourhood clamp
//   COMPOSITE (full resolution, the PostProcessStage itself) depth-aware bilateral upsample over the
//            scene colour, plus the cloud shadows on the ground.
// All positions are in a local east-north-up frame ("A-frame") anchored on the ground near the camera;
// heights use a sphere of radius u_R centred at (0, 0, -u_R), so far clouds sit on a curved earth.
// Inside loops every texture read is textureLod (no implicit derivatives: ANGLE/D3D keeps real loops).

const COMMON = /* glsl */ `
#define PI 3.14159265
float remap(float v, float a, float b, float c, float d) { return c + (v - a) / (b - a) * (d - c); }
float sat(float v) { return clamp(v, 0.0, 1.0); }
// interleaved gradient noise (TAA-friendly per-pixel jitter)
float ign(vec2 px) { return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715)))); }
vec3 eyeDir(vec2 uv, vec4 proj) {
  vec2 ndc = uv * 2.0 - 1.0;
  return normalize(vec3((ndc.x + proj.z) / proj.x, (ndc.y + proj.w) / proj.y, -1.0));
}
// eye-space depth (positive metres) from a raw depth-buffer value
float eyeZ(float raw) {
#ifdef LOG_DEPTH
  float near = czm_currentFrustum.x;
  return exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + near;
#else
  float near = czm_currentFrustum.x, far = czm_currentFrustum.y;
  float ndcZ = raw * 2.0 - 1.0;
  return 2.0 * near * far / (far + near - ndcZ * (far - near));
#endif
}
`;

export const MARCH_FS = /* glsl */ `
layout(location = 0) out vec4 out_FragColor;
layout(location = 1) out vec4 out_FragData1;
in vec2 v_textureCoordinates;
uniform sampler2D u_depth;
uniform highp sampler3D u_shape;
uniform highp sampler3D u_detail;
uniform sampler2D u_weather;
uniform vec2 u_fullSize;
uniform vec2 u_lowSize;
uniform vec4 u_proj;
uniform mat3 u_viewToA;
uniform vec3 u_camA;
uniform vec3 u_upCam;
uniform float u_camH;
uniform float u_R;
uniform float u_frame;
uniform vec4 u_q;          // steps, light steps, low steps, detail on
uniform vec4 u_lA[3];      // base, top, coverage, type (0 stratus .. 1 cumulus, 2 cumulonimbus cells)
uniform vec4 u_lB[3];      // drift xy (m), extinction (1/m), cell fraction
uniform vec4 u_lC[3];      // shape scale (m), weather scale (m), seed xy
uniform float u_nl;
uniform vec4 u_cirrus;     // height, cover, opacity, scale (m)
uniform vec4 u_cirrusW;    // drift xy (m), streak direction xy
uniform vec4 u_low;        // fog extinction (1/m), fog depth (m), rain extinction (1/m), rain bottom (m)
uniform vec4 u_low2;       // ground height (m), raining layer, shaft lean xy (m per m)
uniform vec4 u_low3;       // fog drift xy (m), time (s), unused
uniform vec3 u_L;          // light direction (A-frame)
uniform vec3 u_Lcol;
uniform float u_Lsun;      // 1 sun (reddening + earth shadow), 0 moon
uniform vec3 u_ambTop;
uniform vec3 u_ambBot;
uniform vec4 u_flashP[4];  // position (A-frame), radius (m)
uniform vec4 u_flashC[4];  // colour * intensity
uniform float u_flashN;
uniform vec4 u_dist;       // max distance (m), haze distance (m), fade, ground shadow strength
uniform vec4 u_hole;       // clearing over the focused airport: A-frame xy, radius (m), on
${COMMON}

// Cubic B-spline lookup of the weather map (4 bilinear taps, C2-continuous). The map is magnified
// ~20x under a cloud; with plain bilinear filtering its texel creases become terraces in the cloud
// height, which the lighting turns into horizontal stripes on the cloud sides.
vec4 wxCubic(vec2 uv) {
  const float n = 512.0;
  vec2 st = uv * n - 0.5;
  vec2 i = floor(st), f = st - i;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (-f3 + 3.0 * f2 - 3.0 * f + 1.0) / 6.0;
  vec2 w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  vec2 w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 p0 = (i - 0.5 + w1 / g0) / n, p1 = (i + 1.5 + w3 / g1) / n;
  return g0.y * (g0.x * textureLod(u_weather, p0, 0.0) + g1.x * textureLod(u_weather, vec2(p1.x, p0.y), 0.0))
       + g1.y * (g0.x * textureLod(u_weather, vec2(p0.x, p1.y), 0.0) + g1.x * textureLod(u_weather, p1, 0.0));
}
float hgt(vec3 p) {
  float rz = p.z + u_R;
  return (dot(p, p) + 2.0 * u_R * p.z) / (sqrt(p.x * p.x + p.y * p.y + rz * rz) + u_R);
}
vec3 upAt(vec3 p) { return normalize(vec3(p.xy, p.z + u_R)); }
// ray (from the camera, rd.up = mu) against the sphere at height hs: (near, far) roots, (-1,-1) = miss
vec2 sphere(float mu, float hs) {
  float rc = u_R + u_camH;
  float b = rc * mu;
  float c = (u_camH - hs) * (2.0 * u_R + u_camH + hs);
  float disc = b * b - c;
  if (disc < 0.0) return vec2(-1.0);
  float s = sqrt(disc);
  return vec2(-b - s, -b + s);
}
// part of the ray inside the shell hb < h < ht (first interval only)
vec2 shell(float mu, float hb, float ht) {
  vec2 T = sphere(mu, ht);
  vec2 B = sphere(mu, hb);
  if (u_camH < hb) {
    if (B.y <= 0.0) return vec2(-1.0);
    return vec2(B.y, max(T.y, B.y));
  }
  if (u_camH <= ht) {
    float t1 = T.y;
    if (B.x > 0.0) t1 = min(t1, B.x);
    return vec2(0.0, max(t1, 0.0));
  }
  if (T.x <= 0.0) return vec2(-1.0);
  float t1 = B.x > 0.0 ? B.x : T.y;
  return vec2(T.x, t1);
}

float hg(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5); // x 1/(4 pi) omitted: isotropic = 1
}
float phase2(float c, float k) { return mix(hg(c, 0.72 * k), hg(c, -0.28 * k), 0.3); }

// ---------------------------------------------------------------- cloud density
float heightProfile(float h01, float type) {
  vec4 g0 = vec4(0.0, 0.16, 0.45, 1.0);   // stratus: fills the slab, soft top
  vec4 g1 = vec4(0.0, 0.18, 0.42, 0.92);  // stratocumulus
  vec4 g2 = vec4(0.0, 0.07, 0.42, 1.0);   // cumulus: flat base, tapering top
  vec4 g = type < 0.5 ? mix(g0, g1, type * 2.0) : mix(g1, g2, sat(type * 2.0 - 1.0));
  return smoothstep(g.x, g.y, h01) * (1.0 - smoothstep(g.z, g.w, h01));
}
// coverage 0..1 (>1 = solid deck) of layer i at drifted position xy, height fraction h01
float coverage(int i, vec2 xy, float h01) {
  vec4 A = u_lA[i];
  vec4 C = u_lC[i];
  if (A.w > 1.5) {
    // cumulonimbus: sparse round cells; the column narrows a little with height, then the anvil
    // spreads out (downwind) under the tropopause
    float anv = smoothstep(0.7, 0.88, h01) * (1.0 - smoothstep(0.97, 1.0, h01));
    vec2 q = (xy - u_cirrusW.zw * 7000.0 * anv) / (C.y * 4.0) + C.zw;
    vec4 w = wxCubic(q);
    float frac = u_lB[i].w * mix(1.0 - 0.35 * h01, 3.0, anv);
    float cell = sat((w.g - (1.0 - frac)) / (0.06 + 0.22 * anv));
    // flanking towers around the cell
    vec4 w2 = wxCubic(xy / C.y + C.zw);
    return cell * mix(0.7 + 0.6 * w2.b, 1.0, anv);
  }
  vec4 w = wxCubic(xy / C.y + C.zw);
  float cov = A.z;
  float t = sat(A.w);
  if (cov > 0.97) return 1.0 + mix(w.r, w.b, 0.4); // solid deck: 1..2 = thin..thick
  // cumulus: individual heaps (b) clumped into fields (r); stratocumulus: cells in broad fields
  float n = mix(mix(w.r, w.b, 0.55), w.b * 0.8 + w.r * 0.2, t);
  // a ramp above the threshold: heap cores ~1, edges fade out (the 3D noise shapes them)
  return sat((n - (1.0 - cov)) / mix(0.3, 0.26, t));
}
// extinction (1/m) of layer i at p (height h); hq adds the detail erosion
float density(int i, vec3 p, float h, bool hq, out float h01) {
  vec4 A = u_lA[i];
  h01 = (h - A.x) / (A.y - A.x);
  if (h01 <= 0.0 || h01 >= 1.0) return 0.0;
  vec4 B = u_lB[i];
  vec4 C = u_lC[i];
  vec2 xy = p.xy + B.xy;
  float cov = coverage(i, xy, h01);
  // looking down at the focused airport: a soft clearing keeps it in view
  if (u_hole.w > 0.5 && u_camH > A.x) cov *= smoothstep(u_hole.z * 0.55, u_hole.z, length(p.xy - u_hole.xy));
  if (cov <= 0.004) return 0.0;
  float type = min(A.w, 1.0);
  bool cb = A.w > 1.5, deck = cov > 1.0;
  // small heaps stay shallow, the big ones reach the top of the layer
  float hs = cb || deck ? h01 : h01 / clamp(0.25 + 0.85 * cov, 0.25, 1.0);
  if (hs >= 1.0) return 0.0;
  float prof = cb ? smoothstep(0.0, 0.025, h01) * (1.0 - smoothstep(0.88, 1.0, h01)) : heightProfile(hs, type);
  if (prof <= 0.0 && !deck) return 0.0;
  // towers: the shape noise varies slowly with height (one continuous column, not stacked puffs)
  vec4 s = textureLod(u_shape, vec3(xy, h * (cb ? 0.32 : 1.3)) / C.x, 0.0);
  float fbm = s.g * 0.625 + s.b * 0.25 + s.a * 0.125;
  float base = remap(s.r, fbm - 1.0, 1.0, 0.0, 1.0);
  float d;
  if (deck) {
    // overcast: a lumpy base and a billowy top, thicker / thinner patches, never a hole
    float top = 0.42 + 0.38 * sat(base) + 0.22 * (cov - 1.0);
    float bot = 0.22 * sat(1.0 - base);
    float pr = smoothstep(bot, bot + 0.14, h01) * (1.0 - smoothstep(top - 0.28, top, h01));
    d = pr * sat(0.2 + 0.8 * base + (cov - 1.5) * 0.8);
  } else {
    float ce = min(cov, 1.0) * prof;
    d = sat(remap(base, 1.0 - ce, 1.0, 0.0, 1.0)) * ce;
  }
  if (d <= 0.0) return 0.0;
  if (hq) {
    vec3 dq = vec3(xy, h) / (C.x * 0.12) + vec3(u_low3.z * 0.003, 0.0, -u_low3.z * 0.005);
    vec4 dn = textureLod(u_detail, dq, 0.0);
    float hf = dn.r * 0.625 + dn.g * 0.25 + dn.b * 0.125;
    // wispy bases, billowy (cauliflower) tops
    hf = mix(hf, 1.0 - hf, sat(h01 * 5.0));
    d = sat(remap(d, hf * (deck ? 0.18 : 0.3), 1.0, 0.0, 1.0));
  }
  return d * B.z;
}

// ---------------------------------------------------------------- light
// sun (or moon) light reaching height h at p: earth shadow + atmospheric reddening
vec3 lightAt(vec3 p, float h) {
  vec3 up = upAt(p);
  float mu = dot(up, u_L);
  if (u_Lsun < 0.5) return u_Lcol * smoothstep(-0.05, 0.08, mu);
  float hor = -sqrt(max(2.0 * h, 0.0) / u_R);
  float vis = smoothstep(hor - 0.014, hor + 0.006, mu);
  float m2 = max(mu - hor, 0.0);
  float air = 1.0 / (m2 + 0.032 * exp(-m2 * 9.0));
  vec3 tau = vec3(0.022, 0.052, 0.125) * exp(-max(h, 0.0) / 8000.0);
  return u_Lcol * exp(-tau * max(air - 1.0, 0.0)) * vis;
}
float lightOD(int i, vec3 p, float thick, bool hq, float jit) {
  // the whole step sequence is scaled per pixel / frame (not just its start): the far, long steps
  // otherwise cross the cloud top at fixed places and draw contour bands into the lighting
  float ds = clamp(thick * 0.035, 22.0, 260.0) * (0.55 + 0.9 * jit);
  float od = 0.0, h01;
  vec3 q = p;
  int n = int(u_q.y);
  for (int j = 0; j < 8; j++) {
    if (j >= n) break;
    q += u_L * ds;
    od += density(i, q, hgt(q), hq && j < 2, h01) * ds;
    ds *= 1.85;
  }
  return od;
}
// single + multiple scattering: octaves (Wrenninge) plus a diffusion term so thick decks transmit
// a soft grey light to their base instead of going black
float msLight(float od, float cosT) {
  float s = 0.0, a = 1.0, b = 1.0, c = 1.0;
  for (int k = 0; k < 3; k++) { s += a * phase2(cosT, c) * exp(-od * b); a *= 0.55; b *= 0.35; c *= 0.55; }
  return s + 0.4 / (1.0 + 0.1 * od);
}
vec3 flashLight(vec3 p) {
  vec3 L = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    if (float(k) >= u_flashN) break;
    vec4 P = u_flashP[k];
    float d = length(p - P.xyz);
    L += u_flashC[k].rgb * exp(-d / max(P.w, 1.0)) / (1.0 + d * d / (P.w * P.w * 9.0));
  }
  return L;
}

// coverage-only shadow of the cloud layers on a point (ground, fog, rain)
float cloudShadow(vec3 p, float h) {
  float sh = 1.0;
  vec3 up = upAt(p);
  float lz = max(dot(up, u_L), 0.06);
  for (int i = 0; i < 3; i++) {
    if (float(i) >= u_nl) break;
    vec4 A = u_lA[i];
    float mid = mix(A.x, A.y, A.w > 1.5 ? 0.25 : 0.4);
    if (h >= mid) continue;
    vec2 xy = p.xy + u_L.xy * ((mid - h) / lz) + u_lB[i].xy;
    float c = min(coverage(i, xy, A.w > 1.5 ? 0.25 : 0.4), 1.0);
    c = c * c * (3.0 - 2.0 * c);
    float opa = 1.0 - exp(-u_lB[i].z * (A.y - A.x) * 0.35);
    sh *= 1.0 - c * opa;
  }
  return sh;
}

// ---------------------------------------------------------------- integration state
vec3 gCol; float gT; float gA; float gDs; float gDw; float gFront;
float gJitL; // light-march jitter: its own IGN pattern + plastic-number sequence over frames
void accum(vec3 S, float sig, float ds, float t, float haze) {
  float Ts = exp(-sig * ds);
  vec3 Sint = (S - S * Ts) / max(sig, 1e-7);
  float a = gT * (1.0 - Ts);
  gCol += gT * Sint * haze;
  gA += a * haze;
  gDs += a * t; gDw += a;
  gT *= Ts;
  if (gFront < 0.0 && gT < 0.985) gFront = t;
}

// fog banks + rain shafts below the cloud base
float fogDensity(vec3 p, float h) {
  if (u_low.x <= 0.0) return 0.0;
  // banks: broad, gently rolling tops (fields channel), thinning with height
  vec2 q = (p.xy + u_low3.xy) / 14000.0;
  vec4 w = textureLod(u_weather, q + vec2(0.37, 0.61), 0.0);
  vec4 w2 = textureLod(u_weather, q * 3.1 + vec2(0.11, 0.83), 0.0);
  float top = u_low.y * (0.35 + 1.1 * w.r * (0.85 + 0.3 * w2.r));
  float rel = h - u_low2.x;
  return u_low.x * (1.0 - smoothstep(top * 0.2, top, rel)) * (0.7 + 0.3 * w2.r);
}
float rainDensity(vec3 p, float h, float t) {
  if (u_low.z <= 0.0) return 0.0;
  int i = int(u_low2.y);
  vec4 A = u_lA[i];
  if (h > A.x + 40.0) return 0.0;
  float below = max(A.x - h, 0.0);
  vec2 xy = p.xy + u_lB[i].xy + u_low2.zw * below;
  float c = coverage(i, xy, 0.3);
  float core = smoothstep(0.3, 0.8, min(c, 1.2));
  if (core <= 0.0) return 0.0;
  vec4 n = textureLod(u_detail, vec3(xy / 2600.0, (h + u_low3.z * 9.0) / 9000.0), 0.0);
  float streak = 0.45 + 0.55 * n.a;
  float vprof = smoothstep(u_low.w, u_low.w + 450.0, h) * (1.0 - smoothstep(A.x - 30.0, A.x + 40.0, h));
  return u_low.z * core * streak * vprof * smoothstep(250.0, 2200.0, t);
}
// the cirrus sheet at distance t (one sample, no march)
void cirrus(vec3 ro, vec3 rd, float t) {
  vec3 p = ro + rd * t;
  vec2 dir = u_cirrusW.zw;
  vec2 q0 = p.xy + u_cirrusW.xy;
  vec2 q = vec2(dot(q0, dir), dot(q0, vec2(-dir.y, dir.x))) / u_cirrus.w;
  float n = textureLod(u_weather, q, 0.0).a * 0.7 + textureLod(u_weather, q * 3.7 + 0.3, 0.0).a * 0.3;
  float c = smoothstep(1.0 - u_cirrus.y, 1.0 - u_cirrus.y + 0.45, n) * u_cirrus.z;
  vec3 lc = lightAt(p, u_cirrus.x);
  vec3 S = lc * (0.55 + 0.6 * hg(dot(rd, u_L), 0.55)) + u_ambTop * 0.9;
  float haze = exp(-t / (u_dist.y * 2.5));
  gCol += gT * S * c * haze; gA += gT * c * haze; gT *= 1.0 - c;
  if (gFront < 0.0 && c > 0.02) gFront = t;
}

void main() {
  vec2 uv = v_textureCoordinates;
  gCol = vec3(0.0); gT = 1.0; gA = 0.0; gDs = 0.0; gDw = 0.0; gFront = -1.0;
  // farthest scene depth of the full-resolution pixels this texel covers
  vec2 sc = u_fullSize / u_lowSize;
  vec2 f0 = floor(gl_FragCoord.xy - 0.5) * sc;
  vec2 fm = u_fullSize - 1.0;
  float r0 = texelFetch(u_depth, ivec2(clamp(f0, vec2(0.0), fm)), 0).r;
  float r1 = texelFetch(u_depth, ivec2(clamp(f0 + vec2(sc.x - 1.0, 0.0), vec2(0.0), fm)), 0).r;
  float r2 = texelFetch(u_depth, ivec2(clamp(f0 + vec2(0.0, sc.y - 1.0), vec2(0.0), fm)), 0).r;
  float r3 = texelFetch(u_depth, ivec2(clamp(f0 + sc - 1.0, vec2(0.0), fm)), 0).r;
  float raw = max(max(r0, r1), max(r2, r3));
  vec3 dEC = eyeDir(uv, u_proj);
  vec3 rd = normalize(u_viewToA * dEC);
  vec3 ro = u_camA;
  float sceneT = 6.0e7;
  if (raw < 1.0) sceneT = eyeZ(raw) / max(-dEC.z, 1e-4);
  float tMax = min(sceneT, u_dist.x);
  float mu = dot(rd, u_upCam);
  float cosT = dot(rd, u_L);
  // temporal IGN: the pattern moves across the screen every frame (Jimenez), so the history
  // averages it out instead of keeping a fixed structure
  float fr = mod(u_frame, 64.0);
  float jit = ign(gl_FragCoord.xy + 5.588238 * fr);
  gJitL = ign(gl_FragCoord.yx + vec2(37.0, 11.0) + 7.211 * fr);

  // intervals: up to 3 cloud layers + the low slab (fog / rain), marched in distance order
  vec4 iv[4];
  int nIv = 0;
  for (int i = 0; i < 3; i++) {
    if (float(i) >= u_nl) break;
    vec2 s = shell(mu, u_lA[i].x, u_lA[i].y);
    if (s.y > s.x && s.x < tMax) { iv[nIv] = vec4(s.x, min(s.y, tMax), float(i), 0.0); nIv++; }
  }
  float lowTop = max(u_low.x > 0.0 ? u_low2.x + u_low.y * 1.6 : -1e5, u_low.z > 0.0 ? u_lA[int(u_low2.y)].x + 40.0 : -1e5);
  if (lowTop > -1e4) {
    vec2 s = shell(mu, u_low2.x - 600.0, lowTop);
    float lmax = min(tMax, u_low.z > 0.0 ? 45000.0 : 26000.0);
    if (s.y > s.x && s.x < lmax) { iv[nIv] = vec4(s.x, min(s.y, lmax), -1.0, 0.0); nIv++; }
  }
  // sort by entry distance
  for (int a = 0; a < 3; a++) for (int b = 0; b < 3; b++) {
    if (b + 1 < nIv && iv[b + 1].x < iv[b].x) { vec4 tmp = iv[b]; iv[b] = iv[b + 1]; iv[b + 1] = tmp; }
  }
  // cirrus: a thin sheet, in front of everything when we are above it, behind otherwise
  float ciT = -1.0;
  if (u_cirrus.z > 0.0) {
    vec2 s = sphere(mu, u_cirrus.x);
    ciT = u_camH < u_cirrus.x ? s.y : (s.x > 0.0 ? s.x : -1.0);
    if (ciT > min(sceneT, 2.0e5)) ciT = -1.0;
  }

  // ONE march loop for every interval (a single inlined copy of the sampling code keeps the
  // shader quick to compile): k selects the interval, s counts samples inside it
  bool flashes = u_flashN > 0.0;
  int budget = int(u_q.x) + (nIv > 0 && iv[nIv - 1].z < 0.0 ? int(u_q.z) : 0);
  int k = 0;
  bool startIv = true;
  float t = 0.0, t1 = 0.0, minStep = 0.0, maxStep = 0.0, thick = 1.0, span = 1.0, t0 = 0.0;
  int li = 0, s = 0, empty = 0, nLow = 1;
  bool low = false;
  vec3 lc = vec3(0.0);
  for (int it = 0; it < 256; it++) {
    if (k >= nIv || budget <= 0 || gT < 0.01) break;
    if (startIv) {
      startIv = false;
      vec4 I = iv[k];
      if (ciT > 0.0 && ciT < I.x) { cirrus(ro, rd, ciT); ciT = -1.0; }
      t0 = I.x; t1 = I.y; t = t0; s = 0; empty = 0;
      low = I.z < 0.0;
      li = int(max(I.z, 0.0));
      if (low) {
        nLow = int(u_q.z); span = t1 - t0;
        lc = lightAt(ro + rd * t0, u_camH);
      } else {
        vec4 A = u_lA[li];
        thick = A.y - A.x;
        minStep = clamp(thick / 26.0, 22.0, 140.0);
        // never fewer than ~8 samples across the layer (thin decks from far away / from space)
        maxStep = clamp((t1 - t0) / 8.0, minStep, 700.0);
        t += clamp(t * 0.014, minStep, maxStep) * jit;
        lc = lightAt(ro + rd * t0, mix(A.x, A.y, 0.6));
      }
    }
    budget--;
    if (low) {
      // fog / rain slab: fixed sample count, denser near the camera
      if (s >= nLow) { k++; startIv = true; continue; }
      float f = (float(s) + jit) / float(nLow);
      float tt = t0 + span * pow(f, 1.5);
      float tn = t0 + span * pow((float(s) + 1.0) / float(nLow), 1.5);
      float ds = max(tn - t, 1.0);
      t = tn;
      s++;
      vec3 p = ro + rd * tt;
      float h = hgt(p);
      float fd = fogDensity(p, h);
      float rr = rainDensity(p, h, tt);
      float sig = fd + rr;
      if (sig <= 1e-6) continue;
      float sh = cloudShadow(p, h);
      vec3 amb = mix(u_ambBot, u_ambTop, 0.65);
      // fog: bright, sun-lit with forward glow; rain: grey curtains (larger drops, darker)
      vec3 Sf = amb * 1.7 + lc * sh * mix(hg(cosT, 0.6), 1.0, 0.5) * 0.3;
      vec3 Sr = amb * 0.5 + lc * sh * 0.12;
      vec3 S = Sf * fd + Sr * rr;
      if (flashes) S += flashLight(p) * sig;
      accum(S, sig, ds, tt, exp(-tt / u_dist.y));
      continue;
    }
    if (t >= t1) { k++; startIv = true; continue; }
    float ds = clamp(t * 0.014, minStep, maxStep);
    // empty space: 3 fine steps at once, probed at the END of the step; on a hit, fine stepping
    // resumes from the step start, so the cloud surface is never skipped. (Probing the midpoint
    // missed walls in the second half of the step and restarted inside them: an entry-depth bias
    // periodic with distance that the lighting turned into horizontal stripes on cloud sides.)
    bool coarse = empty > 4 && ds < maxStep * 0.99;
    float st = coarse ? ds * 3.0 : ds;
    vec3 p = ro + rd * (t + (coarse ? st : 0.5 * st));
    float h = hgt(p);
    float h01;
    float sig = density(li, p, h, u_q.w > 0.5 && !coarse && t < 40000.0, h01);
    if (sig > 0.0) {
      if (coarse) { empty = 0; continue; } // re-sample the same stretch with fine steps
      empty = 0;
      float od = lightOD(li, p, thick, u_q.w > 1.5 && t < 15000.0, fract(gJitL + float(s) * 0.38196601));
      float powder = 1.0 - exp(-sig * 180.0);
      powder = mix(1.0, powder, 0.55 * (0.5 - 0.5 * cosT) + 0.25);
      vec3 amb = mix(u_ambBot, u_ambTop, sqrt(sat(h01))) * (0.55 + 0.45 * exp(-sig * 60.0));
      vec3 S = lc * msLight(od, cosT) * powder + amb;
      if (flashes) S += flashLight(p);
      accum(S * sig, sig, st, t, exp(-t / u_dist.y));
    } else empty++;
    s++;
    t += st;
  }
  if (ciT > 0.0 && gT > 0.01) cirrus(ro, rd, ciT);

  // cloud shadow on the ground / buildings / aircraft under the clouds
  float gsh = 1.0;
  if (raw < 1.0 && u_dist.w > 0.0 && sceneT < 60000.0) {
    vec3 p = ro + rd * sceneT;
    gsh = 1.0 - u_dist.w * (1.0 - cloudShadow(p, hgt(p)));
  }
  float fade = u_dist.z;
  float wd = gDw > 1e-4 ? gDs / gDw : min(sceneT, 6.0e4);
  out_FragColor = vec4(gCol, gA) * fade;
  out_FragData1 = vec4(min(wd, 6.0e7) / 1000.0, min(sceneT, 6.0e7) / 1000.0, (gFront < 0.0 ? 6.0e7 : gFront) / 1000.0, gsh);
}
`;

export const RESOLVE_FS = /* glsl */ `
in vec2 v_textureCoordinates;
uniform sampler2D u_cur;
uniform sampler2D u_aux;
uniform sampler2D u_hist;
uniform vec2 u_lowSize;
uniform vec4 u_proj;
uniform vec4 u_prevProj;
uniform mat3 u_viewToA;
uniform mat3 u_prevAToView;
uniform vec3 u_camA;
uniform vec3 u_prevCamA;
uniform float u_histW;
${COMMON}
void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  ivec2 mx = ivec2(u_lowSize) - 1;
  vec4 c = texelFetch(u_cur, ip, 0);
  vec4 aux = texelFetch(u_aux, ip, 0);
  vec4 lo = c, hi = c;
  vec4 avg = c;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    if (x == 0 && y == 0) continue;
    vec4 n = texelFetch(u_cur, clamp(ip + ivec2(x, y), ivec2(0), mx), 0);
    lo = min(lo, n); hi = max(hi, n); avg += n;
  }
  avg /= 9.0;
  // widen the box a little: the jittered march is noisy by design
  vec4 ext = (hi - lo) * 0.25 + 0.004;
  lo -= ext; hi += ext;
  float dist = (c.a > 0.02 ? aux.r : min(aux.g, 60.0)) * 1000.0;
  vec2 uv = (vec2(ip) + 0.5) / u_lowSize;
  vec3 dA = u_viewToA * eyeDir(uv, u_proj);
  vec3 pe = u_prevAToView * (u_camA + dA * dist - u_prevCamA);
  float w = u_histW;
  vec4 outc = c;
  if (pe.z < -1.0 && w > 0.0) {
    vec2 ndc = vec2(pe.x * u_prevProj.x + pe.z * u_prevProj.z, pe.y * u_prevProj.y + pe.z * u_prevProj.w) / -pe.z;
    vec2 puv = ndc * 0.5 + 0.5;
    if (all(greaterThan(puv, vec2(0.0))) && all(lessThan(puv, vec2(1.0)))) {
      vec4 h = clamp(texture(u_hist, puv), lo, hi);
      outc = mix(c, h, w);
    } else outc = mix(c, avg, 0.5);
  } else outc = mix(c, avg, 0.5);
  out_FragColor = max(outc, vec4(0.0));
}
`;

export const COMPOSITE_FS = /* glsl */ `
in vec2 v_textureCoordinates;
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_res;
uniform sampler2D u_aux;
uniform vec2 u_lowSize;
uniform vec4 u_proj;
uniform float u_on;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 scene = texture(colorTexture, uv);
  if (u_on < 0.5) { out_FragColor = scene; return; }
  float raw = texture(depthTexture, uv).r;
  vec3 dEC = eyeDir(uv, u_proj);
  float sd = raw < 1.0 ? eyeZ(raw) / max(-dEC.z, 1e-4) / 1000.0 : 6.0e4;
  vec2 lp = uv * u_lowSize - 0.5;
  vec2 i0 = floor(lp), f = lp - i0;
  ivec2 mx = ivec2(u_lowSize) - 1;
  vec4 acc = vec4(0.0);
  float wsum = 0.0, sh = 0.0, front = 1e9, wdep = 0.0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    ivec2 ip = clamp(ivec2(i0) + ivec2(i, j), ivec2(0), mx);
    vec4 c = texelFetch(u_res, ip, 0);
    vec4 a = texelFetch(u_aux, ip, 0);
    float bil = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
    float dz = abs(a.g - sd) / max(min(a.g, sd), 0.002);
    float w = bil / (0.02 + dz * dz) + 1e-5;
    acc += c * w; sh += a.a * w; wsum += w;
    front = min(front, a.b); wdep += a.r * w;
  }
  acc /= wsum; sh /= wsum; wdep /= wsum;
  // objects in front of / inside the cloud: only the cloud between the camera and them covers them
  float k = sat((sd - front) / max(2.0 * (wdep - front), 0.002));
  acc *= k;
  // highlight shoulder (the scene is LDR): sunlit tops keep their relief instead of clipping
  if (acc.a > 1e-4) {
    vec3 u = acc.rgb / acc.a;
    vec3 sh2 = 0.62 + 0.38 * (1.0 - exp(-(u - 0.62) / 0.38));
    u = mix(u, sh2, step(0.62, u));
    acc.rgb = u * acc.a;
  }
  vec3 col = scene.rgb * sh * (1.0 - acc.a) + acc.rgb;
  out_FragColor = vec4(col, scene.a);
}
`;
