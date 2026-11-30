// Relief shading and ground snow for the terrain, as small exact-text additions to Cesium's globe
// shaders (composes with the atmosphere and night-lights patches: only the anchor lines below are
// touched, each by text, and every one of them stays intact for the other patches).
//
// Relief. Cesium lights a heightmap globe with the ellipsoid normal only (ENABLE_DAYNIGHT_SHADING),
// so sunlit and shadowed slopes look the same. Switching the provider to "hasVertexNormals" would
// replace that whole lighting path (and the night look built on it) with plain Lambert vertex
// lighting. Instead:
//   VS: GENERATE_POSITION_AND_NORMAL - Cesium's own switch that decodes our per-vertex normals
//   FS: the day/night diffuse term is multiplied by a *relative* relief factor: lit(slope) / lit(flat)
// Flat ground is therefore untouched (same colours as before), slopes facing the sun brighten a
// little, slopes facing away darken. The satellite imagery already carries baked (high-sun)
// shadows, so the factor is gentle under a high sun (no double darkening) and stronger under a low
// sun, clamped, scaled by AERO_RELIEF_K, and it fades out as the sun sets (no lit faces at night).
// Fog / ground atmosphere are applied after it, so distant relief fades into haze.
//
// Snow (AERO_SNOW, uniforms from src/terrain/snow.js). The base map's texel colour is replaced by
// snow inside sampleAndBlend - before the layer's alpha blend, so the night dimming, night lights,
// weather radar / satellite overlays and the lighting all apply on top exactly as to the imagery:
//   cover = snowline (climatology + local temperature, ragged by world-anchored fbm noise, lower on
//           pole-facing slopes) x steep-rock shedding, or fresh snow around the weather point
//   per texel: forest (dark green) shows through, water (dark / blue & flat) never, towns less
// The base map is the tile's first texture; later textures with the same (alpha, nightAlpha,
// dayAlpha) belong to it too (a web-mercator layer covers a terrain tile with 1-3 textures). Snow
// replaces the imagery's baked shading, so the relief factor runs at full strength on snow.
// With no snow at a fragment every original line computes exactly what it did before (branches,
// no blended maths), and with AERO_SNOW undefined the added text preprocesses away.
//
// The patch is applied to Cesium's base globe shader sources and re-applied whenever Cesium
// rebuilds them (globe.material / terrain changes); check() repairs it if another patch replaced
// the re-apply hook. Every anchor missing -> console warning, that part stays off (stock shader).
import { registerSnowUniforms, snowWanted, exposeSnow } from "./snow.js";

const VS_DEFINE = "GENERATE_POSITION_AND_NORMAL";
const FN = `
#ifdef AERO_RELIEF
// relief factor: Lambert-with-ambient of the terrain normal relative to the flat ground's
float aeroRelief(vec3 nFlat, vec3 nTerrain, vec3 L)
{
    float lf = dot(nFlat, L);
    float lt = dot(nTerrain, L);
    const float amb = 0.42;
    float r = (amb + (1.0 - amb) * max(lt, 0.0)) / (amb + (1.0 - amb) * max(lf, 0.0));
    r = clamp(r, 0.42, 1.6);
    // slope steepness of the terrain normal: keeps the factor off on flat ground (noise in the
    // oct-encoded normals) and full on real slopes
    float slope = 1.0 - clamp(dot(nFlat, nTerrain), 0.0, 1.0);
    // strength by sun height: the imagery was shot under a high sun and already carries that
    // shading (gentle at midday: no double darkening); a low sun is where real-time light matters
    float kSun = mix(0.95, 0.45, smoothstep(0.2, 0.7, lf));
    float k = AERO_RELIEF_K * kSun * smoothstep(-0.05, 0.12, lf) * smoothstep(0.0005, 0.006, slope);
#ifdef AERO_SNOW
    // snow hides the imagery's baked shading: its relief comes from the real-time light alone
    if (aeroSnowCov > 0.0) k = mix(k, AERO_RELIEF_K * smoothstep(-0.05, 0.12, lf) * smoothstep(0.0005, 0.006, slope), aeroSnowCov);
#endif
    return mix(1.0, r, k);
}
#endif
`;
const ANCHOR_MAIN = "void main()";
const ANCHOR_DIFFUSE = "diffuseIntensity = mix(1.0, diffuseIntensity, fade);";
const CALL = `
#ifdef AERO_RELIEF
    diffuseIntensity *= aeroRelief(normalEC, normalize(v_normalEC), czm_lightDirectionEC);
#endif
#ifdef AERO_SNOW
    if (aeroSnowCov > 0.0) color.rgb = aeroSnowSky(color.rgb, normalEC, normalize(v_normalEC));
#endif
`;

