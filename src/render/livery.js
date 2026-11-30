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
//
// Baked liveries (the primary path): every model carries a dedicated non-overlapping livery UV set
// (procedural: TEXCOORD_2 from scripts/build-models.mjs; web models: TEXCOORD_1 added at load time by
// liveryGeom.js). Per (model, airline) a texture is baked in that UV space (liveryBake.js) with the
// paint, the airline's real logo on both sides of the fin, titles, doors; cached in an LRU and sampled
// by the same shader (u_baked). The mask path above stays as the instant fallback while a bake is
// pending, for private aircraft and when WebGL2 baking is unavailable. Registrations are drawn per
// aircraft from a shared atlas near the tail.
import * as Cesium from "cesium";
import { schemeFor, hexToRgb, LIVERY_CODES, LIVERIES, MOTIF } from "./liveryData.js";
import { WEB_MASKS, estimateMask } from "./liveryModels.js";
import { prepareModel, decodeGlb } from "./liveryGeom.js";
import { bakeLivery } from "./liveryBake.js";
import { airlineAssets, TITLE_ASPECT } from "./liveryAssets.js";
import { buildRig, RIG_SPEC, fromCesium } from "./aircraftRig.js";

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
vec3 lv_reg(vec3 c, vec4 RG, float inR) { return inR > 0.5 && RG.a > 0.003 ? mix(c, czm_srgbToLinear(RG.rgb / RG.a), RG.a) : c; }
void lv_paint(inout czm_modelMaterial material, vec3 col) {
  material.diffuse = col;
  material.specular = vec3(0.06);
  material.roughness = 0.3;
}`;

function liveryText(procedural, uvAttr) {
  const head = `
