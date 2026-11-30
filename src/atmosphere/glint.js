// Sun glint on the oceans, seen from orbit: post-process stage "aero-15-glint".
//
// The imagery globe has no water mask (no Cesium ocean specular), so water is recognised by its
// colour (deep, dark blue imagery; white clouds, land and the night side are left alone) and the
// sea-surface normal comes from an analytic ray / ellipsoid hit. The glint lobe is a Cox-Munk style
// slope distribution (wind-roughened sea) times Fresnel, so it is a broad, soft hot spot that slides
// over the oceans with the sun. Only active from high altitude (the stage is disabled below ~250 km:
// enabling a stage is a flag, its program stays cached).
import * as Cesium from "cesium";

export const STAGE_NAME = "aero-15-glint";

const FS = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec4 u_glint; // x strength, y slope variance (sigma^2), z land rejection, w unused
in vec2 v_textureCoordinates;

void main()
{
    vec4 c = texture(colorTexture, v_textureCoordinates);
    out_FragColor = c;
    if (u_glint.x <= 0.0) return;
    float depth = czm_readDepth(depthTexture, v_textureCoordinates);
    if (depth >= 1.0) return;

    // view ray (world) through this pixel and its hit with the ellipsoid
    vec2 ndc = v_textureCoordinates * 2.0 - 1.0;
    vec4 eye = czm_inverseProjection * vec4(ndc, 1.0, 1.0);
    vec3 dirWC = normalize(czm_inverseViewRotation * (eye.xyz / eye.w));
    vec3 inv = czm_ellipsoidInverseRadii;
    vec3 o = czm_viewerPositionWC * inv;
    vec3 d = dirWC * inv;
    float a = dot(d, d), b = dot(o, d), cc = dot(o, o) - 1.0;
    float disc = b * b - a * cc;
    if (disc <= 0.0) return;
    float t = (-b - sqrt(disc)) / a;
    if (t <= 0.0) return;
    vec3 p = czm_viewerPositionWC + dirWC * t;
    vec3 n = normalize(p * inv * inv);
    vec3 L = czm_sunDirectionWC;
    vec3 V = -dirWC;
    float nl = dot(n, L), nv = dot(n, V);
    if (nl <= 0.0 || nv <= 0.0) return;
    vec3 H = normalize(L + V);
    float nh = max(dot(n, H), 1e-3);
    float t2 = (1.0 - nh * nh) / (nh * nh);
    float s2 = u_glint.y;
    float lobe = exp(-t2 / s2) / (3.14159 * s2 * nh * nh * nh * nh);
    float vh = clamp(dot(V, H), 0.0, 1.0);
    float F = 0.02 + 0.98 * pow(1.0 - vh, 5.0);
    float g = lobe * F * nl / (4.0 * nl * nv + 0.05);

    // water: dark and blue (Esri ocean); land, clouds, ice and haze are rejected
    float lum = dot(c.rgb, vec3(0.299, 0.587, 0.114));
    float blue = c.b - max(c.r, c.g * 0.9);
    float water = smoothstep(0.0, 0.08, blue) * (1.0 - smoothstep(0.38, 0.6, lum)) * smoothstep(0.02, 0.08, c.b);
    // the sun is reddened near the terminator
    vec3 sunCol = mix(vec3(1.0, 0.55, 0.3), vec3(1.0, 0.96, 0.88), smoothstep(0.0, 0.25, nl));
    c.rgb += sunCol * (g * water * u_glint.x);
    out_FragColor = vec4(c.rgb, c.a);
}
`;

export class OceanGlint {
  constructor(scene) {
    this.scene = scene;
    this.u = new Cesium.Cartesian4(0, 0.032, 0, 0);
    this.stage = null;
    try {
      this.stage = new Cesium.PostProcessStage({ name: STAGE_NAME, fragmentShader: FS, uniforms: { u_glint: () => this.u } });
      scene.postProcessStages.add(this.stage);
    } catch (e) { console.warn("[atmosphere] ocean glint unavailable:", e.message); }
  }

  /** per frame: camH (m) */
  update(camH) {
    if (!this.stage) return;
    const k = Cesium.Math.clamp((camH - 250000) / 1250000, 0, 1);
    this.u.x = 11 * k * k * (3 - 2 * k);
    const on = this.u.x > 0.001;
    if (this.stage.enabled !== on) this.stage.enabled = on;
  }
}
