// GLSL for the cinematic post chain (src/post). All passes read Cesium's post-process depth
// texture (log depth when LOG_DEPTH is defined) and reconstruct eye-space positions from it.

/** shared helpers: noise, luminance, eye depth / eye-space ray reconstruction */
export const COMMON = `
float aero_ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float aero_lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// distance along the view axis (m) from a raw depth-texture value
float aero_eyeZ(float raw) {
#ifdef LOG_DEPTH
  return exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + czm_currentFrustum.x;
#else
  float n = czm_currentFrustum.x, f = czm_currentFrustum.y;
  float z = raw * 2.0 - 1.0;
  return 2.0 * n * f / (f + n - z * (f - n));
#endif
}
// eye-space ray through uv, scaled so that z = -1 (off-centre projections included)
vec3 aero_ray(vec2 uv) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3((ndc.x + czm_projection[2][0]) / czm_projection[0][0], (ndc.y + czm_projection[2][1]) / czm_projection[1][1], -1.0);
}
bool aero_sky(float raw) { return raw >= 1.0; }
`;

// ------------------------------------------------------------------------------------ AO
// Horizon-based AO (the HBAO idea behind Cesium's built-in stage, reworked): max horizon angle per
// direction instead of a summed estimate, interleaved-gradient noise instead of a random texture,
// eye depth from log depth (no far-plane precision loss), world-space radius, distance fade.
export const AO_GEN = `
uniform sampler2D depthTexture;
uniform int u_dirs;
uniform int u_steps;
uniform float u_radius;     // world radius (m) at 100 m view depth, grows with sqrt(depth)
uniform float u_bias;       // horizon bias (sin of angle)
uniform float u_fadeNear;   // view depth (m): full AO below, none above u_fadeFar
uniform float u_fadeFar;
in vec2 v_textureCoordinates;
${COMMON}
vec3 posAt(vec2 uv) { return aero_ray(uv) * aero_eyeZ(texture(depthTexture, uv).r); }
void main() {
  vec2 uv = v_textureCoordinates;
  float raw = texture(depthTexture, uv).r;
  if (aero_sky(raw)) { out_FragColor = vec4(1.0); return; }
  float z = aero_eyeZ(raw);
  float fade = 1.0 - smoothstep(u_fadeNear, u_fadeFar, z);
  if (fade <= 0.0) { out_FragColor = vec4(1.0); return; }
  vec3 P = aero_ray(uv) * z;
  vec2 texel = 1.0 / vec2(textureSize(depthTexture, 0));
  vec3 pl = posAt(uv - vec2(texel.x, 0.0)), pr = posAt(uv + vec2(texel.x, 0.0));
  vec3 pd = posAt(uv - vec2(0.0, texel.y)), pu = posAt(uv + vec2(0.0, texel.y));
  vec3 dx = abs(pl.z - P.z) < abs(pr.z - P.z) ? P - pl : pr - P;
  vec3 dy = abs(pd.z - P.z) < abs(pu.z - P.z) ? P - pd : pu - P;
  vec3 N = normalize(cross(dx, dy));
  if (dot(N, -P) < 0.0) N = -N;
  float R = clamp(u_radius * sqrt(z / 100.0), 0.6, 14.0);
  // radius in uv units (vertical / horizontal footprint of R at depth z)
  vec2 rUv = vec2(R * czm_projection[0][0], R * czm_projection[1][1]) / (2.0 * z);
  float rPx = rUv.y / texel.y;
  if (rPx < 1.5) { out_FragColor = vec4(1.0); return; }
  rUv *= min(1.0, 90.0 / rPx);
  float n0 = aero_ign(gl_FragCoord.xy);
  float n1 = aero_ign(gl_FragCoord.yx + 17.0);
  float occ = 0.0;
  for (int i = 0; i < u_dirs; i++) {
    float a = (float(i) + n0) * (6.2831853 / float(u_dirs));
    vec2 dir = vec2(cos(a), sin(a)) * rUv;
    float best = 0.0;
    for (int j = 0; j < u_steps; j++) {
      float t = (float(j) + n1) / float(u_steps);
      t = max(t * t, 0.6 * texel.y / rUv.y);
      vec3 S = posAt(uv + dir * t) - P;
      float d2 = dot(S, S);
      float s = dot(N, S) * inversesqrt(max(d2, 1e-6));
      float fall = clamp(1.0 - d2 / (R * R), 0.0, 1.0);
      best = max(best, (s - u_bias) * fall);
    }
    occ += best;
  }
  occ = clamp(occ / float(u_dirs), 0.0, 1.0) * fade;
  out_FragColor = vec4(vec3(1.0 - occ), 1.0);
}`;