// ---------------------------------------------------------------- snow
const SNOW_MARK = "aero-snow";
const SNOW_BLEND_FN = "vec4 sampleAndBlend(";
const SNOW_FIRST = "vec2 alphaMultiplier = step(textureCoordinateRectangle.st, tileTextureCoordinates);";
const SNOW_SRC_ALPHA = "float sourceAlpha = alpha * textureAlpha;";
const SNOW_DAY = "vec4 color = computeDayColor(u_initialColor, clamp(v_textureCoordinates, 0.0, 1.0), nightBlend);";
const SNOW_FN = `
#ifdef AERO_SNOW
// ${SNOW_MARK}: snow on the ground (src/terrain/shading.js; uniforms: src/terrain/snow.js)
uniform vec4 czm_aeroSnowA;       // x on, y noise octaves, z snowline anomaly at the weather point (m), w its reach (m)
uniform vec4 czm_aeroSnowB;       // xyz weather point - camera (m, world axes), w fresh snow cover there (0..1)
uniform vec4 czm_aeroSnowC;       // xyz camera - noise origin (m), w lowest altitude of the fresh snow (m MSL)
uniform vec4 czm_aeroSnowO;       // xyz noise origin / 3200 m (+ 8192), w fresh snow reach (m)
uniform vec4 czm_aeroSnowAp[4];   // airports near the camera: xyz - camera (m), w field elevation (m)
uniform vec4 czm_aeroSnowLat[10]; // climatological snowline (m MSL) at -90, -85 .. +90 deg latitude
float aeroSnowK = 0.0;            // seasonal cover (snowline, slope, aspect) before the colour tests
float aeroSnowF = 0.0;            // fresh snow (below the snowline too)
float aeroSnowFlat = 0.0;         // 1 on flat ground (water test)
float aeroSnowCov = 0.0;          // cover of the base imagery at this fragment (relief shading)
vec3 aeroSnowKey = vec3(-9.0);    // (alpha, nightAlpha, dayAlpha) of the tile's first texture: the base map

float aeroSnowHash(ivec3 q)
{
    uvec3 v = uvec3(q & 0x7fffffff);
    uint h = (v.x * 0x8da6b343u) ^ (v.y * 0xd8163841u) ^ (v.z * 0xcb1ab31fu);
    h ^= h >> 16u; h *= 0x7feb352du; h ^= h >> 15u; h *= 0x846ca68bu; h ^= h >> 16u;
    return float(h >> 8u) * (1.0 / 16777216.0);
}

// value noise on the integer lattice o + floor(p): world-anchored (o = the snapped origin in cells)
float aeroSnowValue(vec3 p, ivec3 o)
{
    vec3 i = floor(p);
    vec3 f = p - i;
    ivec3 q = ivec3(i) + o;
    vec3 u = f * f * (3.0 - 2.0 * f);
    float a = aeroSnowHash(q), b = aeroSnowHash(q + ivec3(1, 0, 0));
    float c = aeroSnowHash(q + ivec3(0, 1, 0)), d = aeroSnowHash(q + ivec3(1, 1, 0));
    float e = aeroSnowHash(q + ivec3(0, 0, 1)), g = aeroSnowHash(q + ivec3(1, 0, 1));
    float h = aeroSnowHash(q + ivec3(0, 1, 1)), k = aeroSnowHash(q + ivec3(1, 1, 1));
    return mix(mix(mix(a, b, u.x), mix(c, d, u.x), u.y), mix(mix(e, g, u.x), mix(h, k, u.x), u.y), u.z);
}

// fbm of the camera-relative (exact) position: x large scale (3.2 km - 800 m cells), y small scale
// (400 m - 25 m), |x|, |y| <= 1; octaves k0 .. k1-1 only (the small scale is skipped where it can't
// matter). Octaves under ~2 px fade out (no shimmer); the octave count is a uniform (quality tier).
vec2 aeroSnowFbm(vec3 pL, float mpp, int k0, int k1)
{
    ivec3 o = ivec3(czm_aeroSnowO.xyz + 0.5);
    vec2 n = vec2(0.0);
    float c = 3200.0, a = 1.0;
    for (int k = 0; k < 8; k++) {
        if (k >= k1) break;
        float w = smoothstep(1.5, 4.0, c / mpp);
        if (w <= 0.0) break;
        if (k >= k0) {
            float v = (aeroSnowValue(pL / c, o << k) * 2.0 - 1.0) * a * w;
            if (k < 3) n.x += v; else n.y += v;
        }
        c *= 0.5;
        a *= 0.55;
    }
    return n * vec2(0.54, 2.85);
}

// how much of the small scale is resolved here (0..1; no noise evaluated)
float aeroSnowRes(float mpp, int oct)
{
    float r = 0.0, c = 400.0, a = 0.166375;
    for (int k = 3; k < 8; k++) {
        if (k >= oct) break;
        r += a * smoothstep(1.5, 4.0, c / mpp);
        c *= 0.5;
        a *= 0.55;
    }
    return clamp(r * 2.85, 0.0, 1.0);
}

// MSL - scene height (m): the airport-relative height model (src/terrain/heightfield.js) lowers the
// ground near airports by their field elevation (inverse-distance blend, faded out 25 -> 70 km)
float aeroSnowMsl(vec3 pE, vec3 up)
{
    float W = 0.0, num = 0.0, den = 0.0;
    for (int i = 0; i < 4; i++) {
        vec4 a = czm_aeroSnowAp[i];
        vec3 d = pE - a.xyz;
        d -= up * dot(d, up);
        float r = length(d);
        float f = 1.0 - smoothstep(25000.0, 70000.0, r);
        float e = max(r - 2000.0, 40.0);
        float q = f / (e * e);
        W = max(W, f);
        num += q * a.w;
        den += q;
    }
    return den > 0.0 ? W * num / den : 0.0;
}

// climatological snowline (m MSL) from the latitude table for today's date
float aeroSnowTable(float lat)
{
    float x = clamp((lat + 90.0) * 0.2, 0.0, 35.999);
    int i = int(x);
    int j = i + 1;
    return mix(czm_aeroSnowLat[i >> 2][i & 3], czm_aeroSnowLat[j >> 2][j & 3], x - float(i));
}

// dry high plateaus (Tibet, Altiplano): too little falls for a lasting cover (>= 0)
float aeroSnowDry(float lat, float lon)
{
    vec2 t = (vec2(lat, lon) - vec2(33.0, 87.0)) / vec2(6.0, 12.0);
    vec2 b = (vec2(lat, lon) - vec2(-21.0, -68.0)) / vec2(6.0, 3.5);
    return 900.0 * (exp(-dot(t, t)) + exp(-dot(b, b)));
}

// colour-independent cover of this fragment -> aeroSnowK / aeroSnowF (once per fragment)
void aeroSnowPrep()
{
    if (czm_aeroSnowA.x <= 0.0) return;
    vec3 pE = czm_inverseViewRotation * v_positionEC;   // fragment - camera (m, world axes): exact
    vec3 pL = pE + czm_aeroSnowC.xyz;                    // fragment - noise origin
    float mpp = max(length(dFdx(pL)), length(dFdy(pL))) + 0.001;
    vec3 up = normalize(v_positionMC * czm_ellipsoidInverseRadii * czm_ellipsoidInverseRadii);
    float r = length(v_positionMC);
    float h = r - 1.0 / length(v_positionMC / r * czm_ellipsoidInverseRadii);   // scene height
    float lat = degrees(asin(clamp(up.z, -1.0, 1.0)));
    float dW = length(pE - czm_aeroSnowB.xyz);
    float fresh = czm_aeroSnowB.w * (1.0 - step(czm_aeroSnowO.w * 1.4, dW));
    float S = aeroSnowTable(lat);
    // far below the snowline without fresh snow (most of the world): nothing to do. Cheap bound
    // first: the airport offset is at most the highest nearby field elevation, the dry lift >= 0
    vec4 apE = vec4(czm_aeroSnowAp[0].w, czm_aeroSnowAp[1].w, czm_aeroSnowAp[2].w, czm_aeroSnowAp[3].w);
    float offMax = max(max(max(apE.x, apE.y), max(apE.z, apE.w)), 0.0);
    if (fresh <= 0.0 && h + offMax < S + min(czm_aeroSnowA.z, 0.0) - 700.0) return;
    h += aeroSnowMsl(pE, up);                                                      // -> MSL
    S += aeroSnowDry(lat, degrees(atan(up.y, up.x))) + czm_aeroSnowA.z * (1.0 - smoothstep(0.35, 1.0, dW / czm_aeroSnowA.w));
    if (h < S - 700.0 && fresh <= 0.0) return;
    vec3 nT = normalize(v_normalMC);
    float cs = clamp(dot(nT, up), 0.0, 1.0);
    float sn = sqrt(max(1.0 - cs * cs, 0.0));            // sin(slope)
    aeroSnowFlat = 1.0 - smoothstep(0.05, 0.16, sn);
    vec3 north = vec3(0.0, 0.0, 1.0) - up * up.z;
    north *= inversesqrt(max(dot(north, north), 1e-8));
    float pole = dot(nT - up * cs, north) / max(sn, 1e-3) * (lat < 0.0 ? -1.0 : 1.0);
    // effective altitude: ragged snowline (noise: +-260 m large, +-80 m small scale); pole-facing
    // (shaded) slopes keep snow further down
    float d = h - S + pole * smoothstep(0.1, 0.45, sn) * 230.0;
    bool steep = sn > 0.56;   // where the slope test can shed snow (with its +-0.1 noise)
    // deep in the cover on gentle slopes no noise can change anything (and fresh snow adds nothing
    // to a full cover): full snow without any noise cost
    if (!steep && d > 600.0) { aeroSnowK = 1.0; return; }
    int oct = int(czm_aeroSnowA.y + 0.5);
    vec2 n = aeroSnowFbm(pL, mpp, 0, min(oct, 3));
    float dC = d + n.x * 260.0;
    float R = czm_aeroSnowO.w;
    float fF = fresh > 0.0 ? fresh * (1.0 - smoothstep(0.3 * R, R, dW * (1.0 + 0.3 * n.x))) : 0.0;
    float xr = h + n.x * 260.0 - czm_aeroSnowC.w;   // above the fresh snow's rain line
    // the small scale only matters in the snowline band, on steep slopes, where the fresh snow is
    // partial or near its rain line; elsewhere every result below is exactly 0 or 1 without it
    if (oct > 3 && (steep || (dC > -180.0 && dC < 340.0) || (fF > 0.07 && fF < 0.93) || (fF > 0.0 && xr > -230.0 && xr < 180.0)))
        n.y = aeroSnowFbm(pL, mpp, 3, oct).y;
    float kAlt = smoothstep(-100.0, 260.0, dC + n.y * 80.0);
    // steep rock sheds snow (mesh slopes; streaky)
    float kSlope = 1.0 - smoothstep(0.66, 0.9, sn + n.y * 0.1);
    // partial cover = patches, not a wash: covered where the small-scale noise lies under the cover
    // fraction (the plain fraction where the small scale isn't resolved: distant views average).
    // p stays inside 0.15..0.85, so full / no cover stays exactly that (seamless where skipped)
    float p = clamp(0.5 + 0.5 * n.y, 0.15, 0.85), res = aeroSnowRes(mpp, oct);
    float k = kAlt * kSlope;
    aeroSnowK = mix(k, smoothstep(p - 0.1, p + 0.1, k), res);
    if (fF > 0.0) {
        float f = fF * smoothstep(-150.0, 100.0, xr + n.y * 80.0) * kSlope;   // it rained below this altitude
        aeroSnowF = mix(f, smoothstep(p - 0.08, p + 0.08, f), res);
    }
}

// cover of a base-map texel (display-space colour t): forest shows through, water never, towns
// less; returns (snow colour in display space, cover)
vec4 aeroSnowTexel(vec3 t)
{
    float lum = dot(t, vec3(0.2126, 0.7152, 0.0722));
    float mx = max(t.r, max(t.g, t.b));
    float sat = (mx - min(t.r, min(t.g, t.b))) / max(mx, 0.03);
    float forest = smoothstep(0.30, 0.15, lum) * smoothstep(0.0, 0.035, min(t.g - t.r, t.g - t.b));
    float water = aeroSnowFlat * max(smoothstep(0.01, 0.05, t.b - t.r) * smoothstep(0.45, 0.3, lum), smoothstep(0.07, 0.035, lum));
    float urban = smoothstep(0.16, 0.07, sat) * smoothstep(0.17, 0.27, lum) * smoothstep(0.62, 0.46, lum);
    // in forest the snow lies in the gaps: the imagery's lighter texels (clearings, ground between
    // crowns) take it, the dark crowns stay dark - speckled close up, a dark grey-green from afar
    float trees = mix(0.06, 0.85, smoothstep(0.09, 0.18, lum));
    float k = max(aeroSnowK * mix(1.0, trees, forest), aeroSnowF * mix(1.0, trees * 0.9, forest) * (1.0 - 0.5 * urban)) * (1.0 - water);
    // snow albedo (fresh snow ~0.85 broadband: a slightly blue white, ~0.75-0.9 linear); some of the
    // imagery's texture and baked relief stays (its dark rock / shaded slopes a bit darker)
    vec3 snow = min(vec3(0.87, 0.9, 0.95) * mix(0.74, 1.04, smoothstep(0.04, 0.45, lum)), vec3(0.97));
    return vec4(snow, k);
}

// snow in shade is lit by the blue sky, not by the (golden) sun: where the terrain turns away from
// the sun the light's colour is swapped for the sky's at the same luminance (daytime only, so the
// night lights / moonlight are untouched); sunlit snow keeps the warm light
vec3 aeroSnowSky(vec3 c, vec3 nFlat, vec3 nT)
{
    float day = smoothstep(-0.02, 0.1, dot(nFlat, czm_sunDirectionEC));
    if (day <= 0.0) return c;
    float shade = 1.0 - smoothstep(0.0, 0.3, dot(nT, czm_lightDirectionEC));
    vec3 L = czm_lightColor / max(czm_maximumComponent(czm_lightColor), 1e-4);
    const vec3 Y = vec3(0.2126, 0.7152, 0.0722);
    const vec3 SKY = vec3(0.58, 0.74, 1.0);
    vec3 tint = SKY / max(L, vec3(0.08)) * (dot(L, Y) / dot(SKY, Y));
    return c * mix(vec3(1.0), tint, shade * aeroSnowCov * day * 0.8);
}
#endif
`;
const SNOW_A0 = `#ifdef AERO_SNOW
    float aeroA0 = textureAlpha;
#endif
    `;
