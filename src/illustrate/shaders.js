// GLSL for the "illustrated" look (Tiny-SFO style): ink outlines from depth / normal / height
// discontinuities, gentle contact AO and a mild "paper" colour grade.
//
// Pass 1 (illus_geom): per pixel eye-space normal (reconstructed from the depth buffer) + height
//   above the ellipsoid (the globe has no terrain: anything at h ~ 0 is satellite imagery).
// Pass 2 (illus_ink): edge detection on that buffer + linear depth, AO, grade, composite.

// shared: linear view depth + eye-space position from the scene depth texture
const COMMON = `
float il_linZ(float raw) {
#ifdef LOG_DEPTH
  float near = czm_currentFrustum.x;
  return exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + near;
#else
  float near = czm_currentFrustum.x, far = czm_currentFrustum.y;
  float ndcZ = raw * 2.0 - 1.0;
  return 2.0 * near * far / (far + near - ndcZ * (far - near));
#endif
}
// eye-space position for texture coordinate uv at linear (positive) view depth z
vec3 il_eye(vec2 uv, float z) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3((ndc.x + czm_projection[2][0]) * z / czm_projection[0][0],
              (ndc.y + czm_projection[2][1]) * z / czm_projection[1][1], -z);
}
`;

export const GEOM_FS = `
uniform sampler2D depthTexture;
uniform vec3 u_c;     // ellipsoid point below the camera, eye coords
uniform vec3 u_u;     // local up there, eye coords
uniform float u_R;    // local earth radius
uniform float u_maxZ; // beyond this nothing is drawn (cheap early-out)
in vec2 v_textureCoordinates;
${COMMON}
vec3 P(vec2 uv, out bool sky) {
  float raw = texture(depthTexture, uv).r;
  sky = raw >= 1.0;
  return il_eye(uv, sky ? 1e9 : il_linZ(raw));
}
void main() {
  vec2 uv = v_textureCoordinates;
  vec2 px = 1.0 / czm_viewport.zw;
  bool sk;
  vec3 pc = P(uv, sk);
  if (sk || -pc.z > u_maxZ) { out_FragColor = vec4(0.5, 0.5, 1.0, 0.0); return; }
  bool s1, s2, s3, s4;
  vec3 pl = P(uv - vec2(px.x, 0.0), s1), pr = P(uv + vec2(px.x, 0.0), s2);
  vec3 pd = P(uv - vec2(0.0, px.y), s3), pu = P(uv + vec2(0.0, px.y), s4);
  // the shorter tangent is more likely on the same surface (no smearing across silhouettes)
  vec3 dx0 = pc - pl, dx1 = pr - pc, dy0 = pc - pd, dy1 = pu - pc;
  vec3 dx = (s1 || (!s2 && dot(dx1, dx1) < dot(dx0, dx0))) ? dx1 : dx0;
  vec3 dy = (s3 || (!s4 && dot(dy1, dy1) < dot(dy0, dy0))) ? dy1 : dy0;
  vec3 n = normalize(cross(dx, dy));
  if (dot(n, pc) > 0.0) n = -n; // face the camera
  // height above a sphere tangent at u_c (curvature corrected; < 1 cm error within 8 km)
  vec3 d = pc - u_c;
  float up = dot(d, u_u);
  float h = up + (dot(d, d) - up * up) / (2.0 * u_R);
  out_FragColor = vec4(n * 0.5 + 0.5, clamp(h / 2.55, 0.0, 1.0) * 0.996 + 0.004); // a = 0 is reserved for "no data"
}
`;

export const INK_FS = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_geom;
uniform float u_strength;   // 0..1 global fade
uniform float u_width;      // line width in CSS px
uniform float u_fadeNear;   // outlines start fading (m, view depth)
uniform float u_fadeFar;    // .. and are gone here
uniform float u_night;      // 0 day .. 1 night
uniform float u_ink;        // ink darkness (0 = colour, 1 = black)
uniform float u_inkAlpha;   // ink opacity
uniform float u_silLo, u_silHi;   // silhouette thresholds (relative 1/z Laplacian)
uniform float u_gapLo;            // min depth gap (m) for a silhouette
uniform float u_nrmLo, u_nrmHi;   // crease thresholds (1 - cos angle)
uniform float u_pave;       // pavement-edge strength
uniform float u_ao;         // AO intensity
uniform float u_aoRadius;   // AO radius (m)
uniform float u_grade;      // paper grade amount
uniform vec3 u_nightInk;    // night edge highlight colour
uniform vec3 u_up;          // local up, eye coords
uniform float u_coarse;     // ink reduction when a pixel covers several metres
uniform float u_debug;      // 1 edges, 2 normals, 3 height, 4 AO
in vec2 v_textureCoordinates;
${COMMON}

