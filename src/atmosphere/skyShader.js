// Sky dome + sun disc shaders.
//
// Cesium's SkyAtmosphere is single scattering that goes dark as soon as the sun drops behind the
// dome point (from the ground the anti-solar sky turns black with stars at -1 deg). The fragment
// shader below keeps Cesium's scattering (and its exact look from orbit) and, near the ground, adds
// what single scattering lacks: the twilight glow, the deep-blue twilight zenith, Earth's shadow and
// the Belt of Venus, a moonlit / airglow night sky, and star visibility driven by sky brightness.
// The sun quad gets a procedural, limb-darkened disc and corona tinted by the air mass.
//
// Both programs are built once (same Cesium defines), parameters are uniforms: the sun moving never
// recompiles anything. Installed by wrapping the update() of the existing objects.
import * as Cesium from "cesium";

const SKY_FS = /* glsl */ `
in vec3 v_outerPositionWC;
uniform vec3 u_hsbShift;
uniform vec4 u_aeroA; // x ground blend (1 near ground .. 0 in space), y star visibility, z belt, w twilight glow
uniform vec4 u_aeroB; // rgb twilight glow colour, w sun elevation (rad) at the observer
uniform vec4 u_aeroC; // rgb night sky colour, w twilight zenith strength
uniform vec4 u_aeroD; // rgb belt colour, w Earth's shadow top (rad)
uniform vec4 u_aeroE; // x moon aureole strength, y daytime horizon neutralisation
#ifndef PER_FRAGMENT_ATMOSPHERE
in vec3 v_mieColor;
in vec3 v_rayleighColor;
in float v_opacity;
in float v_translucent;
#endif
float azK0(float cosAz) { return exp(-(1.0 - cosAz) * 2.0); }
#ifdef HDR
vec3 aeroLin(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
#else
vec3 aeroLin(vec3 c) { return c; }
#endif

void main(void)
{
    float lightEnum = u_radiiAndDynamicAtmosphereColor.z;
    vec3 lightDirection = czm_getDynamicAtmosphereLightDirection(v_outerPositionWC, lightEnum);
    vec3 mieColor;
    vec3 rayleighColor;
    float opacity;
    float translucent;
    #ifdef PER_FRAGMENT_ATMOSPHERE
        computeAtmosphereScattering(v_outerPositionWC, lightDirection, rayleighColor, mieColor, opacity, translucent);
    #else
        mieColor = v_mieColor;
        rayleighColor = v_rayleighColor;
        opacity = v_opacity;
        translucent = v_translucent;
    #endif
    vec4 color = computeAtmosphereColor(v_outerPositionWC, lightDirection, rayleighColor, mieColor, opacity);
    #ifndef HDR
        color.rgb = czm_pbrNeutralTonemapping(color.rgb);
        color.rgb = czm_inverseGamma(color.rgb);
    #endif
    #ifdef COLOR_CORRECT
        color.rgb = czm_applyHSBShift(color.rgb, u_hsbShift, true);
    #endif

    vec4 cesium = color;
    if (translucent == 0.0) {
        cesium.a = mix(color.b, 1.0, color.a) * smoothstep(0.0, 1.0, czm_morphTime);
    }
    float g = u_aeroA.x;
    if (g < 0.001 || translucent != 0.0) {
        out_FragColor = cesium;
        return;
    }

    vec3 up = normalize(czm_viewerPositionWC);
    vec3 v = normalize(v_outerPositionWC - czm_viewerPositionWC);
    vec3 s = czm_sunDirectionWC;
    float sinPhi = dot(v, up);
    float phi = asin(clamp(sinPhi, -1.0, 1.0));
    vec3 vh = v - up * sinPhi;
    vec3 sh = s - up * dot(s, up);
    float cosAz = dot(vh, sh) / max(length(vh) * length(sh), 1e-5); // 1 toward the sun azimuth
    float e = u_aeroB.w;
    float ph = max(phi, 0.0);

    // Cesium's colour with the observer's day/night instead of the dome point's: the sky stays lit
    // through sunset; at night the scattering itself is ~0 anyway.
    vec3 sky = color.rgb;

    // daytime horizon: single scattering paints the low sky yellow-green (Mie of reddened light on top
    // of Rayleigh blue); real skies are a bright, slightly cool white there (multiple scattering)
    if (u_aeroE.y > 0.0) {
        float hz = u_aeroE.y * exp(-ph / 0.09) * (1.0 - 0.6 * azK0(cosAz));
        float l = dot(sky, vec3(0.2126, 0.7152, 0.0722));
        sky = mix(sky, l * vec3(0.93, 0.98, 1.10), hz);
    }

    // twilight glow: warm band on the sun-side horizon, fading with altitude and azimuth
    float azK = exp(-(1.0 - cosAz) * 1.35);
    float glow = u_aeroA.w * azK * exp(-ph / mix(0.035, 0.085, azK)) * (0.35 + 0.65 * smoothstep(-0.04, 0.02, phi));
    sky += aeroLin(u_aeroB.rgb) * glow;
    // twilight zenith: deep blue that the planet-shadowed single scattering leaves black
    float zen = u_aeroC.w * (0.45 + 0.55 * smoothstep(0.0, 1.0, ph)) * (0.75 + 0.25 * azK);
    sky = sky * (1.0 - 0.35 * zen * smoothstep(0.05, 0.6, ph)) + aeroLin(vec3(0.05, 0.12, 0.36)) * zen;

    // Earth's shadow (blue-grey band on the anti-solar horizon) + Belt of Venus (pink band above it)
    float anti = smoothstep(-0.25, 0.9, -cosAz);
    float belt = u_aeroA.z * (0.35 + 0.65 * anti);
    if (belt > 0.001) {
        float top = u_aeroD.w;
        float inShadow = 1.0 - smoothstep(top - 0.012, top + 0.02, phi);
        vec3 shadowCol = aeroLin(vec3(0.20, 0.25, 0.42)) * (0.55 + 0.45 * smoothstep(-0.02, top, phi));
        sky = mix(sky, shadowCol, belt * inShadow * 0.75);
        float band = exp(-pow((phi - top - 0.075) / 0.07, 2.0));
        sky = mix(sky, aeroLin(u_aeroD.rgb), belt * band * 0.55);
    }

    // moon aureole: soft glow around the moon (forward scattering in the haze)
    if (u_aeroE.x > 0.0) {
        vec3 m = normalize(czm_inverseViewRotation * czm_moonDirectionEC);
        float ang = acos(clamp(dot(v, m), -1.0, 1.0));
        sky += aeroLin(vec3(0.55, 0.62, 0.78)) * u_aeroE.x * (0.6 * exp(-ang / 0.012) + 0.25 * exp(-ang / 0.06) + 0.08 * exp(-ang / 0.25));
    }

    // night: airglow / moonlit sky, brighter toward the horizon
    vec3 night = aeroLin(u_aeroC.rgb) * (1.0 + 0.8 * exp(-ph / 0.18));
    sky = max(sky, night);

    // star visibility from the sky brightness (and the twilight / moon state)
    #ifdef HDR
        float lum = pow(max(dot(sky, vec3(0.2126, 0.7152, 0.0722)), 0.0), 1.0 / 2.2);
    #else
        float lum = dot(sky, vec3(0.2126, 0.7152, 0.0722));
    #endif
    float T = u_aeroA.y * (1.0 - smoothstep(0.035, 0.32, lum));
    float a = 1.0 - T;
    #ifdef HDR
        vec4 mine = vec4(sky / max(a, 1e-3), a);
    #else
        vec4 mine = vec4(min(sky / max(a, 1e-3), vec3(1.0)), a);
    #endif
    // from the ground blend to Cesium's own result towards space (premultiplied)
    vec3 pm = mix(cesium.rgb * cesium.a, mine.rgb * mine.a, g);
    float pa = mix(cesium.a, mine.a, g);
    out_FragColor = vec4(pm / max(pa, 1e-4), pa * smoothstep(0.0, 1.0, czm_morphTime));
}
`;