const SNOW_APPLY = `#ifdef AERO_SNOW
    // ${SNOW_MARK}: base map texels only (same alpha keys as the tile's first texture; never night lights)
    vec3 aeroKey = vec3(aeroA0, textureNightAlpha, textureDayAlpha);
    if (aeroSnowKey.x < -8.0) aeroSnowKey = aeroKey;
    if (aeroSnowK + aeroSnowF > 0.0 && textureDayAlpha > -0.5 && all(equal(aeroKey, aeroSnowKey))) {
        vec4 aeroS = aeroSnowTexel(value.rgb);
        if (aeroS.a > 0.0) {
#if !defined(APPLY_GAMMA)
            vec3 aeroC = czm_gammaCorrect(aeroS.rgb);
#else
            vec3 aeroC = pow(aeroS.rgb, vec3(textureOneOverGamma));
#endif
            color = mix(color, aeroC, aeroS.a);
            if (textureAlpha > 0.0) aeroSnowCov = max(aeroSnowCov, aeroS.a);
        }
    }
#endif
    `;
const SNOW_PREP = `#ifdef AERO_SNOW
    aeroSnowPrep();
#endif
    `;

function patchVS(src) {
  if (!src || src._aeroRelief) return;
  if (!src.defines.includes(VS_DEFINE)) src.defines.push(VS_DEFINE);
  src._aeroRelief = true;
}