// depth-aware separable blur of the AO term (9 taps)
export const AO_BLUR = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec2 u_dir;
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  float z0 = aero_eyeZ(texture(depthTexture, uv).r);
  vec2 st = u_dir / vec2(textureSize(colorTexture, 0));
  float sum = 0.0, wsum = 0.0;
  for (int i = -4; i <= 4; i++) {
    vec2 q = uv + st * float(i) * 1.5;
    float z = aero_eyeZ(texture(depthTexture, q).r);
    float w = exp(-float(i * i) * 0.12) * (1.0 - smoothstep(0.004, 0.03, abs(z - z0) / z0));
    sum += texture(colorTexture, q).r * w;
    wsum += w;
  }
  out_FragColor = vec4(vec3(sum / max(wsum, 1e-4)), 1.0);
}`;

export const AO_APPLY = `
uniform sampler2D colorTexture;
uniform sampler2D u_ao;
uniform float u_strength;
uniform float u_debug;      // 1 = show the AO term only
in vec2 v_textureCoordinates;
void main() {
  vec4 c = texture(colorTexture, v_textureCoordinates);
  float ao = texture(u_ao, v_textureCoordinates).r;
  out_FragColor = u_debug > 0.5 ? vec4(vec3(ao), 1.0) : vec4(c.rgb * mix(1.0, ao, u_strength), c.a);
}`;

// ------------------------------------------------------------------------------------ bloom
// HDR bloom: soft-knee threshold on the exposed scene (Karis-weighted 4-tap prefilter against
// fireflies), a 4-level dual-filter down/up pyramid, additive composite in linear HDR.
export const BLOOM_PRE = `
uniform sampler2D colorTexture;
uniform float u_threshold;
uniform float u_knee;
uniform float u_exposure;
in vec2 v_textureCoordinates;
vec4 tap(vec2 uv) {
  vec3 c = min(texture(colorTexture, uv).rgb, vec3(64.0));
  float w = 1.0 / (1.0 + max(c.r, max(c.g, c.b)) * u_exposure); // Karis weight: no single-pixel fireflies
  return vec4(c * w, w);
}
void main() {
  vec2 t = 1.0 / vec2(textureSize(colorTexture, 0));
  vec2 uv = v_textureCoordinates;
  vec4 s = tap(uv + t * vec2(-1.0, -1.0)) + tap(uv + t * vec2(1.0, -1.0)) + tap(uv + t * vec2(-1.0, 1.0)) + tap(uv + t * vec2(1.0, 1.0));
  vec3 col = s.rgb / max(s.a, 1e-4);
  float br = max(col.r, max(col.g, col.b)) * u_exposure;
  float soft = clamp(br - u_threshold + u_knee, 0.0, 2.0 * u_knee);
  soft = soft * soft / (4.0 * u_knee + 1e-4);
  float k = max(soft, br - u_threshold) / max(br, 1e-4);
  out_FragColor = vec4(col * max(k, 0.0), 1.0);
}`;

export const BLOOM_DOWN = `
uniform sampler2D colorTexture;
in vec2 v_textureCoordinates;
void main() {
  vec2 t = 1.0 / vec2(textureSize(colorTexture, 0));
  vec2 uv = v_textureCoordinates;
  vec3 s = texture(colorTexture, uv).rgb * 4.0;
  s += texture(colorTexture, uv + t * vec2(-1.0, -1.0)).rgb;
  s += texture(colorTexture, uv + t * vec2(1.0, -1.0)).rgb;
  s += texture(colorTexture, uv + t * vec2(-1.0, 1.0)).rgb;
  s += texture(colorTexture, uv + t * vec2(1.0, 1.0)).rgb;
  out_FragColor = vec4(s / 8.0, 1.0);
}`;

export const BLOOM_UP = `
uniform sampler2D colorTexture;   // the coarser level (previous stage)
uniform sampler2D u_level;        // this level of the down chain
uniform float u_spread;
in vec2 v_textureCoordinates;
void main() {
  vec2 t = 1.0 / vec2(textureSize(colorTexture, 0));
  vec2 uv = v_textureCoordinates;
  vec3 s = vec3(0.0);
  s += texture(colorTexture, uv + t * vec2(-1.0, 0.0)).rgb * 2.0;
  s += texture(colorTexture, uv + t * vec2(1.0, 0.0)).rgb * 2.0;
  s += texture(colorTexture, uv + t * vec2(0.0, -1.0)).rgb * 2.0;
  s += texture(colorTexture, uv + t * vec2(0.0, 1.0)).rgb * 2.0;
  s += texture(colorTexture, uv + t * vec2(-1.0, -1.0)).rgb;
  s += texture(colorTexture, uv + t * vec2(1.0, -1.0)).rgb;
  s += texture(colorTexture, uv + t * vec2(-1.0, 1.0)).rgb;
  s += texture(colorTexture, uv + t * vec2(1.0, 1.0)).rgb;
  s += texture(colorTexture, uv).rgb * 4.0;
  out_FragColor = vec4(s / 16.0 * u_spread + texture(u_level, uv).rgb, 1.0);
}`;

export const BLOOM_MIX = `
uniform sampler2D colorTexture;
uniform sampler2D u_bloom;
uniform float u_intensity;
in vec2 v_textureCoordinates;
void main() {
  vec4 c = texture(colorTexture, v_textureCoordinates);
  vec3 b = texture(u_bloom, v_textureCoordinates).rgb;
  out_FragColor = vec4(c.rgb + b * u_intensity, c.a);
}`;

// ------------------------------------------------------------------------------------ sun shafts + flare
// mask (half res): bright, unoccluded sky (depth = far plane) weighted by sky luminance, so clouds
// drawn by earlier post stages and terrain / buildings / aircraft all block the light
export const SHAFT_MASK = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec2 u_sun;        // sun position (uv, may be off screen)
uniform float u_aspect;    // width / height
uniform float u_thresh;
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  vec2 t = 0.5 / vec2(textureSize(depthTexture, 0));
  float sky = 0.0;
  sky += aero_sky(texture(depthTexture, uv + vec2(-t.x, -t.y)).r) ? 0.25 : 0.0;
  sky += aero_sky(texture(depthTexture, uv + vec2(t.x, -t.y)).r) ? 0.25 : 0.0;
  sky += aero_sky(texture(depthTexture, uv + vec2(-t.x, t.y)).r) ? 0.25 : 0.0;
  sky += aero_sky(texture(depthTexture, uv + vec2(t.x, t.y)).r) ? 0.25 : 0.0;
  vec3 c = texture(colorTexture, uv).rgb;
  float l = aero_lum(c);
  vec2 d = (uv - u_sun) * vec2(u_aspect, 1.0);
  float r = length(d);
  float w = smoothstep(u_thresh, u_thresh + 0.25, l) * exp(-r * 3.5);
  out_FragColor = vec4(c * w * sky, 1.0);
}`;