const SUN_FS = /* glsl */ `
uniform vec4 u_aeroSunA; // rgb disc colour, w disc radius (texture space)
uniform vec4 u_aeroSunB; // rgb corona colour, w corona strength
uniform vec4 u_aeroSunC; // x corona falloff, y halo falloff (disc radii), z halo strength, w disc visibility
in vec2 v_textureCoordinates;
void main()
{
    vec2 p = v_textureCoordinates - vec2(0.5);
    float rp = length(p);
    float r = rp / u_aeroSunA.w;
    float aa = max(fwidth(r), 1e-3) * 1.2;
    float disc = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
    float mu = sqrt(max(1.0 - r * r, 0.0));
    float limb = 1.0 - 0.38 * (1.0 - pow(mu, 0.55));
    float d = max(r - 1.0, 0.0);
    float edge = 1.0 - smoothstep(0.62, 1.0, rp * 2.0);
    float corona = (u_aeroSunB.w * exp(-d / u_aeroSunC.x) + u_aeroSunC.z * exp(-d / u_aeroSunC.y)) * edge;
    // drawn with additive blending: the disc is always brighter than the sky behind it
    float dv = disc * u_aeroSunC.w;
    float ca = corona * (1.0 - disc) * u_aeroSunC.w;
    vec3 rgb = u_aeroSunA.rgb * limb * dv + u_aeroSunB.rgb * ca;
    out_FragColor = czm_gammaCorrect(vec4(rgb, 1.0));
}
`;

