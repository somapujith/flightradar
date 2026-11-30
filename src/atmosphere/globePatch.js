// Small one-time edits to Cesium's globe + model fog shaders (applied before the first frame, so no
// program is ever compiled twice). Composes with other source patches (terrain relief): only the
// lines below are touched, by exact text.
//
// 1. Aerial-perspective colour. Cesium's fog colour is the light scattered along the camera -> point
//    ray, which for a few km of air is dim: distant land turned darker, not hazier, and never met the
//    sky at the horizon. Dividing by (1 - transmittance) gives the radiance of the haze itself (what a
//    thick layer of the same air looks like = the horizon sky), so fog fades terrain, buildings and
//    aircraft into the sky colour of that direction (blue by day, gold toward a low sun, dark at night).
// 2. Near the ground the globe's "ground atmosphere" branch (meant for views from space) ran on every
//    tile closer than the fog range: an exposure curve in LDR, a 1.6x saturation boost in HDR, and a
//    glowing blue rim along those tiles at dusk. It now fades in with camera height (25 -> 120 km);
//    below that those tiles get the same fog as the fog tiles, so there is no seam between the two.
// 3. In HDR the ground atmosphere seen from orbit skipped the exposure curve (raw additive haze +
//    1.6x saturation): a washed-out cyan globe. It now gets exactly the LDR look (imagery back to
//    display space, haze added, exposure curve, back to linear).
import * as Cesium from "cesium";

const FOG_LINE = "vec3 fogColor = groundAtmosphereColor.rgb;";
const FOG_NEW = "vec3 fogColor = groundAtmosphereColor.rgb / max(1.0 - groundAtmosphereColor.a * 0.57735, 0.07);";
const GA_MIX = "finalColor.rgb = mix(finalColor.rgb, finalAtmosphereColor.rgb, fade);";
const GA_MIX_NEW = `
            float aeroGA = smoothstep(25000.0, 120000.0, czm_eyeHeight);
            vec3 aeroNear = finalColor.rgb;
            if (aeroGA < 0.999) {
                vec3 aeroFog = groundAtmosphereColor.rgb / max(1.0 - groundAtmosphereColor.a * 0.57735, 0.07);
                #if defined(DYNAMIC_ATMOSPHERE_LIGHTING) && (defined(ENABLE_VERTEX_LIGHTING) || defined(ENABLE_DAYNIGHT_SHADING))
                    aeroFog *= clamp(dot(normalize(czm_viewerPositionWC), atmosphereLightDirection), u_minimumBrightness, 1.0);
                #endif
                #ifndef HDR
                    aeroFog = czm_inverseGamma(czm_pbrNeutralTonemapping(aeroFog));
                #endif
                // NaN / inf guard (comparisons with NaN are false)
                if (!(aeroFog.r < 1e6 && aeroFog.g < 1e6 && aeroFog.b < 1e6 && aeroFog.r >= 0.0 && aeroFog.g >= 0.0 && aeroFog.b >= 0.0)) aeroFog = finalColor.rgb;
                aeroNear = czm_fog(v_distance, finalColor.rgb, aeroFog, czm_fogVisualDensityScalar);
            }
            finalColor.rgb = mix(aeroNear, finalAtmosphereColor.rgb, fade * aeroGA);`;
const HDR_SAT = "finalAtmosphereColor.rgb = czm_saturation(finalAtmosphereColor.rgb, 1.6);";
const HDR_NEW = "finalAtmosphereColor.rgb = pow(vec3(1.0) - exp(-fExposure * (pow(max(finalColor.rgb, vec3(0.0)), vec3(1.0 / 2.2)) + max(finalAtmosphereColor.rgb - finalColor.rgb, vec3(0.0)))), vec3(2.2));";

function edit(src, pairs) {
  let n = 0;
  for (const [a, b] of pairs) if (src.includes(a)) { src = src.replace(a, b); n++; }
  return { src, n };
}

/** Patch the globe's base fragment shader + the model atmosphere stage. Returns what was applied. */
export function patchAtmosphereShaders(globe) {
  const out = { globe: 0, model: false };
  const set = globe?._surfaceShaderSet;
  const applyGlobe = fs => {
    try {
      if (!fs || !Array.isArray(fs.sources)) return;
      const i = fs.sources.findIndex(s => typeof s === "string" && s.includes(FOG_LINE) && s.includes(GA_MIX));
      if (i >= 0 && !fs.sources[i].includes("aero-fog")) {
        const r = edit(fs.sources[i], [[FOG_LINE, `${FOG_NEW} // aero-fog`], [GA_MIX, GA_MIX_NEW], [HDR_SAT, HDR_NEW]]);
        fs.sources[i] = r.src;
        out.globe = r.n;
      }
    } catch (e) { console.warn("[atmosphere] globe shader patch skipped:", e.message); }
  };
  applyGlobe(set?.baseFragmentShaderSource);
  // Cesium rebuilds the base sources when globe.material / terrain changes: re-apply then, chaining
  // any accessor another patch (terrain relief + snow, night lights) already installed
  try {
    const prop = "baseFragmentShaderSource";
    if (set && set[prop]) {
      const d = Object.getOwnPropertyDescriptor(set, prop);
      if (d && d.set) Object.defineProperty(set, prop, { configurable: true, enumerable: true, get: d.get, set: v => { d.set.call(set, v); applyGlobe(set[prop]); } });
      else {
        let v = set[prop];
        Object.defineProperty(set, prop, { configurable: true, enumerable: true, get: () => v, set: nv => { v = nv; applyGlobe(v); } });
      }
    }
  } catch (e) { console.warn("[atmosphere] globe re-apply hook skipped:", e.message); }
  try {
    const stage = Cesium.AtmospherePipelineStage;
    const AFS = Cesium._shadersAtmosphereStageFS;
    if (stage && typeof stage.process === "function" && AFS && AFS.includes(FOG_LINE) && !stage.__aero) {
      const patched = AFS.replace(FOG_LINE, FOG_NEW);
      const process = stage.process;
      stage.process = function (renderResources, model, frameState) {
        const sb = renderResources.shaderBuilder;
        const add = sb.addFragmentLines;
        sb.addFragmentLines = function (lines) {
          if (Array.isArray(lines)) lines = lines.map(l => (l === AFS ? patched : l));
          else if (lines === AFS) lines = patched;
          return add.call(this, lines);
        };
        try { return process.call(this, renderResources, model, frameState); }
        finally { sb.addFragmentLines = add; }
      };
      stage.__aero = true;
      out.model = true;
    }
  } catch (e) { console.warn("[atmosphere] model fog patch skipped:", e.message); }
  return out;
}