// radial blur toward the sun; two passes (coarse, then fine) give a smooth ray field
export const SHAFT_BLUR = `
uniform sampler2D colorTexture;
uniform vec2 u_sun;
uniform float u_len;       // fraction of the way to the sun covered by this pass
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  vec2 delta = (u_sun - uv) * (u_len / 20.0);
  float j = aero_ign(gl_FragCoord.xy);
  vec2 p = uv + delta * j;
  vec3 s = vec3(0.0);
  float decay = 1.0, wsum = 0.0;
  for (int i = 0; i < 20; i++) {
    s += texture(colorTexture, p).rgb * decay;
    wsum += decay;
    decay *= 0.965;
    p += delta;
  }
  out_FragColor = vec4(s / wsum, 1.0);
}`;

// sun visibility for the flare: fraction of a small disc around the sun that is open bright sky
export const SHAFT_VIS = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec2 u_sun;
uniform float u_aspect;
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  float v = 0.0;
  for (int i = 0; i < 24; i++) {
    float fi = float(i);
    float a = fi * 2.39996;
    float r = sqrt((fi + 0.5) / 24.0) * 0.012;
    vec2 q = u_sun + vec2(cos(a) / u_aspect, sin(a)) * r;
    if (q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0) continue;
    float raw = texture(depthTexture, q).r;
    float l = aero_lum(texture(colorTexture, q).rgb);
    v += aero_sky(raw) ? smoothstep(0.55, 0.92, l) : 0.0;
  }
  out_FragColor = vec4(vec3(v / 24.0), 1.0);
}`;

export const SHAFT_MIX = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_shafts;
uniform sampler2D u_vis;
uniform vec2 u_sun;
uniform float u_aspect;
uniform float u_shaft;      // shaft intensity
uniform float u_flare;      // flare intensity
uniform vec3 u_tint;        // sunlight colour
in vec2 v_textureCoordinates;
${COMMON}
float disc(vec2 p, vec2 c, float r, float soft) { return 1.0 - smoothstep(r * (1.0 - soft), r, length((p - c) * vec2(u_aspect, 1.0))); }
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 base = texture(colorTexture, uv);
  vec3 col = base.rgb;
  vec3 sh = texture(u_shafts, uv).rgb;
  // screen-blend the rays (never clips highlights); lighter over the ground so it keeps its detail
  float onSky = aero_sky(texture(depthTexture, uv).r) ? 1.0 : 0.4;
  vec3 rays = sh * u_tint * u_shaft * onSky;
  col = 1.0 - (1.0 - col) * (1.0 - clamp(rays, 0.0, 1.0));
  float vis = texture(u_vis, vec2(0.5)).r;
  float f = u_flare * vis;
  if (f > 0.002) {
    vec2 axis = vec2(0.5) - u_sun;
    vec3 fl = vec3(0.0);
    // soft glare + a faint six-blade starburst around the sun
    vec2 d = (uv - u_sun) * vec2(u_aspect, 1.0);
    float r = length(d);
    float ang = atan(d.y, d.x);
    float star = pow(abs(cos(ang * 3.0)), 60.0) * exp(-r * 9.0) * 0.35;
    fl += u_tint * (exp(-r * 22.0) * 0.55 + exp(-r * 5.5) * 0.08 + star);
    // ghosts along the sun -> centre axis: small, soft, faintly tinted
    fl += vec3(0.55, 0.75, 1.00) * disc(uv, u_sun + axis * 0.55, 0.035, 0.6) * 0.08;
    fl += vec3(0.95, 0.80, 0.55) * disc(uv, u_sun + axis * 1.25, 0.065, 0.8) * 0.055;
    fl += vec3(0.60, 1.00, 0.75) * disc(uv, u_sun + axis * 1.55, 0.020, 0.5) * 0.09;
    fl += vec3(0.80, 0.70, 1.00) * disc(uv, u_sun + axis * 1.90, 0.110, 0.9) * 0.035;
    // thin halo ring centred on the sun
    float ring = smoothstep(0.012, 0.0, abs(r - 0.32)) * 0.025;
    fl += vec3(0.9, 0.85, 1.0) * ring;
    col = 1.0 - (1.0 - col) * (1.0 - clamp(fl * f, 0.0, 1.0));
  }
  out_FragColor = vec4(col, base.a);
}`;

