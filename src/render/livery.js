// Airline liveries for every 3D aircraft model (procedural fleet + web models), painted at runtime by
// a CustomShader from geometry masks in model coordinates (fsInput.attributes.positionMC):
//   fuselage   crown / belly split + up to 2 cheatlines (by height y/R), tail-colour sweep onto the
//              rear fuselage, titles sampled from a shared canvas atlas on both sides (mirror-correct)
//   fin        motif in normalised fin space (s along the chord, h root -> tip)
//   engines    procedural: part id; web: cylinders measured per model (liveryModels.js) + metal inlet lip
//   wings      original material, wingtips/winglets painted; horizontal stabiliser in u_stab
// Paint replaces the base colour only (lighting/PBR keeps working); textured web models keep their
// dark, unsaturated texels (baked windows, doors, cockpit) and flat-material ones their glass.
// Also: subtle fresnel rim light (u_rim) on every model so aircraft separate from the ground.
import * as Cesium from "cesium";
import { schemeFor, hexToRgb, LIVERY_CODES, LIVERIES, MOTIF } from "./liveryData.js";
import { WEB_MASKS, estimateMask } from "./liveryModels.js";

const { Cartesian2, Cartesian3, Cartesian4 } = Cesium;

// ------------------------------------------------------------------ colours
const s2l = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linCache = new Map();
function lin(hex) {
  let v = linCache.get(hex);
  if (!v) { const [r, g, b] = hexToRgb(hex); v = new Cartesian3(s2l(r), s2l(g), s2l(b)); linCache.set(hex, v); }
  return v;
}

// ------------------------------------------------------------------ title atlas
const SLOT_W = 512, SLOT_H = 40, COLS = 4, ATLAS = 2048;
const ROWS = Math.floor(ATLAS / SLOT_H);
const SLOT_ASPECT = SLOT_W / SLOT_H;
const FONTS = {
  sans: px => `700 ${px}px "Helvetica Neue", Helvetica, Arial, sans-serif`,
  wide: px => `900 ${px}px "Arial Black", "Helvetica Neue", Arial, sans-serif`,
  serif: px => `700 ${px}px Georgia, "Times New Roman", serif`,
  italic: px => `italic 800 ${px}px "Helvetica Neue", Arial, sans-serif`,
  thin: px => `400 ${px}px "Segoe UI", "Helvetica Neue", Arial, sans-serif`,
  round: px => `700 ${px}px "Trebuchet MS", Verdana, sans-serif`,
};
let atlas = null; // { canvas, slots: Map(code -> [u0, v0, u1, v1]) }

function drawTitle(g, text, color, font, x, y, w, h, spacing = 0) {
  let px = Math.round(h * 0.74);
  g.font = font(px);
  if ("letterSpacing" in g) g.letterSpacing = `${spacing}px`;
  const mw = g.measureText(text).width;
  if (mw > w) { px = Math.max(10, Math.floor(px * w / mw)); g.font = font(px); }
  g.fillStyle = color;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(text, x + w / 2, y + h / 2 + px * 0.04);
  if ("letterSpacing" in g) g.letterSpacing = "0px";
}

function getAtlas() {
  if (atlas || typeof document === "undefined") return atlas;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = ATLAS;
  const g = canvas.getContext("2d");
  const slots = new Map();
  let i = 0;
  for (const code of LIVERY_CODES) {
    const L = LIVERIES[code];
    if (!L.n || i >= COLS * ROWS) continue;
    const col = i % COLS, row = Math.floor(i / COLS);
    const x = col * SLOT_W, y = row * SLOT_H;
    drawTitle(g, L.n, L.nc || "#0b2a5b", FONTS[L.nf] || FONTS.sans, x + 6, y + 3, SLOT_W - 12, SLOT_H - 6, L.nf === "thin" ? 3 : 0);
    // texture is uploaded with flipY: canvas row y -> v = 1 - y / ATLAS. Inset half a texel.
    slots.set(code, [(x + 0.5) / ATLAS, 1 - (y + SLOT_H - 0.5) / ATLAS, (x + SLOT_W - 0.5) / ATLAS, 1 - (y + 0.5) / ATLAS]);
    i++;
  }
  atlas = { canvas, slots };
  return atlas;
}