void lv_main(FragmentInput fsInput, inout czm_modelMaterial material) {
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
  float lip = 0.0;
  // baked livery texture (sRGB, alpha 1 = painted) + per-aircraft registration near the tail
  vec4 LV = texture(u_livery, fsInput.attributes.${uvAttr});
  bool baked = u_baked > 0.5 && LV.a > 0.75;
  vec3 BK = czm_srgbToLinear(LV.rgb);
  float rl = max(u_rbox.x - u_rbox.y, 0.01);
  vec2 rt = vec2(p.x > 0.0 ? (u_rbox.x - p.z) / rl : (p.z - u_rbox.y) / rl, (p.y - u_rbox.z) / max(u_rbox.w - u_rbox.z, 0.01));
  vec4 RG = texture(u_regs, vec2(mix(u_ruv.x, u_ruv.z, clamp(rt.x, 0.0, 1.0)), mix(u_ruv.y, u_ruv.w, clamp(rt.y, 0.0, 1.0))));
  float inR = step(0.0, rt.x) * step(rt.x, 1.0) * step(0.0, rt.y) * step(rt.y, 1.0) * step(0.45 * u_fus.y, ax) * step(u_rbox.y, u_rbox.x);`;
  if (procedural) {
    return `${COMMON}${head}
  float part = fsInput.attributes.texCoord_0.x;
  float z = fsInput.attributes.texCoord_0.y;
  vec2 yx = fsInput.attributes.texCoord_1;
  if (abs(part - 1.0) < 0.5) {
    vec3 c = baked ? BK : ax < u_fin2.z ? lv_tail(p) : u_stab;
    lv_paint(material, c);
    material.emissive += c * u_logo * 0.35;
  } else if (abs(part - 3.0) < 0.5) {
    lv_engine(p, u_eng0, u_engL.x, lip); lv_engine(p, u_eng1, u_engL.y, lip);
    lv_paint(material, baked ? BK : lip > 0.5 ? vec3(0.55, 0.57, 0.6) : u_eng);
    if (lip > 0.5) { material.specular = vec3(0.5); material.roughness = 0.25; }
  } else if (abs(part - 2.0) < 0.5) {
    if (baked) lv_paint(material, BK);
    else if (ax > u_wing.x && u_baked < 0.5) lv_paint(material, u_tip);
  } else if (abs(part - 5.0) < 0.5) {
    material.diffuse = vec3(0.015, 0.02, 0.03);
    material.specular = vec3(0.75);
    material.roughness = 0.06;
    material.emissive = vec3(0.04, 0.09, 0.07) * u_night;
  } else if (part < 0.5 || abs(part - 4.0) < 0.5) {
    lv_paint(material, lv_reg(baked ? BK : lv_fus(p, title), RG, inR));
    if (part < 0.5) {
      float inBand = step(u_win.x, z) * step(z, u_win.y) * step(abs(yx.x - u_win.z), u_win.w) * step(u_winX, abs(yx.y));
      float f = fract(z / 0.53);
      float w = inBand * step(0.3, f) * step(f, 0.72);
      if (w > 0.5) {
        material.diffuse = vec3(0.025, 0.03, 0.045);
        material.specular = vec3(0.4);
        material.roughness = 0.1;
        material.emissive = vec3(1.0, 0.8, 0.52) * u_cabin;
      }
    }
  }
}`;
  }
  return `${COMMON}${head}
  if (u_paint < 0.5) return;
  if (u_baked > 0.5 && u_paint < 1.5) {
    if (baked) {
      float eg = min(1.0, lv_engine(p, u_eng0, u_engL.x, lip) + lv_engine(p, u_eng1, u_engL.y, lip));
      vec3 c = lv_reg(BK, RG, inR * (1.0 - eg));
      lv_paint(material, c);
      if (lip > 0.5) { material.specular = vec3(0.5); material.roughness = 0.25; }
      if (ax < u_fin2.z && p.y > u_fin.x) material.emissive += c * u_logo * 0.35;
      // dark window texels of the baked livery inside the cabin band: glossy + lit cabin at night
      float wbk = step(u_win.x, p.z) * step(p.z, u_win.y) * step(abs(p.y - u_win.z), u_win.w * 1.8) * step(ax, u_fus.y * 1.12);
      if (wbk > 0.5 && dot(BK, vec3(0.2126, 0.7152, 0.0722)) < 0.06) {
        material.roughness = 0.12; material.specular = vec3(0.3);
        material.emissive += vec3(1.0, 0.8, 0.52) * u_cabin * (1.0 - u_winP.w);
      }
    } else {
      // original material kept (glass, gear, ...): cabin windows get gloss + a warm glow at night
      float wb = step(u_win.x, p.z) * step(p.z, u_win.y) * step(abs(p.y - u_win.z), u_win.w * 1.8) * step(ax, u_fus.y * 1.12);
      if (wb > 0.5) {
        material.roughness = min(material.roughness, 0.15);
        material.specular = max(material.specular, vec3(0.25));
        material.emissive += vec3(1.0, 0.8, 0.52) * u_cabin * (1.0 - u_winP.w);
      }
    }
    return;
  }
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
    if (!keep) lv_paint(material, lv_reg(lv_fus(p, title), RG, inR));
    else {
      // baked windows / glass: glossy, warm cabin glow at night inside the window band
      float inBand = winBand;
      material.roughness = min(material.roughness, 0.15);
      material.specular = max(material.specular, vec3(0.25));
      material.emissive += vec3(1.0, 0.8, 0.52) * u_cabin * inBand * (1.0 - u_winP.w);
    }
  } else if (ax > u_wing.x && !keep) lv_paint(material, u_tip);
}`;
}


// ------------------------------------------------------------------ rig (moving parts) + light wash
// Vertex stage: articulated parts (aircraftRig.js) carry channel / pivot / axis in TEXCOORD_3..6;
// the airframe has none (Cesium defaults them to 0) and passes through untouched.
//   u_rig  = (gear 0..1, flaps 0..1, spoilers 0..1, max flap angle rad)
//   u_rig2 = (nose-wheel steering rad, fan angle rad, propeller angle rad, fan motion blur 0..1)
//   u_rig3 = (propeller blades hidden 0/1, max spoiler angle rad, thrust reversers 0..1, -)
const RIG_VS = `
vec3 rg_rot(vec3 v, vec3 ax, float a) { float c = cos(a), s = sin(a); return v * c + cross(ax, v) * s + ax * dot(ax, v) * (1.0 - c); }
void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
  v_rn = vsInput.attributes.normalMC;
  vec2 a = vsInput.attributes.texCoord_3;
  if (a.x < 0.5) return;
  vec2 b = vsInput.attributes.texCoord_4, c = vsInput.attributes.texCoord_5, d = vsInput.attributes.texCoord_6;
  vec3 piv = vec3(b, c.x), ax = vec3(c.y, d);
  float ch = floor(a.x + 0.01);
  vec3 p = vsOutput.positionMC - piv, n = v_rn, slide = vec3(0.0);
  float ang = 0.0, hide = 0.0;
  if (ch < 3.5) {
    if (ch > 2.5) { p = rg_rot(p, vec3(0.0, 1.0, 0.0), u_rig2.x); n = rg_rot(n, vec3(0.0, 1.0, 0.0), u_rig2.x); }
    ang = (1.0 - u_rig.x) * 1.5708; hide = step(u_rig.x, 0.004);
  } else if (ch < 4.5) {
    float f = u_rig.y;
    ang = u_rig.w * pow(f, 1.3);
    vec3 cd = normalize(vec3(-ax.z, 0.0, ax.x)); cd *= cd.z < 0.0 ? -1.0 : 1.0;
    slide = cd * (1.0 - pow(min(1.0, f * 2.0), 0.7)) * a.y;
    hide = step(f, 0.008);
  } else if (ch < 5.5) { ang = u_rig3.y * u_rig.z; hide = step(u_rig.z, 0.008); }
  else if (ch > 8.5) { p.z *= u_rig3.z; hide = step(u_rig3.z, 0.01); } // reverser cascades open aft
  else if (ch > 7.5) { ang = u_rig2.z; hide = u_rig3.x * step(0.3 * a.y, length(p.xy)); } // blades go, spinner stays
  p = rg_rot(p, ax, ang) + piv + slide;
  vsOutput.positionMC = hide > 0.5 ? piv : p;
  v_rn = rg_rot(n, ax, ang);
}`;

const RIG_FS = `
void rg_shade(FragmentInput fsInput, inout czm_modelMaterial material, float ch, float mc, vec3 N, vec2 rg) {
  material.normalEC = N;
  material.emissive = u_rim * 0.5;
  material.alpha = 1.0;
  vec3 col = vec3(0.5); float spec = 0.08, rough = 0.5;
  if (ch > 5.5 && ch < 7.5) {
    // fan face / spinner: blades drawn in polar coordinates about the engine axis, spun by u_rig2.y
    vec3 piv = vec3(fsInput.attributes.texCoord_4, fsInput.attributes.texCoord_5.x);
    vec2 q = fsInput.attributes.positionMC.xy - piv.xy;
    float r = length(q) / max(rg.y, 0.01), an = atan(q.y, q.x), blur = u_rig2.w, spin = u_rig2.y;
    if (ch < 6.5) {
      float ph = fract((an + spin) * u_blades / 6.2831853 + r * 0.55);
      float blade = smoothstep(0.02, 0.12, ph) * (1.0 - smoothstep(0.55, 0.68, ph));
      blade = mix(blade, 0.6, blur);
      col = mix(vec3(0.012, 0.013, 0.016), vec3(0.36, 0.37, 0.39), blade) * mix(0.5, 1.0, smoothstep(0.3, 0.85, r));
      col *= 1.0 - 0.7 * smoothstep(0.92, 1.0, r);
      spec = mix(0.04, 0.6, blade); rough = mix(0.6, 0.26, blade);
    } else {
      float s = fract((an + spin) / 6.2831853 + r * 1.1);
      float sp = smoothstep(0.0, 0.05, s) * (1.0 - smoothstep(0.13, 0.18, s));
      col = mix(vec3(0.028, 0.03, 0.034), vec3(0.86), mix(sp, 0.15, blur)); spec = 0.25; rough = 0.3;
    }
  } else if (ch > 8.5) {
    // reverser cascade: dark slotted vanes
    float zz = fsInput.attributes.positionMC.z;
    float vane = step(0.55, fract(zz / 0.09));
    col = mix(vec3(0.008), vec3(0.06, 0.062, 0.066), vane); spec = 0.08; rough = 0.6;
  } else if (mc < 0.5) { col = vec3(0.52, 0.53, 0.55); spec = 0.2; rough = 0.45; }
  else if (mc < 1.5) { col = vec3(0.026); spec = 0.03; rough = 0.88; }
  else if (mc < 2.5) { col = vec3(0.48, 0.49, 0.51); spec = 0.5; rough = 0.33; }
  else if (mc < 3.5) { col = u_belly; spec = 0.06; rough = 0.35; }
  else if (mc < 4.5) { col = vec3(0.02); }
  else if (mc < 5.5) { col = vec3(0.6, 0.62, 0.64); spec = 0.85; rough = 0.16; }
  else { col = vec3(0.58, 0.6, 0.63); spec = 0.07; rough = 0.42; }
  material.diffuse = col; material.specular = vec3(spec); material.roughness = rough;
}
// lit cabin windows (textured web models, night): a clean procedural window row on the fuselage sides
// (u_winP = pitch, deck 1 y, deck 2 y (< -100: none), enabled); far away it averages into a lit band
float lv_winrow(vec3 p, vec3 nMC) {
  // no early return: fwidth() below needs uniform control flow
  float inside = step(u_win.x, p.z) * step(p.z, u_win.y) * step(abs(p.x), u_fus.y * 1.15);
  float side = smoothstep(0.3, 0.6, abs(nMC.x)) * inside;
  float pitch = u_winP.x;
  float wz = abs(fract((p.z - u_win.x) / pitch) - 0.5) * pitch;
  float far = smoothstep(0.12, 0.35, fwidth(p.z) / pitch);
  float m = 0.0;
  for (int k = 0; k < 2; k++) {
    float yc = k == 0 ? u_winP.y : u_winP.z;
    if (yc < -100.0) continue;
    float dy = abs(p.y - yc);
    float d = length(max(vec2(wz - pitch * 0.13, dy - 0.13), 0.0)) - 0.06;
    float aa = max(fwidth(d), 1e-4);
    float near = 1.0 - smoothstep(-aa, aa, d);
    float band = (1.0 - smoothstep(0.18, 0.24, dy)) * 0.42;
    m = max(m, mix(near, band, far));
  }
  return m * side;
}
// strobes, beacons and nav lights wash the nearby skin (u_flash = left / right / tail strobe, beacon)
float lt_fall(float d, float r) { float q = d / r; return (1.0 - smoothstep(r * 1.2, r * 3.0, d)) / (1.0 + 4.0 * q * q); }
void lv_lights(FragmentInput fsInput, inout czm_modelMaterial material) {
  if (u_flash.x + u_flash.y + u_flash.z + u_flash.w + u_navI < 0.002) return;
  vec3 p = fsInput.attributes.positionMC;
  vec3 albedo = material.diffuse + 0.05;
  vec3 R = vec3(-u_aL.x, u_aL.y, u_aL.z);
  float dL = distance(p, u_aL), dR = distance(p, R), r = u_lr;
  vec3 e = vec3(0.92, 0.95, 1.0) * (u_flash.x * lt_fall(dL, r) + u_flash.y * lt_fall(dR, r) + u_flash.z * lt_fall(distance(p, u_aT), r * 0.8));
  e += vec3(1.0, 0.05, 0.02) * u_flash.w * (lt_fall(distance(p, u_aB), r * 1.2) + lt_fall(distance(p, u_aB2), r * 1.2));
  e += (vec3(1.0, 0.06, 0.03) * lt_fall(dL, r * 0.45) + vec3(0.12, 1.0, 0.35) * lt_fall(dR, r * 0.45)) * u_navI;
  material.emissive += e * albedo;
}
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
  vec2 rg = fsInput.attributes.texCoord_3;
  if (rg.x > 0.5) {
    float mc = floor(fract(rg.x) * 10.0 + 0.5);
    vec3 N = normalize(czm_normal * v_rn);
    if (!gl_FrontFacing) N = -N;
    if (mc < 8.5) { rg_shade(fsInput, material, floor(rg.x + 0.01), mc, N, rg); lv_lights(fsInput, material); return; }
    lv_main(fsInput, material);
    material.normalEC = N; // tagged original gear / propellers: their own material, moved normals
  } else {
    lv_main(fsInput, material);
    if (u_winP.w > 0.5 && u_cabin > 0.002) {
      vec3 pw = fsInput.attributes.positionMC;
      // no windows under the airline title
      float inTitle = step(u_tbox.y, u_tbox.x) * step(u_tbox.y, pw.z) * step(pw.z, u_tbox.x) * step(u_tbox.z - 0.05, pw.y) * step(pw.y, u_tbox.w + 0.05);
      float wm = lv_winrow(pw, normalize(v_rn)) * (1.0 - inTitle);
      if (wm > 0.001) {
        material.diffuse = mix(material.diffuse, vec3(0.02, 0.025, 0.03), wm);
        material.emissive += vec3(1.0, 0.78, 0.5) * u_cabin * 1.25 * wm;
      }
    }
  }
  lv_lights(fsInput, material);
}`;

function shaderText(procedural, uvAttr) { return `${liveryText(procedural, uvAttr)}\n${RIG_FS}`; }

const V3 = (x = 0, y = 0, z = 0) => ({ type: Cesium.UniformType.VEC3, value: new Cartesian3(x, y, z) });
const V4 = (a = 0, b = 0, c = 0, d = 0) => ({ type: Cesium.UniformType.VEC4, value: new Cartesian4(a, b, c, d) });
const F = v => ({ type: Cesium.UniformType.FLOAT, value: v });
const glt = v => (v ? fromCesium(v) : [0, -1000, 0]); // light anchor: Cesium frame -> glTF frame
/** procedural night window row for textured web models: [pitch, deck 1 y, deck 2 y, enabled] */
function windowRow(meta, mk, cab) {
  if (!meta.web || mk.mode !== 1 || mk.ga || !(cab[4] < 50)) return [0.53, -1000, -1000, 0];
  const decks = meta.cabinDecks || [cab[2]];
  return [meta.windowPitch || (meta.length > 50 ? 0.6 : 0.53), decks[0], decks[1] ?? -1000, 1];
}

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
export function createLiveryShader(scene, type, meta, uvSet = meta.web ? 1 : 2) {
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
      // window band (cabinBand: optional wider band for the glow, e.g. both decks of the A380)
      u_win: V4(cab[0], cab[1], cab[2], cab[3]), u_winX: F(cab[4]),
      u_winP: V4(...windowRow(meta, mk, cab)),
      u_night: F(0), u_logo: F(0), u_rim: V3(),
      u_titles: { type: Cesium.UniformType.SAMPLER_2D, value: new Cesium.TextureUniform({ typedArray: new Uint8Array(4), width: 1, height: 1 }) },
      u_livery: { type: Cesium.UniformType.SAMPLER_2D, value: new Cesium.TextureUniform({ typedArray: new Uint8Array(4), width: 1, height: 1 }) },
      u_regs: { type: Cesium.UniformType.SAMPLER_2D, value: new Cesium.TextureUniform({ typedArray: new Uint8Array(4), width: 1, height: 1 }) },
      u_baked: F(0), u_rbox: V4(0, 1, 0, 0), u_ruv: V4(0, 0, 0, 0),
      // moving parts + lights (aircraftLayer.js drives these per aircraft)
      u_rig: V4(1, 0, 0, 0.66), u_rig2: V4(), u_rig3: V4(0, 0.87, 0, 0), u_blades: F(RIG_SPEC[type.replace(/^web:/, "")]?.blades || 22),
      u_cabin: F(0), u_flash: V4(), u_navI: F(0), u_lr: F(Math.min(4, Math.max(1.2, meta.span * 0.06))),
      u_aL: V3(...glt(meta.lights?.navL)), u_aT: V3(...glt(meta.lights?.tail)), u_aB: V3(...glt(meta.lights?.beaconTop)), u_aB2: V3(...glt(meta.lights?.beaconBot)),
    },
    varyings: { v_rn: Cesium.VaryingType.VEC3 },
    lightingModel: Cesium.LightingModel.PBR,
    vertexShaderText: RIG_VS,
    fragmentShaderText: shaderText(procedural, `texCoord_${uvSet}`),
  });
  shader.uniformMap.u_titles = () => titleTexture(scene) || shader._defaultTexture;
  shader.uniformMap.u_livery = () => (shader._lvEntry?.tex && !shader._lvEntry.tex.isDestroyed() ? shader._lvEntry.tex : shader._defaultTexture);
  shader.uniformMap.u_regs = () => regTexture(scene) || shader._defaultTexture;
  shader._lv = { mask: mk, meta, procedural, ga: !!mk.ga, type, scene };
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
export function applyLivery(shader, airline, seed, reg = "") {
  const lv = shader._lv;
  releaseLivery(shader);
  lv.airline = airline || "";
  if (!lv.procedural && lv.ga && !airline) { shader.setUniform("u_paint", 0); lv.paintMode = 0; lv.airline = ""; return; }
  setRegistration(shader, airline, seed, reg);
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

// ------------------------------------------------------------------ baked liveries
const BAKE_BUDGET = 320 * 1024 * 1024; // GPU bytes of cached livery textures (unused ones are evicted)
const BAKE_MAX = 32;
const prepCache = new Map();
let fleetRef = null, resolveKey = null;

/** Registers the fleet table + an (icaoType, category) -> model key resolver (for the card viewer). */
export function setLiveryFleet(fleet, resolver) { fleetRef = fleet; resolveKey = resolver; }

const bakeSize = meta => (meta.length > 50 ? 2048 : meta.length > 24 ? 1536 : 1024);

/** Model geometry prepared for baking (+ the rewritten glb with livery UVs for web models). */
export function liveryPrep(type, meta) {
  let p = prepCache.get(type);
  if (!p) {
    p = (async () => {
      const url = meta.glb || `/models/${type}.glb`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
      // shipped models are meshopt-compressed + quantized (scripts/optimize-models.mjs)
      const buf = await decodeGlb(await r.arrayBuffer());
      const mask = maskFor(type, meta);
      const prep = prepareModel(buf, mask, { procedural: !meta.web, uvName: meta.web ? null : "TEXCOORD_2", size: bakeSize(meta), aspect: mask.aspect, rewrite: !!meta.web });
      Object.assign(prep, { mask, meta, type, url, noBake: !meta.web && prep.uvSet !== 2 });
      // articulated parts (gear, flaps, spoilers, fans, propellers) + light FX geometry; the plain
      // prep.glb stays as it is for the flight-card viewer
      if (meta.web && prep.glb) {
        try { prep.rig = buildRig(prep.glb, type.slice(4), meta, mask); } catch (e) { console.warn("aircraft rig", type, e); }
      }
      if (!prep.aspect) prep.aspect = mask.aspect || 1;
      return prep;
    })();
    prepCache.set(type, p);
    p.catch(() => prepCache.delete(type));
  }
  return p;
}

function titleBoxArr(mk, cab, ns) {
  const o = titleBox(mk, cab, ns, { x: 0, y: 0, z: 0, w: 0 });
  return [o.x, o.y, o.z, o.w];
}

/** Logo placement on the fin: [zCentre, yCentre, width, height] (model metres), aspect preserved. */
function logoBoxFor(mk, aspect) {
  const [y0f, y1f, le0, le1, te0, te1] = mk.fin;
  const yv0 = Math.max(y0f, mk.R * 0.95), yv1 = y1f;
  const yc = yv0 + (yv1 - yv0) * 0.5;
  const h = (yc - y0f) / Math.max(0.1, y1f - y0f);
  const le = le0 + (le1 - le0) * h, te = te0 + (te1 - te0) * h;
  let w = (le - te) * 0.62, hh = (yv1 - yv0) * 0.52;
  if (w / hh > aspect) w = hh * aspect; else hh = w / aspect;
  return [(le + te) / 2, yc, w, hh];
}

async function bakePixels(type, meta, al) {
  const prep = await liveryPrep(type, meta);
  if (prep.noBake) return null;
  const assets = await airlineAssets(al);
  const s = schemeFor(al);
  return bakeLivery({
    prep, mask: prep.mask, meta, airline: al, size: bakeSize(meta),
    titleBox: s.n || assets.title ? titleBoxArr(prep.mask, meta.cabin, s.ns || 1) : null,
    assets: { title: assets.title, logo: assets.logo, logoBox: assets.logo ? logoBoxFor(prep.mask, assets.logoAspect) : null },
  });
}

const bakes = new Map();
let bakeBytes = 0, bakeQueue = Promise.resolve(), bakeBroken = false;
export const liveryStats = { bakes: 0, bakeMs: 0, bytes: 0, cached: 0, failed: 0 };
if (typeof window !== "undefined") window.__liveryStats = liveryStats; // diagnostics (bakes, GPU bytes)

function evictBakes() {
  const live = [...bakes.values()].filter(e => e.tex);
  const idle = live.filter(e => e.refs <= 0).sort((a, b) => a.used - b.used);
  let n = live.length;
  while ((bakeBytes > BAKE_BUDGET || n > BAKE_MAX) && idle.length) {
    const e = idle.shift();
    e.tex.destroy(); e.tex = null; bakeBytes -= e.bytes; n--;
    bakes.delete(e.key);
  }
  liveryStats.bytes = bakeBytes; liveryStats.cached = n;
}

function acquireBake(scene, type, meta, al) {
  const key = `${type}|${al}`;
  let e = bakes.get(key);
  if (!e) {
    e = { key, refs: 0, used: 0, tex: null, failed: false };
    bakes.set(key, e);
    e.promise = bakeQueue = bakeQueue.then(async () => {
      if (bakeBroken) { e.failed = true; return; }
      const t0 = performance.now();
      try {
        const px = await bakePixels(type, meta, al);
        if (!px) { e.failed = true; return; }
        const context = scene.context;
        const tex = new Cesium.Texture({
          context, source: { width: px.width, height: px.height, arrayBufferView: px.data },
          flipY: false, preMultiplyAlpha: false,
        });
        tex.generateMipmap(Cesium.MipmapHint.NICEST);
        tex.sampler = new Cesium.Sampler({
          wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE, wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
          maximumAnisotropy: Math.min(8, context.maximumTextureFilterAnisotropy || 1),
        });
        e.tex = tex;
        e.bytes = px.width * px.height * 4 * 1.34;
        bakeBytes += e.bytes;
        liveryStats.bakes++; liveryStats.bakeMs += performance.now() - t0;
        evictBakes();
      } catch (err) {
        e.failed = true; liveryStats.failed++;
        if (/WebGL2/.test(err?.message || "")) bakeBroken = true;
        console.warn("livery bake failed", type, al, err);
      }
      await new Promise(r => setTimeout(r, 0)); // one bake per task: keep frames flowing
    });
  }
  e.refs++;
  e.used = performance.now();
  return e;
}

function requestBaked(shader, al) {
  const lv = shader._lv;
  const e = acquireBake(lv.scene, lv.type, lv.meta, al);
  shader._lvEntry = e;
  const token = (lv.token = (lv.token || 0) + 1);
  const on = () => { if (lv.token === token && e.tex) shader.setUniform("u_baked", 1); };
  if (e.tex) on(); else e.promise.then(on);
}

/**
 * Level of detail: the baked texture (logos, titles, doors at texture resolution) is only requested
 * for aircraft near the camera / selected; farther ones keep the analytic mask paint, which reads the
 * same at that size. Called by the aircraft layer with hysteresis.
 */
export function setLiveryDetail(shader, on) {
  const lv = shader._lv;
  if (on && lv?.airline && !shader._lvEntry) requestBaked(shader, lv.airline);
  else if (!on && shader._lvEntry) releaseLivery(shader);
}

/** Drops a model's claim on its baked texture (pooled model released / repainted). */
export function releaseLivery(shader) {
  const e = shader._lvEntry;
  if (e) { e.refs--; e.used = performance.now(); shader._lvEntry = null; }
  if (shader._lv) shader._lv.token = (shader._lv.token || 0) + 1;
  shader.setUniform("u_baked", 0);
}

// ------------------------------------------------------------------ registrations
const REG_W = 256, REG_H = 32, REG_SIZE = 1024, REG_COLS = REG_SIZE / REG_W, REG_N = REG_COLS * (REG_SIZE / REG_H);
let regCanvas = null, regTex = null, regDirty = false;
const regSlots = new Map();

function regSlot(text, color) {
  if (typeof document === "undefined") return null;
  const key = `${text}|${color}`;
  let sl = regSlots.get(key);
  if (sl) { sl.used = performance.now(); return sl.uv; }
  if (!regCanvas) { regCanvas = document.createElement("canvas"); regCanvas.width = regCanvas.height = REG_SIZE; }
  let i = regSlots.size;
  if (i >= REG_N) {
    let old = null;
    for (const v of regSlots.values()) if (!old || v.used < old.used) old = v;
    i = old.i; regSlots.delete(old.key);
  }
  const x = (i % REG_COLS) * REG_W, y = Math.floor(i / REG_COLS) * REG_H;
  const g = regCanvas.getContext("2d");
  g.clearRect(x, y, REG_W, REG_H);
  let px = 24;
  g.font = `700 ${px}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
  const mw = g.measureText(text).width;
  if (mw > REG_W - 8) { px = Math.floor(px * (REG_W - 8) / mw); g.font = `700 ${px}px "Helvetica Neue", Helvetica, Arial, sans-serif`; }
  g.fillStyle = color; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(text, x + REG_W / 2, y + REG_H / 2 + 1);
  const uv = [(x + 0.5) / REG_SIZE, 1 - (y + REG_H - 0.5) / REG_SIZE, (x + REG_W - 0.5) / REG_SIZE, 1 - (y + 0.5) / REG_SIZE];
  regSlots.set(key, { key, i, used: performance.now(), uv });
  regDirty = true;
  return uv;
}