// ------------------------------------------------------------------------------------ DOF
// half-res prefilter: colour + signed circle of confusion (alpha: 0.5 = in focus, < near, > far)
export const DOF_PRE = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform float u_focus;     // focus distance (view depth, m)
uniform float u_range;     // depth band around the focus kept fully sharp (m)
in vec2 v_textureCoordinates;
${COMMON}
// thin-lens CoC ~ (z - f) / z (1 = full blur at infinity), with a sharp band around the subject
float coc(float z) {
  float dz = z - u_focus;
  float s = sign(dz) * max(abs(dz) - u_range, 0.0);
  return clamp(s / max(u_focus + s, 1.0), -1.0, 1.0);
}
void main() {
  vec2 uv = v_textureCoordinates;
  vec2 t = 0.5 / vec2(textureSize(depthTexture, 0));
  float c0 = coc(aero_eyeZ(texture(depthTexture, uv + vec2(-t.x, -t.y)).r));
  float c1 = coc(aero_eyeZ(texture(depthTexture, uv + vec2(t.x, -t.y)).r));
  float c2 = coc(aero_eyeZ(texture(depthTexture, uv + vec2(-t.x, t.y)).r));
  float c3 = coc(aero_eyeZ(texture(depthTexture, uv + vec2(t.x, t.y)).r));
  // the nearest / sharpest of the 4 wins: a block touching the subject never spreads it
  float c = min(min(c0, c1), min(c2, c3));
  out_FragColor = vec4(texture(colorTexture, uv).rgb, c * 0.5 + 0.5);
}`;

// half-res gather: golden-angle disc, samples only spread as far as their own CoC (scatter-as-gather)
export const DOF_BLUR = `
uniform sampler2D colorTexture;
uniform int u_taps;
uniform float u_maxPx;     // max CoC radius in half-res pixels
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  vec2 px = 1.0 / vec2(textureSize(colorTexture, 0));
  vec4 c0 = texture(colorTexture, uv);
  float coc0 = (c0.a * 2.0 - 1.0) * u_maxPx;
  vec3 sum = c0.rgb;
  float wsum = 1.0;
  float rot = aero_ign(gl_FragCoord.xy) * 6.2831853;
  for (int i = 0; i < u_taps; i++) {
    float fi = float(i);
    float r = sqrt((fi + 0.5) / float(u_taps)) * u_maxPx;
    float a = fi * 2.39996 + rot;
    vec4 s = texture(colorTexture, uv + vec2(cos(a), sin(a)) * r * px);
    float cs = (s.a * 2.0 - 1.0) * u_maxPx;
    // a sample contributes when its own blur disc reaches this pixel (scatter-as-gather); a farther
    // sample never spreads further than this pixel's own blur (the sharp subject stays clean)
    float reach = cs < 0.0 ? -cs : (coc0 >= 0.0 && cs > coc0 ? coc0 : cs);
    float w = clamp(reach - r + 1.0, 0.0, 1.0);
    sum += s.rgb * w;
    wsum += w;
  }
  out_FragColor = vec4(sum / wsum, c0.a);
}`;

export const DOF_MIX = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_blur;
uniform float u_focus;
uniform float u_range;
uniform float u_maxPx;     // full-res pixels
uniform float u_strength;
uniform vec3 u_subject;    // subject on screen: uv, radius (vertical uv); z <= 0 = none
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 base = texture(colorTexture, uv);
  if (u_strength <= 0.001) { out_FragColor = base; return; }
  float z = aero_eyeZ(texture(depthTexture, uv).r);
  float dz = z - u_focus;
  float s = sign(dz) * max(abs(dz) - u_range, 0.0);
  float cocPx = abs(clamp(s / max(u_focus + s, 1.0), -1.0, 1.0)) * u_maxPx;
  vec3 b = texture(u_blur, uv).rgb;
  float k = smoothstep(0.5, 2.0, cocPx) * u_strength;
  // the subject's neighbourhood stays sharp (its label / callout has no depth of its own and would
  // otherwise blur with the ground behind it); the lens falls off smoothly around it
  if (u_subject.z > 0.0) {
    float ds = length((uv - u_subject.xy) * vec2(czm_viewport.z / czm_viewport.w, 1.0));
    k *= smoothstep(u_subject.z * 1.4, u_subject.z * 2.8 + 0.12, ds);
  }
  out_FragColor = vec4(mix(base.rgb, b, k), base.a);
}`;