let titleTex = null;
function titleTexture(scene) {
  if (titleTex) return titleTex;
  const A = getAtlas();
  const context = scene?.context;
  if (!A || !context) return null;
  try {
    titleTex = new Cesium.Texture({ context, source: A.canvas, preMultiplyAlpha: true, flipY: true });
    titleTex.generateMipmap(Cesium.MipmapHint.NICEST);
    titleTex.sampler = new Cesium.Sampler({
      wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE, wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
      minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
      magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
      maximumAnisotropy: Math.min(8, context.maximumTextureFilterAnisotropy || 1),
    });
  } catch (e) {
    console.warn("livery title atlas unavailable", e);
    titleTex = null;
  }
  return titleTex;
}

// ------------------------------------------------------------------ shader
const COMMON = `
float lv_aa(float e, float x) { float w = max(fwidth(x) * 0.8, 1e-5); return smoothstep(e - w, e + w, x); }
float lv_band(float a, float b, float x) { return lv_aa(a, x) * (1.0 - lv_aa(b, x)); }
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
  return c;
}
vec3 lv_fus(vec3 p, vec4 title) {
  float yn = p.y / u_fus.x;
  vec3 c = mix(u_belly, u_crown, lv_aa(u_bands.x, yn));
  c = mix(c, u_c1, lv_band(u_bands.y, u_bands.z, yn));
  c = mix(c, u_c2, lv_band(u_bands2.x, u_bands2.y, yn));
  if (u_bands2.z > 0.0) {
    float zt = (p.z - u_fus.z) / (u_fus.w - u_fus.z);
    c = mix(c, u_tail, 1.0 - lv_aa(u_bands2.z, zt - 0.08 * yn));
  }
  float inT = step(u_tbox.y, u_tbox.x) * step(u_tbox.z, p.y) * step(p.y, u_tbox.w) * step(u_tbox.y, p.z) * step(p.z, u_tbox.x) * step(0.3 * u_fus.y, abs(p.x));
  if (inT > 0.5 && title.a > 0.003) c = mix(c, czm_srgbToLinear(title.rgb / title.a), title.a);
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
void lv_paint(inout czm_modelMaterial material, vec3 col) {
  material.diffuse = col;
  material.specular = vec3(0.06);
  material.roughness = 0.3;
}`;