function regTexture() { return regTex; }

function setRegistration(shader, airline, seed, reg) {
  const lv = shader._lv;
  const text = String(reg || "").toUpperCase().slice(0, 10);
  const off = () => { sc4.x = 0; sc4.y = 1; sc4.z = 0; sc4.w = 0; shader.setUniform("u_rbox", sc4); };
  if (!text) return off();
  const s = schemeFor(airline, seed), mk = lv.mask, cab = lv.meta.cabin || [0, 0, 0, 0, 99];
  const R = mk.R, L = mk.zn - mk.zt;
  const h = Math.max(0.1, R * 0.15), len = h * (REG_W / REG_H);
  const zF = mk.zt + L * 0.25;
  const yc = cab[4] < 50 ? cab[2] : R * 0.25;
  const y0 = yc - h * 0.5;
  const yn = yc / R;
  let bg = yn > s.by ? s.f : s.b;
  for (const [c, a, b] of s.c) if (yn > a && yn < b) bg = c;
  const [r, g, b] = hexToRgb(bg);
  const uv = regSlot(text, 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? "#1b1f26" : "#f3f5f7");
  if (!uv) return off();
  sc4.x = uv[0]; sc4.y = uv[1]; sc4.z = uv[2]; sc4.w = uv[3]; shader.setUniform("u_ruv", sc4);
  sc4.x = zF; sc4.y = zF - len; sc4.z = y0; sc4.w = y0 + h; shader.setUniform("u_rbox", sc4);
}