// ------------------------------------------------------------------------------------ motion blur
// camera-motion blur from a reprojection of the previous frame's view-projection. Pixels of the
// tracked aircraft (screen disc + depth band) have zero velocity and are never gathered.
export const MOTION = `
uniform sampler2D colorTexture;
uniform int u_taps;
uniform sampler2D depthTexture;
uniform mat4 u_reproj;     // previous clip <- current eye
uniform float u_scale;     // shutter fraction / frame-time correction
uniform float u_maxUv;     // max blur length (uv)
uniform float u_strength;
uniform vec3 u_target;     // tracked aircraft: uv.xy, view depth (m); z <= 0 = none
uniform float u_targetR;   // its radius: uv (vertical) and m
uniform float u_targetM;
uniform float u_debug;     // 1 = show blur length (red, 10 px = full) and the tracked-subject mask (blue)
in vec2 v_textureCoordinates;
${COMMON}
bool isTarget(vec2 uv, float z) {
  if (u_target.z <= 0.0) return false;
  vec2 d = (uv - u_target.xy) * vec2(czm_viewport.z / czm_viewport.w, 1.0);
  return dot(d, d) < u_targetR * u_targetR && abs(z - u_target.z) < u_targetM;
}
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 base = texture(colorTexture, uv);
  if (u_strength <= 0.001) { out_FragColor = base; return; }
  float raw = texture(depthTexture, uv).r;
  float z = aero_eyeZ(raw);
  if (isTarget(uv, z)) { out_FragColor = u_debug > 0.5 ? vec4(base.rgb * 0.3 + vec3(0.0, 0.0, 0.7), 1.0) : base; return; }
  vec3 ray = aero_ray(uv);
  vec4 prev = aero_sky(raw) ? u_reproj * vec4(ray, 0.0) : u_reproj * vec4(ray * z, 1.0);
  if (prev.w <= 1e-6) { out_FragColor = base; return; }
  vec2 puv = prev.xy / prev.w * 0.5 + 0.5;
  vec2 v = (uv - puv) * u_scale * u_strength;
  // the subject's neighbourhood (its label / callout, which has no depth of its own) stays still
  if (u_target.z > 0.0) {
    vec2 dt = (uv - u_target.xy) * vec2(czm_viewport.z / czm_viewport.w, 1.0);
    v *= smoothstep(u_targetR * 1.3, u_targetR * 2.8 + 0.05, length(dt));
  }
  float len = length(v);
  if (len > u_maxUv) v *= u_maxUv / len;
  vec2 px = 1.0 / vec2(textureSize(colorTexture, 0));
  if (u_debug > 0.5) { out_FragColor = vec4(base.rgb * 0.3 + vec3(clamp(length(v / px) / 10.0, 0.0, 1.0) * 0.7, 0.0, 0.0), 1.0); return; }
  if (length(v / px) < 0.5) { out_FragColor = base; return; }
  float j = aero_ign(gl_FragCoord.xy) - 0.5;
  vec3 sum = base.rgb;
  float wsum = 1.0;
  for (int i = 0; i < u_taps; i++) {
    float t = (float(i) + 0.5 + j) / float(u_taps) - 0.5;
    vec2 q = clamp(uv + v * t, px, 1.0 - px);
    float zq = aero_eyeZ(texture(depthTexture, q).r);
    if (isTarget(q, zq)) continue;
    sum += texture(colorTexture, q).rgb;
    wsum += 1.0;
  }
  out_FragColor = vec4(sum / wsum, base.a);
}`;