function shaderText(procedural) {
  const head = `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
  vec3 p = fsInput.attributes.positionMC;
  float ax = abs(p.x);
  // shared title sample (outside any branch so mip selection stays valid)
  float tl = max(u_tbox.x - u_tbox.y, 0.01);
  float tu = p.x > 0.0 ? (u_tbox.x - p.z) / tl : (p.z - u_tbox.y) / tl;
  float tv = (p.y - u_tbox.z) / max(u_tbox.w - u_tbox.z, 0.01);
  vec4 title = texture(u_titles, vec2(mix(u_tuv.x, u_tuv.z, clamp(tu, 0.0, 1.0)), mix(u_tuv.y, u_tuv.w, clamp(tv, 0.0, 1.0))));
  // rim light: separates the airframe from the ground / sky
  vec3 V = normalize(-fsInput.attributes.positionEC);
  float fr = 1.0 - clamp(abs(dot(normalize(material.normalEC), V)), 0.0, 1.0);
  material.emissive += u_rim * (fr * fr * fr);
  float lip = 0.0;`;
  if (procedural) {
    return `${COMMON}${head}
  float part = fsInput.attributes.texCoord_0.x;
  float z = fsInput.attributes.texCoord_0.y;
  vec2 yx = fsInput.attributes.texCoord_1;
  if (abs(part - 1.0) < 0.5) {
    vec3 c = ax < u_fin2.z ? lv_tail(p) : u_stab;
    lv_paint(material, c);
    material.emissive += c * u_logo * 0.35;
  } else if (abs(part - 3.0) < 0.5) {
    lv_engine(p, u_eng0, u_engL.x, lip); lv_engine(p, u_eng1, u_engL.y, lip);
    lv_paint(material, lip > 0.5 ? vec3(0.55, 0.57, 0.6) : u_eng);
    if (lip > 0.5) { material.specular = vec3(0.5); material.roughness = 0.25; }
  } else if (abs(part - 2.0) < 0.5) {
    if (ax > u_wing.x) lv_paint(material, u_tip);
  } else if (abs(part - 5.0) < 0.5) {
    material.diffuse = vec3(0.015, 0.02, 0.03);
    material.specular = vec3(0.75);
    material.roughness = 0.06;
    material.emissive = vec3(0.04, 0.09, 0.07) * u_night;
  } else if (part < 0.5 || abs(part - 4.0) < 0.5) {
    lv_paint(material, lv_fus(p, title));
    if (part < 0.5) {
      float inBand = step(u_win.x, z) * step(z, u_win.y) * step(abs(yx.x - u_win.z), u_win.w) * step(u_winX, abs(yx.y));
      float f = fract(z / 0.53);
      float w = inBand * step(0.3, f) * step(f, 0.72);
      if (w > 0.5) {
        material.diffuse = vec3(0.025, 0.03, 0.045);
        material.specular = vec3(0.4);
        material.roughness = 0.1;
        material.emissive = vec3(1.0, 0.8, 0.52) * u_night * 0.85;
      }
    }
  }
}`;
  }
  return `${COMMON}${head}
  if (u_paint < 0.5) return;
  vec3 base = material.baseColor.rgb;
  float lum = dot(base, vec3(0.2126, 0.7152, 0.0722));
  float mx = max(base.r, max(base.g, base.b)), mn = min(base.r, min(base.g, base.b));
  float sat = (mx - mn) / max(mx, 1e-4);
  float winBand = step(u_win.x, p.z) * step(p.z, u_win.y) * step(abs(p.y - u_win.z), u_win.w * 1.8);
  bool keep = u_mode < 1.5 ? ((lum < 0.06 && sat < 0.6) || (winBand > 0.5 && lum < 0.04)) : (material.roughness < 0.32 || lum < 0.03);
  int region = 3;
  float eng = lv_engine(p, u_eng0, u_engL.x, lip) + lv_engine(p, u_eng1, u_engL.y, lip);
  if (eng > 0.5) region = 2;
  else if (ax < u_fin2.z && p.y > u_fin.x - 0.15 && p.z < u_fin.z + 0.5) region = 1;
  else if (ax < u_fus.y * 1.12 && p.y > -u_fus.x * 1.1) region = 0;
  else if (p.z < u_fin.z + 0.5) region = 4;
  if (u_paint > 1.5 && region != 1) return; // tail-only override (collection easter egg on GA models)
  if (region == 1) { vec3 c = lv_tail(p); lv_paint(material, c); material.emissive += c * u_logo * 0.35; }
  else if (region == 4) lv_paint(material, u_stab);
  else if (region == 2) {
    if (!keep) {
      lv_paint(material, lip > 0.5 ? vec3(0.55, 0.57, 0.6) : u_eng);
      if (lip > 0.5) { material.specular = vec3(0.5); material.roughness = 0.25; }
    }
  } else if (region == 0) {
    if (!keep) lv_paint(material, lv_fus(p, title));
    else {
      // baked windows / glass: glossy, warm cabin glow at night inside the window band
      float inBand = winBand;
      material.roughness = min(material.roughness, 0.15);
      material.specular = max(material.specular, vec3(0.25));
      material.emissive += vec3(1.0, 0.8, 0.52) * u_night * 0.85 * inBand;
    }
  } else if (ax > u_wing.x && !keep) lv_paint(material, u_tip);
}`;
}

