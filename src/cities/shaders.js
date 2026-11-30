// GLSL for the city layer (one program, in two variants: with / without the fade discard; see build.js for the vertex layout).
//
// Vertex stage: unpacks the quantised position, adds the building's ground height (per-building
// data texture, refreshed when terrain / exclusion zones change) and the earth curvature, and
// computes one alpha per building (tile fade-in staggered by seed, screen-size LOD, far-range fade,
// exclusion zones). Buildings at alpha 0 collapse outside the clip volume (no raster cost).
// Fragment stage: dithered fade (CY_FADE variant; no sorting, never pops), procedural facades (window
// rows on an integer bay grid, shopfronts, curtain walls with sky reflections and sun glints,
// ribbed cladding, cornices), roof materials, contact occlusion at the base, sun + sky lighting
// consistent with Cesium's shadow maps, lit windows at night, and Cesium's own fog / ground
// atmosphere so distant blocks sink into the same haze as the globe.

export const ATTR = { a_pos: 0, a_nrm: 1, a_col: 2, a_bi: 3, a_sf: 4 };

export const VS = `
in vec4 a_pos;
in vec4 a_nrm;
in vec4 a_col;
in float a_bi;
in vec2 a_sf;
uniform highp sampler2D u_data;
uniform vec4 u_zoneVis;
uniform float u_fade;
uniform vec3 u_camL;
uniform vec4 u_lod;     // px per radian, min size (px), far fade start, far fade end (m)
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec3 v_upEC;
out vec4 v_col;
out vec4 v_fac;         // u (bays), z above ground, floor height, building height
out vec3 v_misc;        // style, variant, alpha
out vec2 v_loc;         // tile-local plan position (roof patterns)
out vec3 v_posWC;
out vec3 v_atmR;
out vec3 v_atmM;
out float v_atmO;
uniform float u_fogOn;
void main() {
  float bi = a_bi;
  float row = floor(bi / 256.0);
  ivec2 tc = ivec2(int((bi - row * 256.0) * 2.0), int(row));
  vec4 d0 = texelFetch(u_data, tc, 0);
  vec4 d1 = texelFetch(u_data, tc + ivec2(1, 0), 0);
  float zone = floor(d0.w / 256.0);
  float radius = d0.w - zone * 256.0;
  float H = d0.z;
  vec3 p = a_pos.xyz * 0.05;
  float zrel = p.z;
  float zv = zone < 0.5 ? 1.0 : zone < 1.5 ? u_zoneVis.y : zone < 2.5 ? u_zoneVis.z : u_zoneVis.w;
  // per-building alpha (anchor = label point at mid height): identical on all its vertices
  vec3 anchor = vec3(d1.xy, d0.x + H * 0.5);
  float dist = max(length(anchor - u_camL) - radius * 0.5, 1.0);
  float sizePx = max(H, 1.6 * radius) / dist * u_lod.x;
  float aSize = smoothstep(u_lod.y, u_lod.y * 1.8, sizePx);
  float aFar = 1.0 - smoothstep(u_lod.z, u_lod.w, dist);
  float aTile = clamp(u_fade * 1.7 - a_col.a * 0.7, 0.0, 1.0);
  float alpha = min(min(aSize, aFar), aTile) * zv;
  float bottom = zrel < 0.02 ? d0.y : 0.0;
  vec3 w = vec3(p.xy, zrel + d0.x - bottom - dot(p.xy, p.xy) / 12742000.0);
  vec4 ec = czm_modelView * vec4(w, 1.0);
  v_positionEC = ec.xyz;
  v_normalEC = czm_normal * a_nrm.xyz;
  v_upEC = czm_normal * vec3(0.0, 0.0, 1.0);
  v_col = a_col;
  float style = mod(a_sf.x, 16.0);
  v_fac = vec4(a_pos.w / 32.0, zrel, a_sf.y * 0.05, H);
  v_misc = vec3(style, floor(a_sf.x / 16.0), alpha);
  gl_Position = czm_projection * ec;
  v_loc = p.xy;
  v_posWC = (czm_model * vec4(w, 1.0)).xyz;
  v_atmR = vec3(0.0); v_atmM = vec3(0.0); v_atmO = 0.0;
#ifndef SHADOW_MAP
  if (u_fogOn > 0.5) {
    vec3 ld = czm_getDynamicAtmosphereLightDirection(v_posWC, czm_atmosphereDynamicLighting);
    czm_computeGroundAtmosphereScattering(v_posWC, ld, v_atmR, v_atmM, v_atmO);
  }
#endif
  if (alpha < 0.004) gl_Position = vec4(0.0, 0.0, 2.0, 1.0); // hidden building: outside the clip volume
}`;