/** Per frame (outside rendering): creates / refreshes the shared title + registration textures. */
export function liveryFrame(scene) {
  titleTexture(scene);
  if (regCanvas && (!regTex || regDirty)) {
    const context = scene.context;
    try {
      if (!regTex) {
        regTex = new Cesium.Texture({ context, source: regCanvas, preMultiplyAlpha: true, flipY: true });
        regTex.sampler = new Cesium.Sampler({
          wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE, wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
        });
      } else regTex.copyFrom({ source: regCanvas });
      regTex.generateMipmap(Cesium.MipmapHint.NICEST);
    } catch (e) { console.warn("registration atlas", e); }
    regDirty = false;
  }
}

// ------------------------------------------------------------------ card viewer support
/**
 * Everything the flight-card 3D viewer needs for an aircraft: the model (glb bytes with livery UVs),
 * the UV set index and the baked livery pixels (null -> original materials).
 */
export async function liveryViewerAssets({ al = "", type = "", category = "narrow" } = {}) {
  if (!fleetRef || !resolveKey) throw new Error("fleet not ready");
  const key = resolveKey(type, category);
  const meta = fleetRef[key];
  if (!meta) throw new Error(`no model ${key}`);
  const prep = await liveryPrep(key, meta);
  const ga = !!prep.mask.ga && !al;
  const pixels = !ga && al ? await bakePixels(key, meta, al) : null;
  const glb = prep.glb || await decodeGlb(await (await fetch(prep.url)).arrayBuffer());
  return { glb, uvSet: prep.uvSet, pixels, meta, key };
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