const V3 = (x = 0, y = 0, z = 0) => ({ type: Cesium.UniformType.VEC3, value: new Cartesian3(x, y, z) });
const V4 = (a = 0, b = 0, c = 0, d = 0) => ({ type: Cesium.UniformType.VEC4, value: new Cartesian4(a, b, c, d) });
const F = v => ({ type: Cesium.UniformType.FLOAT, value: v });

/** Paint-mask geometry for a fleet entry (procedural: fleet.json "paint", web: liveryModels.js). */
export function maskFor(type, meta) {
  if (meta.web) return WEB_MASKS[type.slice(4)] || estimateMask(meta);
  if (meta.paint) return { ...meta.paint, mode: 0 };
  const R = (meta.radius || 20) * 0.075, L = meta.length;
  return { R, W: R, zt: -L / 2, zn: L / 2, fin: [R * 0.3, R * 3, -L * 0.3, -L * 0.42, -L * 0.47, -L * 0.5, 0.4], eng: [], mode: 0 };
}

/**
 * One CustomShader per pooled model instance (per-aircraft uniforms). The title atlas texture is
 * shared by every instance: the declared sampler uniform is redirected to the one GPU texture.
 */
export function createLiveryShader(scene, type, meta) {
  const mk = maskFor(type, meta);
  const procedural = !meta.web;
  const cab = meta.cabin || [0, 0, 0, 0, 99];
  const e0 = mk.eng[0] || [0, 0, 0, 0, 0], e1 = mk.eng[1] || [0, 0, 0, 0, 0];
  const tipLen = Math.max(1.0, meta.span * 0.04);
  const shader = new Cesium.CustomShader({
    uniforms: {
      u_tail: V3(0.8, 0.1, 0.1), u_accent: V3(0.5, 0.5, 0.5), u_tail3: V3(0.8, 0.1, 0.1),
      u_crown: V3(0.92, 0.93, 0.95), u_belly: V3(0.92, 0.93, 0.95), u_c1: V3(), u_c2: V3(),
      u_eng: V3(0.6, 0.62, 0.65), u_tip: V3(0.8, 0.1, 0.1), u_stab: V3(0.7, 0.72, 0.75),
      u_bands: V4(-9, 9, 9, 0), u_bands2: V4(9, 9, 0, 1), u_motif: F(0), u_paint: F(procedural ? 1 : 0), u_mode: F(mk.mode || 0),
      u_tbox: V4(0, 1, 0, 0), u_tuv: V4(0, 0, 0, 0),
      u_fus: V4(mk.R, mk.W, mk.zt, mk.zn), u_fin: V4(mk.fin[0], mk.fin[1], mk.fin[2], mk.fin[3]), u_fin2: V4(mk.fin[4], mk.fin[5], mk.fin[6], 0),
      u_eng0: V4(e0[0], e0[1], e0[2], e0[3]), u_eng1: V4(e1[0], e1[1], e1[2], e1[3]),
      u_engL: { type: Cesium.UniformType.VEC2, value: new Cartesian2(e0[4], e1[4]) },
      u_wing: { type: Cesium.UniformType.VEC2, value: new Cartesian2(meta.span / 2 - tipLen, 0) },
      u_win: V4(cab[0], cab[1], cab[2], cab[3]), u_winX: F(cab[4]),
      u_night: F(0), u_logo: F(0), u_rim: V3(),
      u_titles: { type: Cesium.UniformType.SAMPLER_2D, value: new Cesium.TextureUniform({ typedArray: new Uint8Array(4), width: 1, height: 1 }) },
    },
    lightingModel: Cesium.LightingModel.PBR,
    fragmentShaderText: shaderText(procedural),
  });
  shader.uniformMap.u_titles = () => titleTexture(scene) || shader._defaultTexture;
  shader._lv = { mask: mk, meta, procedural, ga: !!mk.ga };
  return shader;
}