vec3 grade(vec3 c, float k) {
  if (k <= 0.0) return c;
  vec3 g = c;
  g *= vec3(1.035, 1.0, 0.955);                       // slightly warm white balance
  g = vec3(0.045, 0.04, 0.035) + g * 0.955;            // lifted (warm) shadows
  float l = dot(g, vec3(0.299, 0.587, 0.114));
  g = mix(vec3(l), g, 1.1);                            // clean saturation
  g = mix(g, smoothstep(0.0, 1.0, g), 0.18);           // soft S: crisp mids, gentle ends
  return mix(c, clamp(g, 0.0, 1.0), k);
}

float hOf(vec4 g) { return (g.a - 0.004) / 0.996 * 2.55; }

// edge terms for one ring of 8 taps at radius r px: x = silhouette, y = crease, z = pavement step,
// w = fraction of taps that are clearly farther away (1 = a tiny isolated object)
vec4 ring(vec2 uv, vec2 px, float r, float zc, vec3 nc, float hc, float wallC) {
  vec2 offs[8];
  offs[0] = vec2(r, 0.0);  offs[1] = vec2(-r, 0.0);
  offs[2] = vec2(0.0, r);  offs[3] = vec2(0.0, -r);
  float d = max(1.0, floor(r * 0.75 + 0.5));
  offs[4] = vec2(d, d);  offs[5] = vec2(-d, -d);
  offs[6] = vec2(d, -d); offs[7] = vec2(-d, d);
  float iz[8], dn[8], tl[8];
  float pave = 0.0;
  for (int i = 0; i < 8; i++) {
    vec2 q = uv + offs[i] * px;
    float rq = texture(depthTexture, q).r;
    iz[i] = rq >= 1.0 ? 0.0 : zc / il_linZ(rq);            // zc / z_i  (0 = sky)
    dn[i] = 0.0; tl[i] = 0.0;
    vec4 gq = texture(u_geom, q);
    if (gq.a > 0.0 && rq < 1.0) {
      vec3 nq = gq.rgb * 2.0 - 1.0;
      float hq = hOf(gq);
      // creases across big depth jumps belong to the silhouette term
      float cont = 1.0 - smoothstep(0.02, 0.06, abs(1.0 - iz[i]));
      dn[i] = (1.0 - dot(nc, nq)) * cont;
      tl[i] = smoothstep(1.7, 2.3, max(hc, hq));
      // pavement edges: this pixel is a raised flat layer, the neighbour lower ground / pavement
      float dh = hc - hq;
      float layer = (1.0 - smoothstep(1.08, 1.12, hc)) * (1.0 - smoothstep(0.6, 0.64, hq))
                  * (1.0 - step(0.62, hc) * (1.0 - step(0.9, hc)));       // never the painted marking layers
      float outer = hq < 0.05 ? 1.0 : 0.55;                                // pavement/grass edge strongest
      pave = max(pave, smoothstep(0.05, 0.09, dh) * layer * cont * outer * smoothstep(0.9, 0.97, dot(nc, nq)));
    }
  }
  float sil = 0.0, crease = 0.0, far = 0.0;
  for (int i = 0; i < 8; i++) far += step(u_silHi, 1.0 - iz[i]);
  for (int k = 0; k < 4; k++) {
    int a = 2 * k, b = 2 * k + 1;
    // 1/z is affine on planes: L ~ 0 there, -L > 0 on the near side of a silhouette. Gate by the
    // depth gap in metres so thin raised layers (markings ~0.6 m above the apron) stay clean.
    float gap = zc * max(iz[a] > 0.0 ? 1.0 / iz[a] - 1.0 : 1e3, iz[b] > 0.0 ? 1.0 / iz[b] - 1.0 : 1e3);
    sil = max(sil, -(iz[a] + iz[b] - 2.0) * smoothstep(u_gapLo, u_gapLo * 2.0, gap));
    // crease: anything above ~2 m (roof edges, wall corners, aircraft), or a wall pixel whose
    // normal is consistent on the other side (wall bases; rejects 1-px strips with noisy normals)
    float ca = dn[a] * max(tl[a], wallC * (1.0 - smoothstep(0.03, 0.08, dn[b])));
    float cb = dn[b] * max(tl[b], wallC * (1.0 - smoothstep(0.03, 0.08, dn[a])));
    crease = max(crease, max(ca, cb));
  }
  return vec4(smoothstep(u_silLo, u_silHi, sil), smoothstep(u_nrmLo, u_nrmHi, crease), pave, far / 8.0);
}