export const FS = `
in vec3 v_positionEC;
in vec3 v_normalEC;
in vec3 v_upEC;
in vec4 v_col;
in vec4 v_fac;
in vec3 v_misc;
in vec2 v_loc;
in vec3 v_posWC;
in vec3 v_atmR;
in vec3 v_atmM;
in float v_atmO;
uniform float u_night;
uniform vec3 u_skyZ;
uniform vec3 u_skyH;
uniform vec3 u_amb;
uniform vec3 u_sunTint;
uniform vec4 u_shade;   // shadow-map max distance (0 = this tile receives none), darkness
uniform float u_fogOn;

float cy_ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float cy_h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
// anti-aliased pulse: 1 for fract(x) in [a, b]; fades to its mean coverage once smaller than a pixel
float cy_band(float x, float a, float b) {
  float aa = max(fwidth(x), 1e-4);
  float f = fract(x);
  float k = smoothstep(a - aa, a + aa, f) * (1.0 - smoothstep(b - aa, b + aa, f));
  return mix(k, b - a, clamp((aa - 0.1) / 0.32, 0.0, 1.0));
}
// thin line at integer x (width w in period units)
float cy_line(float x, float w) {
  float aa = max(fwidth(x), 1e-4);
  float d = abs(fract(x + 0.5) - 0.5);
  float l = 1.0 - smoothstep(0.5 * w - aa, 0.5 * w + aa, d);
  return mix(l, w, clamp((aa - 0.1) / 0.32, 0.0, 1.0));
}
// how much the per-cell (hash) detail is still resolvable: 1 close up .. 0 below a pixel
float cy_res(float x) { return 1.0 - smoothstep(0.15, 0.45, fwidth(x)); }

// colours below are authored in display space; czm_gammaCorrect makes them linear when the scene
// renders in HDR (src/post turns HDR + tonemapping on from the medium tier up) and is a no-op in LDR
#ifdef HDR
const float CY_EMK = 1.15;  // lit windows: a little HDR headroom (the night bloom picks the brightest up)
#else
const float CY_EMK = 1.0;
#endif
vec3 cy_sky(vec3 dir, vec3 up, vec3 skyZ, vec3 skyH) {
  float el = dot(dir, up);
  vec3 s = mix(skyH, skyZ, smoothstep(0.0, 0.65, el));
  vec3 g = mix(skyH * 0.5, czm_gammaCorrect(vec3(0.20, 0.20, 0.19)) * (1.0 - 0.85 * u_night), smoothstep(0.0, -0.35, el)); // street / buildings opposite
  return el >= 0.0 ? s : g;
}

void main() {
  float alpha = v_misc.z;
#ifdef CY_FADE
  if (alpha < 0.999 && alpha <= cy_ign(gl_FragCoord.xy)) discard; // dithered fade (no sorting, never pops)
#endif
  vec3 N = normalize(v_normalEC);
  vec3 up = normalize(v_upEC);
  vec3 V = normalize(-v_positionEC);
  vec3 L = normalize(czm_lightDirectionEC);
  float ny = dot(N, up);
  int style = int(v_misc.x + 0.5);
  float variant = v_misc.y;
  float seed = v_col.a;
  float u = v_fac.x, z = v_fac.y, fh = max(v_fac.z, 2.0), H = v_fac.w;
  vec3 base = czm_gammaCorrect(v_col.rgb);
  vec3 col = base;
  float glass = 0.0;       // glazed fraction of this fragment
  float tintK = 0.0;       // 0 = clear dark glass .. 1 = reflective coated glass
  vec3 emis = vec3(0.0);
  float ao = 1.0;
  float night = u_night;

  bool wall = abs(ny) < 0.4;
  bool roofTop = z > H + 0.05; // rooftop plant / stair boxes
  if (wall && !roofTop) {
    float gf = (style >= 2 && style <= 4 || style == 6) && H >= 12.0 ? 4.4 : 0.0;
    float f = (z - gf) / fh;                 // floor coordinate above the ground floor
    float fi = floor(f);
    float bayRes = cy_res(u), floorRes = cy_res(f);
    float win = 0.0;
    float litFrac = 0.36;
    vec2 cell = vec2(floor(u), fi);
    if (style == 1) {                        // house
      win = cy_band(u, 0.28, 0.72) * cy_band(f, 0.3, 0.74);
      litFrac = 0.32;
    } else if (style == 2) {                 // apartments
      float wide = variant < 6.0 ? 0.16 : 0.24;
      win = cy_band(u, wide, 1.0 - wide) * cy_band(f, 0.28, 0.8);
      // balcony slabs on some blocks
      if (variant > 11.0) col = mix(col, base * 1.12, cy_band(f, 0.0, 0.09) * 0.8);
    } else if (style == 3) {                 // office
      win = variant < 7.0 ? cy_band(u, 0.05, 0.95) * cy_band(f, 0.24, 0.86) : cy_band(u, 0.18, 0.82) * cy_band(f, 0.22, 0.82);
      tintK = 0.35;
      litFrac = 0.3;
    } else if (style == 4) {                 // curtain wall
      float spandrel = cy_band(f, 0.0, 0.11 + 0.08 * step(8.0, variant));
      float mull = max(cy_line(u, 0.06), cy_line(u * 2.0, 0.08) * 0.7);
      win = (1.0 - spandrel) * (1.0 - mull * 0.85);
      col = mix(base, base * 0.7, spandrel * 0.6);
      tintK = 0.75;
      litFrac = 0.3;
      cell = vec2(floor(u / 2.0), fi);
    } else if (style == 5) {                 // industrial cladding
      col = base * (1.0 - 0.12 * cy_line(u * 10.0, 0.25));
      col = mix(col, base * 0.62, 1.0 - smoothstep(1.1, 1.25, z));
      float sh = min(H - 1.6, 5.5);
      win = step(8.0, variant) * (smoothstep(sh - 0.04, sh + 0.04, z) - smoothstep(sh + 0.9, sh + 0.98, z)) * cy_band(u, 0.05, 0.95);
      litFrac = 0.2;
    } else if (style == 6) {                 // historic / masonry
      win = cy_band(u, 0.3, 0.7) * cy_band(f, 0.2, 0.8);
      col = mix(col, base * 0.86, cy_line(f, 0.06) * 0.8);             // string courses
      if (gf > 0.0 && z < gf) col = mix(col, base * 0.8, cy_line(z / 0.6, 0.12) * 0.6); // rusticated base
      litFrac = 0.34;
    }
    // ground floor: shopfronts / lobbies on urban blocks
    if (gf > 0.0 && z < gf) {
      win = cy_band(u, 0.06, 0.94) * smoothstep(0.35, 0.45, z) * (1.0 - smoothstep(3.3, 3.45, z));
      tintK = 0.2;
      litFrac = 0.7;
      cell = vec2(floor(u / 2.0), -1.0);
    }
    // cornice / parapet trim at the top, darker plinth line
    float top = smoothstep(H - 0.75, H - 0.65, z);
    col = mix(col, base * 0.86, top);
    win *= 1.0 - top;
    if (style != 4) col *= mix(0.9, 1.0, smoothstep(0.0, 0.5, z));
    glass = win;
    // weathering: soft vertical streaks, slightly darker lower floors
    col *= 0.95 + 0.07 * cy_h(vec2(floor(u * 3.0), seed * 17.0)) * bayRes;
    ao = mix(0.72, 1.0, smoothstep(0.0, 3.0, z)) * mix(0.9, 1.0, smoothstep(0.0, 20.0, z));
    // night: lit windows (warm / neutral / cool), whole dark floors, brighter shopfronts
    if (night > 0.01 && win > 0.001) {
      // lit / dark decided per window close up, per run of bays further out, per floor group far
      // away: the facade keeps a believable patchwork instead of averaging into a uniform glow
      float res0 = min(bayRes, floorRes);
      float res1 = min(cy_res(u * 0.5), floorRes);
      float res2 = cy_res(f * 0.5);
      vec2 c1 = vec2(floor(u / 2.0), fi), c2 = vec2(floor(u / 6.0), floor(f / 2.0));
      float sd = seed * 37.1;
      float on0 = step(cy_h(cell + sd), litFrac), on1 = step(cy_h(c1 + sd + 3.3), litFrac), on2 = step(cy_h(c2 + sd + 7.7), litFrac);
      float on = mix(mix(litFrac * 0.6, on2 * 0.8, res2), mix(on1, on0, res0), res1);
      on *= 1.0 - step(cy_h(vec2(fi, seed * 53.3)), 0.16) * floorRes; // a few completely dark floors
      vec2 cc = res0 > 0.5 ? cell : c1;
      float k = cy_h(cc + 11.3 + seed);
      vec3 lc = k < 0.62 ? vec3(1.0, 0.68, 0.38) : k < 0.9 ? vec3(1.0, 0.84, 0.62) : vec3(0.78, 0.88, 1.0);
      if (style == 3 || style == 4) lc = k < 0.5 ? vec3(1.0, 0.8, 0.56) : k < 0.85 ? vec3(1.0, 0.92, 0.8) : vec3(0.82, 0.9, 1.0);
      float inten = mix(0.6, 0.3 + 0.7 * cy_h(cc + 5.7), res1);
      emis = czm_gammaCorrect(lc) * on * inten * win * night * mix(0.55, 0.95, res1) * CY_EMK;
    }
    // street-light wash on the lowest floors
    emis += base * czm_gammaCorrect(vec3(1.0, 0.72, 0.42)) * night * 0.22 * (1.0 - smoothstep(0.0, 9.0, z));
    // towers: a lit crown band at night
    if (H > 110.0 && variant > 9.0) emis += czm_gammaCorrect(vec3(1.0, 0.86, 0.66)) * night * 0.35 * CY_EMK * smoothstep(H - 6.0, H - 4.5, z) * (1.0 - smoothstep(H - 1.2, H - 0.8, z));
  } else if (!wall && ny > 0.0 && !roofTop) {
    if (ny < 0.97) {                         // pitched roof: courses of tiles / slates
      col = base * (1.0 - 0.13 * cy_line(z / 0.34, 0.22));
      col *= 0.94 + 0.1 * cy_h(floor(v_loc * 0.9) + seed) * cy_res(v_loc.x * 0.9);
    } else {                                 // flat roof: membrane / gravel patches, a darker edge band
      vec2 q = v_loc;
      float n = cy_h(floor(q / 5.0) + seed * 13.0);
      col = base * (0.93 + 0.12 * mix(0.5, n, cy_res(q.x / 5.0)));
    }
    if (night > 0.01) col *= 1.0 - 0.3 * night;
  } else if (roofTop) {
    col = base * (wall ? 0.92 : 1.0);
  }

  // ---- lighting (display space, same scale as the rest of the scene)
  float ndl = dot(N, L);
  float sunUp = smoothstep(-0.04, 0.12, dot(L, up));
  vec3 sun = czm_lightColorHdr * u_sunTint * sunUp;
  float roofness = max(ny, 0.0);
#ifdef HDR
  vec3 ambL = pow(u_amb, vec3(2.2)) * 1.5;   // the same balance after the tonemapper
#else
  vec3 ambL = u_amb;
#endif
  // sky dome (walls see half of it) + light bounced off the sunlit street
  vec3 amb = ambL * mix(0.8, 1.2, roofness) + ambL.g * 0.18 * sunUp * (1.0 - roofness) * vec3(1.0, 0.95, 0.88);
  vec3 diffuse = col * ao * (amb + sun * max(ndl, 0.0));
  // glazing: Fresnel-weighted sky / street reflection over the interior, sun glint
  vec3 R = reflect(-V, N);
  float cosT = clamp(dot(N, V), 0.0, 1.0);
  float F = 0.04 + 0.96 * pow(1.0 - cosT, 5.0);
  vec3 tint = mix(czm_gammaCorrect(vec3(0.8, 0.87, 0.92)), normalize(base + 0.05) * 1.2, 0.3 + 0.4 * tintK);
  vec3 refl = cy_sky(R, up, czm_gammaCorrect(u_skyZ), czm_gammaCorrect(u_skyH)) * tint;
  float rk = clamp(F + mix(0.2, 0.55, tintK), 0.0, 1.0);
  vec3 interior = tint * mix(0.1, 0.2, cy_h(vec2(floor(u), floor(z / fh)) + seed)) * (ambL.g * 1.3 + 0.02);
  vec3 glassC = mix(interior, refl, rk) * mix(0.85, 1.0, ao);
  glassC += czm_lightColorHdr * sunUp * pow(max(dot(R, L), 0.0), mix(60.0, 260.0, tintK)) * (0.25 + 0.9 * tintK) * 0.6;
  vec3 c = mix(diffuse, glassC, glass) + emis;
  // Cesium's shadow receive pass multiplies faces turned away from the light by the shadow darkness
  // (normal shading, smoothed over n.l 0..0.05): pre-divide them so they end up sky-lit, exactly as
  // beyond the shadow range where the pass does nothing. Faces in a cast shadow keep the darkening.
  float maxD = u_shade.x;
  if (maxD > 0.0) {
    float depth = -v_positionEC.z;
    float fade = clamp((depth - maxD * 0.8) / (maxD * 0.2), 0.0, 1.0);
    float away = 1.0 - clamp(ndl / 0.05, 0.0, 1.0);
    float vis = mix(1.0, mix(u_shade.y, 1.0, fade), away);
    c /= max(vis, 0.05);
  }

  // ---- Cesium fog / ground atmosphere (as for models)
  if (u_fogOn > 0.5) {
    vec3 ld = czm_getDynamicAtmosphereLightDirection(v_posWC, czm_atmosphereDynamicLighting);
    vec3 rc = czm_applyHSBShift(v_atmR, czm_atmosphereHsbShift, true);
    vec3 mc = czm_applyHSBShift(v_atmM, czm_atmosphereHsbShift, true);
    vec4 ga = czm_computeAtmosphereColor(v_posWC, ld, rc, mc, v_atmO);
    vec3 fogC = ga.rgb / max(1.0 - ga.a * 0.57735, 0.07); // aerial-perspective radiance (as src/atmosphere patches the globe / model fog)
    if (czm_atmosphereDynamicLighting != 0.0) fogC *= clamp(dot(normalize(czm_viewerPositionWC), ld), czm_fogMinimumBrightness, 1.0);
#ifndef HDR
    fogC = czm_pbrNeutralTonemapping(fogC);
    fogC = czm_inverseGamma(fogC);
#endif
    c = czm_fog(length(v_positionEC), c, fogC, czm_fogVisualDensityScalar);
  }
  out_FragColor = vec4(c, 1.0);
}`;