function titleBox(mk, cab, ns, out) {
  if (!cab || cab[4] > 50 || cab[1] <= cab[0]) { out.x = 0; out.y = 1; out.z = 0; out.w = 0; return out; }
  const [z0, z1, yc, hh] = cab;
  const R = mk.R, cabLen = z1 - z0;
  let h = R * 0.42 * ns, len = h * SLOT_ASPECT;
  if (len > cabLen * 0.9) { len = cabLen * 0.9; h = len / SLOT_ASPECT; }
  const zF = z1 - cabLen * 0.02;
  let y0 = yc + hh + R * 0.06;
  if (y0 + h > R * 0.93) y0 = Math.max(-R * 0.25, R * 0.93 - h);
  out.x = zF; out.y = zF - len; out.z = y0; out.w = y0 + h;
  return out;
}

const sc4 = new Cartesian4();
/**
 * Paint a pooled model for an aircraft. `airline` = ICAO airline code (or ""), seed = registration/id.
 * Web GA models (light/heli/bizjet) keep their native look unless the operator is known.
 */
export function applyLivery(shader, airline, seed) {
  const lv = shader._lv;
  if (!lv.procedural && lv.ga && !airline) { shader.setUniform("u_paint", 0); lv.paintMode = 0; return; }
  const s = schemeFor(airline, seed);
  const set = (k, v) => shader.setUniform(k, v);
  set("u_paint", 1); lv.paintMode = 1;
  set("u_tail", lin(s.t)); set("u_accent", lin(s.t2)); set("u_tail3", lin(s.t3));
  set("u_crown", lin(s.f)); set("u_belly", lin(s.b));
  const c1 = s.c[0], c2 = s.c[1];
  set("u_c1", lin(c1 ? c1[0] : s.f)); set("u_c2", lin(c2 ? c2[0] : s.f));
  set("u_eng", lin(s.e)); set("u_tip", lin(s.wt)); set("u_stab", lin(s.st));
  sc4.x = s.by; sc4.y = c1 ? c1[1] : 9; sc4.z = c1 ? c1[2] : 9; sc4.w = 0; set("u_bands", sc4);
  sc4.x = c2 ? c2[1] : 9; sc4.y = c2 ? c2[2] : 9; sc4.z = s.aft || 0; sc4.w = s.mp; set("u_bands2", sc4);
  set("u_motif", s.m || 0);
  const slot = s.n && getAtlas()?.slots.get(s.code);
  if (slot) {
    sc4.x = slot[0]; sc4.y = slot[1]; sc4.z = slot[2]; sc4.w = slot[3]; set("u_tuv", sc4);
    set("u_tbox", titleBox(lv.mask, lv.meta.cabin, s.ns || 1, sc4));
  } else { sc4.x = 0; sc4.y = 1; sc4.z = 0; sc4.w = 0; set("u_tbox", sc4); }
}

/** m._shader for add-ons: setUniform pass-through; colour overrides on unpainted GA models paint the tail only. */
export function shaderHandle(shader) {
  return {
    setUniform(name, value) {
      shader.setUniform(name, value);
      if ((name === "u_tail" || name === "u_accent") && shader._lv && !shader._lv.paintMode) {
        shader.setUniform("u_paint", 2);
        if (name === "u_tail") shader.setUniform("u_motif", 0);
      }
    },
    get uniforms() { return shader.uniforms; },
  };
}