let snowWarned = false;
/** snow text edits on one source string; returns the new string or null if an anchor is missing */
function snowText(s) {
  if (s.includes(SNOW_MARK)) return s;
  const miss = [SNOW_BLEND_FN, SNOW_FIRST, SNOW_SRC_ALPHA, SNOW_DAY].filter(a => !s.includes(a));
  if (miss.length) {
    if (!snowWarned) { snowWarned = true; console.warn("[terrain] snow patch: anchor(s) missing, ground snow off:", miss); }
    return null;
  }
  return s.replace(SNOW_BLEND_FN, `${SNOW_FN}\n${SNOW_BLEND_FN}`)
    .replace(SNOW_FIRST, `${SNOW_A0}${SNOW_FIRST}`)
    .replace(SNOW_SRC_ALPHA, `${SNOW_APPLY}${SNOW_SRC_ALPHA}`)
    .replace(SNOW_DAY, `${SNOW_PREP}${SNOW_DAY}`);
}

/** returns { relief, snow }: which parts are active in this source */
function patchFS(src, k, snow) {
  const out = { relief: false, snow: false };
  if (!src || !Array.isArray(src.sources)) return out;
  const i = src.sources.findIndex(s => typeof s === "string" && s.includes(ANCHOR_DIFFUSE) && s.includes(ANCHOR_MAIN));
  if (i < 0) return out;
  let s = src.sources[i];
  if (!s.includes("aeroRelief(")) s = s.replace(ANCHOR_MAIN, `${FN}\n${ANCHOR_MAIN}`).replace(ANCHOR_DIFFUSE, `${ANCHOR_DIFFUSE}${CALL}`);
  if (snow) s = snowText(s) ?? s;
  src.sources[i] = s;
  out.relief = true;
  out.snow = snow && s.includes(SNOW_MARK);
  src.defines = src.defines.filter(d => !/^AERO_(RELIEF|SNOW)/.test(d));
  if (k > 0) src.defines.push("AERO_RELIEF", `AERO_RELIEF_K ${k.toFixed(3)}`);
  if (out.snow) src.defines.push("AERO_SNOW");
  return out;
}

