// Relief shading for the terrain. Cesium lights a heightmap globe with the ellipsoid normal only
// (ENABLE_DAYNIGHT_SHADING), so sunlit and shadowed slopes look the same. Switching the provider to
// "hasVertexNormals" would replace that whole lighting path (and the night look built on it) with
// plain Lambert vertex lighting. Instead the globe shaders get two small additions:
//   VS: GENERATE_POSITION_AND_NORMAL - Cesium's own switch that decodes our per-vertex normals
//   FS: the day/night diffuse term is multiplied by a *relative* relief factor: lit(slope) / lit(flat)
// Flat ground is therefore untouched (same colours as before), slopes facing the sun brighten a
// little, slopes facing away darken. The satellite imagery already carries baked (high-sun)
// shadows, so the factor is gentle under a high sun (no double darkening) and stronger under a low
// sun, clamped, scaled by AERO_RELIEF_K, and it fades out as the sun sets (no lit faces at night).
// Fog / ground atmosphere are applied after it, so distant relief fades into haze.
//
// The patch is applied to Cesium's base globe shader sources and re-applied whenever Cesium
// rebuilds them (globe.material / terrain changes), so it composes with other source patches.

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
`;

function patchVS(src) {
  if (!src || src._aeroRelief) return;
  if (!src.defines.includes(VS_DEFINE)) src.defines.push(VS_DEFINE);
  src._aeroRelief = true;
}

function patchFS(src, k) {
  if (!src) return false;
  const i = src.sources.findIndex(s => typeof s === "string" && s.includes(ANCHOR_DIFFUSE) && s.includes(ANCHOR_MAIN));
  if (i < 0) return false;
  let s = src.sources[i];
  if (!s.includes("aeroRelief(")) {
    s = s.replace(ANCHOR_MAIN, `${FN}\n${ANCHOR_MAIN}`).replace(ANCHOR_DIFFUSE, `${ANCHOR_DIFFUSE}${CALL}`);
    src.sources[i] = s;
  }
  src.defines = src.defines.filter(d => !/^AERO_RELIEF/.test(d));
  if (k > 0) src.defines.push("AERO_RELIEF", `AERO_RELIEF_K ${k.toFixed(3)}`);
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

/**
 * Installs the relief patch on a Cesium Globe. Returns { set(k), ok }: set() changes the strength
 * (recompiles the globe programs: call rarely).
 */
export function installRelief(globe, k = 1.0) {
  const set = globe?._surfaceShaderSet;
  if (!set || !set.baseFragmentShaderSource) return { ok: false, set() {} };
  let strength = k, ok = false;
  const apply = () => {
    patchVS(set.baseVertexShaderSource);
    ok = patchFS(set.baseFragmentShaderSource, strength);
  };
  for (const prop of ["baseVertexShaderSource", "baseFragmentShaderSource"]) {
    let v = set[prop];
    Object.defineProperty(set, prop, {
      configurable: true, enumerable: true,
      get: () => v,
      set: nv => { v = nv; try { apply(); } catch (e) { console.warn("[terrain] relief patch", e); } },
    });
  }
  apply();
  invalidate(globe);
  return {
    get ok() { return ok; },
    get k() { return strength; },
    set(nk) {
      if (Math.abs(nk - strength) < 1e-4) return;
      strength = nk;
      apply();
      invalidate(globe);
    },
  };
}