// ------------------------------------------------------------------ thumbnails
const thumbCache = new Map();
const SIL = {
  //        len  rad  finH  finRoot finTip sweep nose  engines        wingZ
  heavy: { r: 0.06, fin: 0.25, fr: 0.16, ft: 0.07, sw: 0.1, eng: [[0.47, 0.6]], hump: true },
  wide: { r: 0.058, fin: 0.24, fr: 0.16, ft: 0.07, sw: 0.09, eng: [[0.46, 0.75]] },
  narrow: { r: 0.06, fin: 0.23, fr: 0.16, ft: 0.07, sw: 0.09, eng: [[0.44, 0.7]] },
  regional: { r: 0.06, fin: 0.23, fr: 0.16, ft: 0.07, sw: 0.09, eng: [[0.44, 0.65]] },
  turboprop: { r: 0.058, fin: 0.21, fr: 0.16, ft: 0.09, sw: 0.07, prop: true, eng: [[0.42, 0.6]] },
  bizjet: { r: 0.06, fin: 0.24, fr: 0.14, ft: 0.08, sw: 0.1, rear: true, eng: [[0.78, 0.6]] },
  light: { r: 0.075, fin: 0.2, fr: 0.18, ft: 0.1, sw: 0.08, ga: true, eng: [] },
  heli: { r: 0.11, fin: 0.16, fr: 0.08, ft: 0.06, sw: 0.05, heli: true, eng: [] },
};

function tailRgbAt(s, sc, h, ch, finH) {
  const aa = (e, x) => (x > e ? 1 : 0);
  const band = (a, b, x) => aa(a, x) * (1 - aa(b, x));
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const T = hexToRgb(s.t), T2 = hexToRgb(s.t2), T3 = hexToRgb(s.t3), mp = s.mp;
  let c = T;
  switch (s.m) {
    case MOTIF.split: c = mix(T, T2, aa(mp, h + 0.8 * sc)); break;
    case MOTIF.stripe: { const q = h + 0.9 * sc; c = mix(c, T2, band(mp - 0.14, mp + 0.14, q)); c = mix(c, T3, band(mp + 0.19, mp + 0.29, q)); break; }
    case MOTIF.circle: { const r = Math.hypot((sc - 0.5) * ch, (h - 0.55) * finH) / finH; c = mix(c, T2, 1 - aa(mp, r)); c = mix(c, T3, 1 - aa(mp * 0.7, r)); break; }
    case MOTIF.gradient: c = mix(T, T2, h * h * (3 - 2 * h)); break;
    case MOTIF.bands: c = mix(c, T2, band(mp, mp + 0.2, h)); c = mix(c, T3, band(mp + 0.2, mp + 0.36, h)); break;
    case MOTIF.flag: { const q = sc * 1.15 + h * 0.5; c = mix(T2, T, aa(0.5, q)); c = mix(c, T3, aa(0.95, q)); break; }
  }
  return c;
}

/**
 * Small side-view livery thumbnail for the flight card: data URL (PNG, 320x128, transparent).
 * @param {string} airlineIcao ICAO airline code (unknown codes get a generated scheme; "" returns "")
 * @param {string} category aircraft category (heavy/wide/narrow/regional/turboprop/bizjet/light/heli)
 */