void main() {
  vec2 uv = v_textureCoordinates;
  vec4 col = texture(colorTexture, uv);
  float gradeK = u_grade * u_strength * (1.0 - 0.75 * u_night);
  float raw = texture(depthTexture, uv).r;
  if (u_strength <= 0.001 || raw >= 1.0) { out_FragColor = vec4(grade(col.rgb, gradeK), col.a); return; }
  float zc = il_linZ(raw);
  float fade = 1.0 - smoothstep(u_fadeNear, u_fadeFar, zc);
  if (fade <= 0.0) { out_FragColor = vec4(grade(col.rgb, gradeK), col.a); return; }

  vec4 gc = texture(u_geom, uv);
  vec3 nc = gc.rgb * 2.0 - 1.0;
  float hc = hOf(gc);
  vec2 px = 1.0 / czm_viewport.zw;
  // line width: a full-strength ring at r0 px plus a partial ring at r0 + 1 (soft ~fractional width)
  float wpx = max(1.0, u_width * czm_pixelRatio);
  float r0 = floor(wpx);
  float wOuter = clamp(wpx - r0, 0.0, 1.0);
  float wallC = (1.0 - smoothstep(0.3, 0.5, abs(dot(nc, u_up)))) * smoothstep(0.15, 0.3, hc); // steep, off the ground
  vec4 e = ring(uv, px, r0, zc, nc, hc, wallC);
  if (wOuter > 0.05) e.xyz = max(e.xyz, ring(uv, px, r0 + 1.0, zc, nc, hc, wallC).xyz * wOuter);
  float eSil = e.x, eCrease = e.y, pave = e.z;
  float geomMask = smoothstep(0.05, 0.085, hc);               // never ink the imagery (h ~ 0)
  float edge = max(max(eSil, eCrease), pave * u_pave) * geomMask;
  // keep small things readable: objects only a few pixels across (cars, rooftop units seen from
  // far) would turn into ink blobs -> lighter ink when isolated and when pixels get coarse
  float mpp = zc * 2.0 / (czm_projection[1][1] * czm_viewport.w);   // metres per pixel
  edge *= 1.0 - 0.55 * smoothstep(0.6, 0.9, e.w);
  edge *= 1.0 - u_coarse * smoothstep(0.5, 2.5, mpp / czm_pixelRatio);
  edge *= fade * u_strength;

  vec3 c = col.rgb;

  // gentle contact AO (8 fixed taps, radius ~u_aoRadius metres in screen space)
  if (u_ao > 0.0) {
    vec3 pc = il_eye(uv, zc);
    float rp = clamp(u_aoRadius / mpp, 2.0, 28.0);
    float rw = rp * mpp;
    float occ = 0.0;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.785398 + 0.3;
      float rr = (i % 2 == 0) ? rp : rp * 0.55;
      vec2 q = uv + floor(vec2(cos(a), sin(a)) * rr + 0.5) * px;
      float rq = texture(depthTexture, q).r;
      if (rq >= 1.0) continue;
      vec3 v = il_eye(q, il_linZ(rq)) - pc;
      float dl = length(v);
      occ += max(0.0, dot(nc, v / max(dl, 1e-4)) - 0.2) * (1.0 - smoothstep(rw * 0.7, rw * 1.8, dl));
    }
    float ao = 1.0 - u_ao * clamp(occ / 8.0 * 1.6, 0.0, 1.0);
    c *= mix(1.0, ao, fade * u_strength * (1.0 - 0.6 * u_night));
  }

  c = grade(c, gradeK);

  // day: darkened local colour (ink); night: faint warm highlight so edges read on dark buildings
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  vec3 inkDay = mix(c, mix(vec3(l), c, 1.25), 0.5) * (1.0 - u_ink) + vec3(0.012, 0.012, 0.022);
  vec3 inkNight = c * 1.15 + u_nightInk;                    // additive: a faint warm rim light
  // dark materials (glass, dark facades) get a faint light rim instead: dark ink would vanish there
  float dark = (1.0 - smoothstep(0.1, 0.26, l)) * 0.5;
  vec3 ink = mix(inkDay, inkNight, max(u_night, dark));
  float a = edge * u_inkAlpha * mix(1.0, 0.6, u_night);
  if (u_debug > 0.5) {
    if (u_debug < 1.5) { float m = geomMask * fade; out_FragColor = vec4(clamp(vec3(1.0) - m * (eSil * vec3(0.0, 1.0, 1.0) + eCrease * vec3(1.0, 0.0, 1.0) + pave * u_pave * vec3(1.0, 1.0, 0.0)), 0.0, 1.0), 1.0); }
    else if (u_debug < 2.5) out_FragColor = vec4(gc.rgb, 1.0);
    else if (u_debug < 3.5) out_FragColor = vec4(vec3(fract(hc), clamp(hc / 2.5, 0.0, 1.0), geomMask), 1.0);
    else out_FragColor = vec4(c, 1.0);
    return;
  }
  out_FragColor = vec4(mix(c, ink, clamp(a, 0.0, 1.0)), col.a);
}
`;
