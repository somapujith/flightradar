// Night-lights globe shader patch (composes with the terrain relief and atmosphere patches: only the
// three exact lines below are touched, each by text; re-applied if Cesium rebuilds the sources).
//
// Why: Cesium fades a layer between dayAlpha and nightAlpha with nightBlend = 1 - 5 n.l, a ramp that
// lies entirely on the SUNLIT side (sun 11.5 deg -> 0 deg). Night lights shown that way glow over
// sunlit ground before sunset and Black Marble tints the day side near the terminator. And the globe
// multiplies the composited imagery by the light colour, so a golden low sun (or a blue moon)
// tints the lamps.
//
// A night-lights layer marks itself with dayAlpha < -0.5 (no stock layer ever does):
//   dayAlpha = -1      sun light: alpha from the sun height at THIS fragment - off while the sun is
//                      up and in early twilight, fading in from -2 deg to full at -6 deg (soft edge
//                      that sweeps across the land with the real terminator)
//   dayAlpha = -2 - g  light from above (env.js twilight sky / moon: every fragment is "day"):
//                      a global factor g in 0..1 decided on the CPU from the sun height
// and its colour is divided by the light colour per channel, so after the globe's lighting the lamps
// keep their own colour under any sun / sky / moon light (brightness then only has to undo the
// diffuse factor). If the patch cannot be applied the add-on falls back to stock day/night alpha.

const MARK = "aero-nightlights";
const BLEND_FN = "vec4 sampleAndBlend(";
const MIX = "textureAlpha *= mix(textureDayAlpha, textureNightAlpha, nightBlend);";
const MIX_NEW = `textureAlpha *= aeroNightAlpha(textureDayAlpha, textureNightAlpha, nightBlend); // ${MARK}`;
const SRC_ALPHA = "float sourceAlpha = alpha * textureAlpha;";
const SRC_ALPHA_NEW = `#if defined(APPLY_DAY_NIGHT_ALPHA) && defined(ENABLE_DAYNIGHT_SHADING)
    if (textureDayAlpha < -0.5) color /= max(czm_lightColor, vec3(0.02));
#endif
    float sourceAlpha = alpha * textureAlpha;`;
const NIGHT_BLEND = "float nightBlend = 1.0 - clamp(czm_getLambertDiffuse(czm_lightDirectionEC, normalEC) * 5.0, 0.0, 1.0);";
const NIGHT_BLEND_NEW = `${NIGHT_BLEND}
    aeroSunSin = dot(czm_lightDirectionEC, normalEC);`;
const FN = `
// ${MARK}: see src/nightlights/globePatch.js
float aeroSunSin = 0.0;
float aeroNightAlpha(float dayA, float nightA, float nightBlend)
{
    if (dayA > -0.5) return mix(dayA, nightA, nightBlend);
    if (dayA > -1.5) {
        // sin(2 deg) = 0.0349 .. sin(6 deg) = 0.1045
        float k = clamp((-aeroSunSin - 0.0349) / 0.0696, 0.0, 1.0);
        return nightA * k * k * (3.0 - 2.0 * k);
    }
    return nightA * clamp(-dayA - 2.0, 0.0, 1.0);
}
`;

function patchSource(src) {
  if (!src || !Array.isArray(src.sources)) return false;
  const i = src.sources.findIndex(s => typeof s === "string" && (s.includes(MARK) || (s.includes(MIX) && s.includes(NIGHT_BLEND) && s.includes(SRC_ALPHA))));
  if (i < 0) return false;
  let s = src.sources[i];
  if (s.includes(MARK)) return true;
  s = s.replace(BLEND_FN, `${FN}\n${BLEND_FN}`).replace(MIX, MIX_NEW).replace(SRC_ALPHA, SRC_ALPHA_NEW).replace(NIGHT_BLEND, NIGHT_BLEND_NEW);
  if (!s.includes(MIX_NEW) || !s.includes("aeroSunSin = dot(")) return false;
  src.sources[i] = s;
  return true;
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

/** installs the patch on the globe; returns { ok } (ok: false = use stock day/night alpha) */
export function installNightPatch(globe) {
  const set = globe?._surfaceShaderSet;
  const apply = () => { try { state.ok = patchSource(set.baseFragmentShaderSource); } catch (e) { state.ok = false; console.warn("[nightlights] globe patch", e); } };
  // check(): still patched? (another patch may have replaced the re-apply hook and Cesium rebuilt
  // the sources) - if not, patch again and recompile the globe programs
  const state = {
    ok: false,
    check() {
      if (!set) return (this.ok = false);
      if (isPatched(set.baseFragmentShaderSource)) return (this.ok = true);
      apply();
      if (this.ok) invalidate(globe);
      return this.ok;
    },
  };
  if (!set || !set.baseFragmentShaderSource) return state;
  // re-apply whenever Cesium (globe.material / terrain change) rebuilds the base sources; chain an
  // accessor another patch may already have installed
  const prop = "baseFragmentShaderSource";
  const d = Object.getOwnPropertyDescriptor(set, prop);
  if (d && d.set) {
    Object.defineProperty(set, prop, { configurable: true, enumerable: true, get: d.get, set: v => { d.set.call(set, v); apply(); } });
  } else {
    let v = set[prop];
    Object.defineProperty(set, prop, { configurable: true, enumerable: true, get: () => v, set: nv => { v = nv; apply(); } });
  }
  apply();
  if (state.ok) invalidate(globe);
  return state;
}

function isPatched(src) {
  return !!src && Array.isArray(src.sources) && src.sources.some(s => typeof s === "string" && s.includes(MARK));
}