export function liveryThumb(airlineIcao, category = "narrow") {
  const key = `${airlineIcao || ""}|${category}`;
  if (thumbCache.has(key)) return thumbCache.get(key);
  if (typeof document === "undefined" || !airlineIcao) return ""; // no operator: caller shows its generic art
  const s = schemeFor(airlineIcao);
  const k = SIL[category] || SIL.narrow;
  const Wd = 320, Ht = 128, c = document.createElement("canvas");
  c.width = Wd; c.height = Ht;
  const g = c.getContext("2d");
  const x0 = 26, x1 = Wd - 18, L = x1 - x0; // nose at x0 (left), tail at x1
  const R = L * k.r, cy = Ht * 0.6;
  const yAt = yn => cy - yn * R;
  // ground shadow
  const sh = g.createRadialGradient(Wd / 2, cy + R * 2.3, 2, Wd / 2, cy + R * 2.3, L * 0.5);
  sh.addColorStop(0, "rgba(0,0,0,0.28)"); sh.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = sh; g.fillRect(0, cy + R, Wd, R * 3);
  // far wing + stabiliser slivers
  g.fillStyle = "#9aa1a9";
  g.beginPath(); g.moveTo(x0 + L * 0.36, cy + R * 0.35); g.lineTo(x0 + L * 0.6, cy + R * 0.15); g.lineTo(x0 + L * 0.66, cy + R * 0.3); g.lineTo(x0 + L * 0.42, cy + R * 0.6); g.fill();
  // fuselage path
  const fus = new Path2D();
  if (k.heli) {
    fus.ellipse(x0 + L * 0.3, cy, L * 0.26, R, 0, 0, Math.PI * 2);
    fus.rect(x0 + L * 0.5, cy - R * 0.55, L * 0.42, R * 0.4);
  } else {
    fus.moveTo(x0, cy + R * 0.15);
    fus.bezierCurveTo(x0, cy - R * 0.75, x0 + L * 0.05, cy - R, x0 + L * 0.12, cy - R * (k.hump ? 1.0 : 1));
    if (k.hump) { fus.bezierCurveTo(x0 + L * 0.16, cy - R * 1.7, x0 + L * 0.3, cy - R * 1.6, x0 + L * 0.36, cy - R); }
    fus.lineTo(x0 + L * 0.78, cy - R);
    fus.quadraticCurveTo(x0 + L * 0.93, cy - R * 0.95, x1, cy - R * 0.55);
    fus.lineTo(x1, cy - R * 0.25);
    fus.quadraticCurveTo(x0 + L * 0.86, cy + R * 0.6, x0 + L * 0.72, cy + R);
    fus.lineTo(x0 + L * 0.1, cy + R);
    fus.quadraticCurveTo(x0 + L * 0.02, cy + R, x0, cy + R * 0.15);
  }
  // fin
  const fr = L * k.fr, ft = L * k.ft, fh = L * k.fin, fsw = L * k.sw;
  const finRootTE = x1 - L * 0.005, finRootLE = finRootTE - fr;
  const fin = new Path2D();
  fin.moveTo(finRootLE, cy - R * 0.85);
  fin.lineTo(finRootLE + fsw + fr - ft - L * 0.04, cy - R - fh);
  fin.lineTo(finRootTE - L * 0.005 + (k.heli ? 0 : L * 0.002), cy - R - fh);
  fin.lineTo(finRootTE, cy - R * 0.5);
  fin.closePath();
  // fin motif painted per pixel in the same normalised space as the shader
  const bx0 = Math.floor(finRootLE - 2), bx1 = Math.ceil(finRootTE + 2), by0 = Math.floor(cy - R - fh - 2), by1 = Math.ceil(cy - R * 0.4);
  const fw = bx1 - bx0, fhp = by1 - by0;
  const tailImg = g.createImageData(fw, fhp);
  const leTip = finRootLE + fsw + fr - ft - L * 0.04, teTip = finRootTE - L * 0.005;
  for (let py = 0; py < fhp; py++) {
    const y = by0 + py, h = Math.min(1, Math.max(0, (cy - R * 0.85 - y) / (fh + R * 0.15)));
    const le = finRootLE + (leTip - finRootLE) * h, te = finRootTE + (teTip - finRootTE) * h, ch = Math.max(1, te - le);
    for (let px = 0; px < fw; px++) {
      const sc = (bx0 + px - le) / ch;
      const col = tailRgbAt(s, sc, h, ch, fh);
      const o = (py * fw + px) * 4;
      tailImg.data[o] = col[0] * 255; tailImg.data[o + 1] = col[1] * 255; tailImg.data[o + 2] = col[2] * 255; tailImg.data[o + 3] = 255;
    }
  }
  const tc = document.createElement("canvas"); tc.width = fw; tc.height = fhp;
  tc.getContext("2d").putImageData(tailImg, 0, 0);
  g.save(); g.clip(fin); g.drawImage(tc, bx0, by0); g.restore();
  g.strokeStyle = "rgba(10,16,24,0.55)"; g.lineWidth = 1; g.stroke(fin);
  // fuselage paint
  g.save(); g.clip(fus);
  g.fillStyle = s.f; g.fillRect(0, 0, Wd, Ht);
  g.fillStyle = s.b; g.fillRect(0, yAt(s.by), Wd, Ht);
  for (const [col, a, b] of s.c) { g.fillStyle = col; g.fillRect(0, yAt(b), Wd, yAt(a) - yAt(b)); }
  if (s.aft > 0) {
    g.fillStyle = s.t;
    const xa = x1 - L * s.aft;
    g.beginPath(); g.moveTo(xa - R * 0.1, cy + R * 2); g.lineTo(xa + R * 0.25, cy - R * 2); g.lineTo(Wd, cy - R * 2); g.lineTo(Wd, cy + R * 2); g.fill();
  }
  // windows + titles
  if (!k.heli && !k.ga) {
    g.fillStyle = "rgba(20,28,40,0.8)";
    for (let x = x0 + L * 0.2; x < x0 + L * 0.74; x += L * 0.018) g.fillRect(x, yAt(0.36), L * 0.007, R * 0.18);
  }
  g.fillStyle = "rgba(20,28,40,0.9)";
  g.beginPath(); g.moveTo(x0 + L * 0.03, cy - R * 0.25); g.lineTo(x0 + L * 0.075, cy - R * 0.55); g.lineTo(x0 + L * 0.085, cy - R * 0.25); g.fill();
  if (s.n) {
    const th = R * 0.62 * Math.min(1.4, s.ns || 1);
    drawTitle(g, s.n, s.nc, FONTS[s.nf] || FONTS.sans, x0 + L * 0.16, yAt(0.48) - th, L * 0.5, th);
  }
  // soft shading
  const sg = g.createLinearGradient(0, cy - R * 1.6, 0, cy + R);
  sg.addColorStop(0, "rgba(255,255,255,0.18)"); sg.addColorStop(0.45, "rgba(255,255,255,0)"); sg.addColorStop(1, "rgba(0,0,0,0.22)");
  g.fillStyle = sg; g.fillRect(0, 0, Wd, Ht);
  g.restore();
  g.strokeStyle = "rgba(10,16,24,0.6)"; g.lineWidth = 1.1; g.stroke(fus);
  // near wing, engines
  if (!k.heli) {
    g.fillStyle = "#c3c8ce";
    g.beginPath(); g.moveTo(x0 + L * 0.34, cy + R * 0.45); g.lineTo(x0 + L * 0.56, cy + R * 0.25); g.lineTo(x0 + L * 0.6, cy + R * 0.42); g.lineTo(x0 + L * 0.4, cy + R * 0.85); g.fill();
    g.strokeStyle = "rgba(10,16,24,0.45)"; g.stroke();
    g.fillStyle = s.wt; g.fillRect(x0 + L * 0.555, cy - R * 0.25, L * 0.02, R * 0.55);
  }
  for (const [ex, sz] of k.eng) {
    const er = R * sz, exP = x0 + L * ex, eyP = k.rear ? cy - R * 0.35 : cy + R * 1.05;
    const el = er * (k.prop ? 3.2 : 2.6);
    g.fillStyle = s.e;
    g.beginPath(); g.ellipse(exP + el / 2, eyP, el / 2, er, 0, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "rgba(10,16,24,0.55)"; g.stroke();
    g.fillStyle = "#8d949c"; g.beginPath(); g.ellipse(exP + er * 0.15, eyP, er * 0.22, er * 0.92, 0, 0, Math.PI * 2); g.fill();
    if (k.prop) { g.fillStyle = "rgba(30,34,40,0.5)"; g.fillRect(exP - 2, eyP - er * 3, 2, er * 6); }
  }
  if (k.heli) { g.fillStyle = "rgba(30,34,40,0.7)"; g.fillRect(x0 + L * 0.02, cy - R * 1.35, L * 0.62, 2.5); }
  const url = c.toDataURL("image/png");
  thumbCache.set(key, url);
  return url;
}