/**
 * Install the sky + sun shaders. `U` holds the uniform values (Cartesian4s) that env.js updates
 * each frame: { skyA, skyB, skyC, skyD, sunA, sunB, sunC }.
 */
export function installSkyShaders(scene, U) {
  const out = { sky: false, sun: false };
  const ShaderSource = Cesium.ShaderSource, ShaderProgram = Cesium.ShaderProgram;
  const AC = Cesium._shadersAtmosphereCommon, SAC = Cesium._shadersSkyAtmosphereCommon, SVS = Cesium._shadersSkyAtmosphereVS;
  const sky = scene.skyAtmosphere;
  if (sky && ShaderSource && ShaderProgram && AC && SAC && SVS && !sky.__aero) {
    sky.__aero = true;
    const update = sky.update;
    const progs = new Map();
    sky.update = function (frameState, globe) {
      const cmd = update.call(this, frameState, globe);
      if (!cmd) return cmd;
      // A/B switch for frame-cost measurements (debug only): Cesium's own sky program
      if (this.__aeroOff) { if (this._spSkyAtmosphere && cmd.shaderProgram !== this._spSkyAtmosphere) cmd.shaderProgram = this._spSkyAtmosphere; return cmd; }
      const flags = this._flags | 0;
      let prog = progs.get(flags);
      if (!prog) {
        const defines = [];
        if (flags & 1) defines.push("COLOR_CORRECT");
        if (flags & 4) defines.push("PER_FRAGMENT_ATMOSPHERE");
        if (flags & 8) defines.push("GLOBE_TRANSLUCENT");
        prog = ShaderProgram.fromCache({
          context: frameState.context,
          vertexShaderSource: new ShaderSource({ defines, sources: [AC, SAC, SVS] }),
          fragmentShaderSource: new ShaderSource({ defines, sources: [AC, SAC, SKY_FS] }),
        });
        progs.set(flags, prog);
        const um = cmd.uniformMap;
        um.u_aeroA = () => U.skyA; um.u_aeroB = () => U.skyB; um.u_aeroC = () => U.skyC; um.u_aeroD = () => U.skyD; um.u_aeroE = () => U.skyE;
      }
      if (cmd.shaderProgram !== prog) cmd.shaderProgram = prog;
      return cmd;
    };
    out.sky = true;
  }
  const sun = scene.sun;
  const SVSun = Cesium._shadersSunVS;
  if (sun && SVSun && !sun.__aero) {
    sun.__aero = true;
    const update = sun.update;
    let prog = null;
    sun.update = function (frameState, passState, useHdr) {
      const cmds = update.call(this, frameState, passState, useHdr);
      const dc = cmds?.drawCommand;
      if (dc && dc.shaderProgram) {
        if (!prog) {
          prog = ShaderProgram.fromCache({ context: frameState.context, vertexShaderSource: SVSun, fragmentShaderSource: SUN_FS, attributeLocations: { direction: 0 } });
          dc.renderState = Cesium.RenderState.fromCache({ blending: Cesium.BlendingState.ADDITIVE_BLEND });
          const um = dc.uniformMap;
          um.u_aeroSunA = () => U.sunA; um.u_aeroSunB = () => U.sunB; um.u_aeroSunC = () => U.sunC;
        }
        if (dc.shaderProgram !== prog) dc.shaderProgram = prog;
      }
      return cmds;
    };
    out.sun = true;
  }
  return out;
}