/** forget compiled globe programs so every tile picks up the patched sources */
function invalidate(globe) {
  const set = globe._surfaceShaderSet;
  if (set) set._shadersByTexturesFlags = [];
  let t = globe._surface?._tileReplacementQueue?.head;
  while (t) {
    if (t.data) t.data.surfaceShader = undefined;
    t = t.replacementNext;
  }
}

function isPatched(src, snow) {
  if (!src || !Array.isArray(src.sources)) return false;
  const s = src.sources.find(x => typeof x === "string" && x.includes(ANCHOR_MAIN));
  return !!s && s.includes("aeroRelief(") && (!snow || s.includes(SNOW_MARK));
}

/**
 * Installs the relief (+ ground snow) patch on a Cesium Globe. Returns { ok, snow, k, set(k),
 * setSnow(on), check() }: set() / setSnow() recompile the globe programs (call rarely); check()
 * re-applies the patch if it was lost.
 */
export function installRelief(globe, k = 1.0) {
  const set = globe?._surfaceShaderSet;
  if (!set || !set.baseFragmentShaderSource) return { ok: false, snow: false, set() {}, setSnow() {}, check() { return false; } };
  let strength = k, ok = false, snowOk = false;
  // WebGL2 only (integer hash, dynamic indexing); automatic uniforms must be registrable
  const gl2 = window.__radar?.viewer?.scene?.context?.webgl2 !== false;
  let snowOn = gl2 && snowWanted() && registerSnowUniforms();
  const apply = () => {
    patchVS(set.baseVertexShaderSource);
    const r = patchFS(set.baseFragmentShaderSource, strength, snowOn);
    ok = r.relief; snowOk = r.snow;
  };
  const safeApply = () => { try { apply(); } catch (e) { console.warn("[terrain] relief / snow patch", e); } };
  // re-apply whenever Cesium rebuilds the base sources; chain an accessor another patch may already
  // have installed (the night-lights patch chains ours the same way)
  for (const prop of ["baseVertexShaderSource", "baseFragmentShaderSource"]) {
    const d = Object.getOwnPropertyDescriptor(set, prop);
    if (d && d.set && d.get) {
      Object.defineProperty(set, prop, { configurable: true, enumerable: true, get: d.get, set: nv => { d.set.call(set, nv); safeApply(); } });
    } else {
      let v = set[prop];
      Object.defineProperty(set, prop, { configurable: true, enumerable: true, get: () => v, set: nv => { v = nv; safeApply(); } });
    }
  }
  safeApply();
  invalidate(globe);
  const handle = {
    get ok() { return ok; },
    get snow() { return snowOk; },
    get k() { return strength; },
    set(nk) {
      if (Math.abs(nk - strength) < 1e-4) return;
      strength = nk;
      safeApply();
      invalidate(globe);
    },
    /** compile the ground snow in / out (A/B; recompiles the globe programs) */
    setSnow(on) {
      const want = !!on && gl2 && registerSnowUniforms();
      if (want === snowOn) return snowOk;
      snowOn = want;
      safeApply();
      invalidate(globe);
      return snowOk;
    },
    /** still patched? (another patch may have replaced the re-apply hook and Cesium rebuilt the
     *  sources) - if not, patch again and recompile the globe programs */
    check() {
      if (isPatched(set.baseFragmentShaderSource, snowOn && snowOk)) return true;
      safeApply();
      if (ok) invalidate(globe);
      return ok;
    },
  };
  if (snowOn) {
    exposeSnow({ get patched() { return snowOk; }, patch: on => handle.setSnow(on) });
    if (!snowOk) console.warn("[terrain] ground snow not applied (stock globe shader layout changed?)");
    // cheap watchdog: the base sources are only rebuilt on globe.material / terrain changes
    const timer = setInterval(() => { try { if (snowOn) handle.check(); } catch { clearInterval(timer); } }, 3000);
  }
  return handle;
}