// ------------------------------------------------------------------------------------ colour grade
export const GRADE = `
uniform sampler2D colorTexture;
uniform float u_strength;
uniform float u_night;     // 0 day .. 1 night
uniform float u_golden;    // 0 .. 1 golden hour
uniform float u_contrast;
uniform float u_sat;
uniform float u_vignette;
in vec2 v_textureCoordinates;
${COMMON}
void main() {
  vec2 uv = v_textureCoordinates;
  vec4 base = texture(colorTexture, uv);
  vec3 c = base.rgb;
  if (u_strength > 0.001) {
    vec3 g = c;
    float l = aero_lum(g);
    // white balance: warm golden hour (mostly highlights), cool night (mostly shadows)
    // (the sky / light already carry the time of day: this only nudges the white balance)
    vec3 warm = mix(vec3(1.0), vec3(1.045, 1.0, 0.925), u_golden * (0.45 + 0.55 * smoothstep(0.1, 0.8, l)));
    vec3 cool = mix(vec3(1.0), vec3(0.93, 0.98, 1.07), u_night * (1.0 - 0.6 * smoothstep(0.3, 0.9, l)));
    g *= warm * cool;
    // gentle filmic contrast around mid grey + saturation
    g = clamp(g, 0.0, 1.0);
    vec3 sc = g * g * (3.0 - 2.0 * g);
    g = mix(g, sc, u_contrast);
    float l2 = aero_lum(g);
    g = mix(vec3(l2), g, u_sat);
    // vignette (drone cam)
    vec2 d = uv - 0.5;
    float v = smoothstep(0.35, 0.95, length(d * vec2(czm_viewport.z / czm_viewport.w, 1.0) * 0.9));
    g *= 1.0 - u_vignette * v;
    c = mix(c, g, u_strength);
  }
  // blue-noise-ish dither: no 8-bit banding in skies and fog gradients
  float n = aero_ign(gl_FragCoord.xy + fract(czm_frameNumber * 0.618) * 64.0) + aero_ign(gl_FragCoord.yx + 31.0) - 1.0;
  c += n / 255.0;
  out_FragColor = vec4(c, base.a);
}`;

// ------------------------------------------------------------------------------------ tonemapping
// Khronos PBR Neutral's hue-preserving highlight shoulder without its toe offset: below ~0.76
// linear the image is untouched (the globe, labels and icons look exactly as in LDR, nothing gets
// the toe's darker / more saturated shadows); above it highlights roll off smoothly to white
// instead of clipping. `exposure` is driven per frame (day / night).
export const TONEMAP = `
uniform sampler2D colorTexture;
uniform float exposure;
in vec2 v_textureCoordinates;
vec3 aero_neutral(vec3 c) {
  const float start = 0.76;
  const float desat = 0.15;
  float peak = max(c.r, max(c.g, c.b));
  if (peak < start) return c;
  const float d = 1.0 - start;
  float np = 1.0 - d * d / (peak + d - start);
  c *= np / peak;
  float g = 1.0 - 1.0 / (desat * (peak - np) + 1.0);
  return mix(c, vec3(np), g);
}
void main() {
  vec4 f = texture(colorTexture, v_textureCoordinates);
  vec3 c = aero_neutral(max(f.rgb, vec3(0.0)) * exposure);
  out_FragColor = vec4(czm_inverseGamma(c), f.a);
}`;
