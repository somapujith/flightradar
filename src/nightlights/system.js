// Night side of the globe, crisp at every zoom:
//   orbit      NASA Black Marble (full image: lights + moonlit navy land), only where its ~500 m
//              texels are not magnified
//   regional   Black Marble lights only (soft-keyed) over the dimmed satellite ground
//   below      procedural lights painted from OpenFreeMap vector tiles (roads, buildings, airports),
//              cross-faded in exactly when Black Marble texels would grow past ~1.5 screen px
// All three are imagery layers drawn only on the night side (dayAlpha 0 / nightAlpha 1 under the
// sun; under env.js' close-range light from above (twilight sky / moon) every pixel is "day" for
// the globe shader, so the local night factor drives dayAlpha instead). Each layer's brightness is
// normalised per frame against the light that the globe shader multiplies the night side with (and
// the LDR / HDR pipeline), so the lights look the same under any sun / moon / quality setting.
// Everything here runs from its own scene.preUpdate listener.
import * as Cesium from "cesium";
import { quality } from "../core/quality.js";
import { sunElevation, smoothstep, clamp } from "../core/geo.js";
import { LightsProvider, BlackMarbleProvider, pump, backlog, stats } from "./providers.js";
import { installNightPatch } from "./globePatch.js";

const R = 6378137;
const BM_TEXEL_EQ = (2 * Math.PI * R) / (256 * 256); // Black Marble level-8 texel at the equator (m)
// exposure targets, K = light the globe shader applies to the night side (normalised out per frame):
//   LDR: displayed = 1 - exp(-2 K b c)            (globe shader exposure)
//   HDR: displayed = tonemap(K b c^2.2)^(1/2.2)    (imagery linearised; post tonemapper + gamma)
const EXPOSE = { vec: 1.45, bm: 0.8, vecHdr: 1.8, bmHdr: 0.9 };
const BM_GAMMA = 0.75; // Black Marble contrast curve (crisp point lights, deep navy land)
const KEEP_MS = 9000; // after night / the user switch turns the lights off, tiles stay loaded this long

export class NightLights {
  constructor(radar) {
    this.R = radar;
    this.viewer = radar.viewer;
    this.scene = this.viewer.scene;
    this.layers = this.viewer.imageryLayers;
    this.ctx = radar.ctx;
    this.enabled = true;
    this.hide = new Set(); // diagnostics: layer keys forced off (window.__nightlights.sys.hide)
    this.info = {};
    const tier = quality.tier;
    const scene0 = this.scene;
    this.vecProvider = new LightsProvider({ tileSize: tier >= 2 ? 512 : 256, q: tier, maximumLevel: tier >= 1 ? 18 : 17 });
    // no procedural tiles for the huge terrain tiles of levels 0-2 (only ever ancestors / LOD
    // fallbacks once the camera is low enough for this layer): otherwise showing the layer would
    // request hundreds of level-5 tiles across the whole globe for them. Level-3 tiles are drawn
    // only > ~4500 km away, i.e. never while this layer is visible: no coverage edge at the horizon.
    this.vec = mkLayer(this.vecProvider, { minimumTerrainLevel: 3 });
    // per-fragment sun mask + light-colour neutral lamps (see globePatch.js)
    this.patch = installNightPatch(this.scene.globe);
    this.frame = 0;
    this.bmLights = mkLayer(new BlackMarbleProvider(true));
    this.bmFull = mkLayer(new BlackMarbleProvider(false));
    for (const l of [this.bmLights, this.bmFull]) {
      l.gamma = scene0.highDynamicRange ? 1 : BM_GAMMA; // crisp point lights, deep navy ground (LDR; see update())
      l.contrast = 1.15;
      l.saturation = 0.7;
    }
    this.vec.saturation = 1.12;
    // stack: base satellite < procedural lights < Black Marble lights < Black Marble full
    const at = Math.max(0, this.layers.indexOf(radar.ctx?.env?.layers?.base ?? this.layers.get(0))) + 1;
    this.layers.add(this.bmFull, at);
    this.layers.add(this.bmLights, at);
    this.layers.add(this.vec, at);
    this.offQ = quality.on(t => {
      this.vecProvider.tileSize = t >= 2 ? 512 : 256;
      this.vecProvider.q = t;
    });
    this.scene.preUpdate.addEventListener(this.update, this);
  }

  setEnabled(v) { this.enabled = !!v; }

  update() {
    const scene = this.scene, cam = scene.camera;
    const now = performance.now();
    // hand finished tiles to Cesium at a bounded rate (texture uploads); a backlog drains faster
    const base = this.vecProvider.tileSize >= 512 ? 4 : 8;
    pump(Math.min(base * 4, base + Math.floor(backlog() / 3)));

    const c = cam.positionCartographic;
    const H = Math.max(1, c.height);
    const latR = c.latitude;
    const env = this.ctx?.env;
    const enabled = this.enabled && env?.lightsEnabled !== false && scene.globe?.show !== false;

    // is any night visible? sun elevation under the camera vs. the angular radius of the visible disc
    const t = Date.now() + (env?.offsetHours || 0) * 3600e3;
    const sunEl = sunElevation(t, latR * 57.29578, c.longitude * 57.29578);
    const horizon = Math.acos(R / (R + H)) * 57.29578;
    // (lights come on below -2 deg sun: the darkest visible point is ~horizon below the nadir's)
    const nightVisible = sunEl < horizon - 1;
    if ((++this.frame & 127) === 0) this.patch.check();
    const patched = this.patch.ok;

    // Black Marble magnification: ground size of one screen pixel at the nearest visible ground
    // (the bottom screen edge, or the nadir when it is on screen) vs. a Black Marble texel there
    const fr = cam.frustum;
    const fovy = fr.fovy ?? fr.fov ?? 1;
    const below = -cam.pitch + fovy / 2; // angle of the bottom screen ray below the horizontal
    const dNear = below >= Math.PI / 2 - 1e-3 ? H : H / Math.sin(Math.max(below, 0.05));
    const bufH = scene.drawingBufferHeight || scene.canvas.height || 900;
    const pxGround = (dNear * 2 * Math.tan(fovy / 2)) / bufH;
    const texel = BM_TEXEL_EQ * Math.cos(latR);
    const mag = texel / pxGround; // screen px per Black Marble texel

    // full Black Marble (navy land + lights) wherever it is not magnified, then its lights alone
    // over the satellite ground, then the procedural lights - each hand-over a cross-fade
    const fFull = 1 - smoothstep(0.85, 1.2, mag);
    const fBmL = 1 - smoothstep(1.05, 1.5, mag);
    const fVec = smoothstep(0.95, 1.4, mag);

    // light the globe shader multiplies imagery with (czm_lightColor: colour x intensity, max 1)
    const L = scene.light;
    const sunMode = L instanceof Cesium.SunLight;
    const lc = L?.color || Cesium.Color.WHITE, li = L?.intensity ?? 1;
    let r = lc.red * li, g = lc.green * li, b = lc.blue * li;
    const mx = Math.max(r, g, b);
    if (mx > 1) { r /= mx; g /= mx; b /= mx; }
    // globe shader: diffuse = clamp(5 n.l + 0.3): the night side gets the 0.3 floor; the light from
    // above (moon / twilight sky, env.js) lights the ground at its own elevation
    let amb = 0.3;
    if (!sunMode && L?.direction) {
      const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, scratchUp);
      amb = clamp(-5 * Cesium.Cartesian3.dot(L.direction, up) + 0.3, 0.3, 1);
    }
    // patched globe: the lamps' colour is divided by the light colour per channel in the shader, so
    // only the diffuse factor is left to undo; stock globe: normalise by the light's luminance
    const K = Math.max(0.02, patched ? amb : amb * (0.2126 * r + 0.7152 * g + 0.0722 * b));
    // dusk: lights fade in from -2 deg sun to full at -6 deg (per fragment when patched; this global
    // factor serves the light-from-above mode, where the shader sees "day" everywhere, and the
    // unpatched fallback for close views)
    const dusk = smoothstep(-2, -6, sunEl);

    // visible (alpha > 0) and "loaded" (show: tiles requested). A layer starts loading a little
    // before it fades in and unloads a little after (hysteresis on the same measures, so nothing
    // loads far from where it is needed - hidden layers request no tiles); night / user switches
    // unload after KEEP_MS.
    const vis = { vec: fVec > 0, bmLights: fBmL > 0 && fFull < 0.999, bmFull: fFull > 0 };
    const near = {
      vec: mag > (this.vec.show ? 0.6 : 0.75),
      bmLights: mag < (this.bmLights.show ? 2.2 : 1.8) && mag > (this.bmLights.show ? 0.6 : 0.75),
      bmFull: mag < (this.bmFull.show ? 1.6 : 1.3),
    };
    const on = enabled && nightVisible;
    if (on) this.lastOn = now;
    const keep = on || now - (this.lastOn || 0) < KEEP_MS;
    const alpha = { vec: fVec, bmLights: fBmL, bmFull: fFull };
    for (const k of ["vec", "bmLights", "bmFull"]) {
      const layer = this[k];
      const show = keep && near[k] && !this.hide.has(k);
      if (layer.show !== show) layer.show = show;
      // alpha 0 = skipped by the globe shader (tiles stay loaded); never exactly 1 so the shader
      // variant does not flip as layers fade
      let a = on && vis[k] ? Math.min(0.999, alpha[k]) : 0;
      layer.nightAlpha = 0.999;
      if (patched) layer.dayAlpha = sunMode ? -1 : -2 - 0.999 * dusk;
      else {
        layer.dayAlpha = sunMode ? 0 : 0.999 * dusk;
        if (sunMode) a *= dusk + (1 - dusk) * smoothstep(2e5, 1.5e6, H); // close views: whole view ~ one sun height
      }
      layer.alpha = a;
    }
    // HDR (post add-on, quality >= medium): the globe linearises imagery (c^2.2) - but only while NO
    // layer on a tile has gamma != 1: Cesium's APPLY_GAMMA replaces that linearisation for every
    // layer of the tile, so the satellite base under Black Marble would turn pale cyan by day.
    // Black Marble therefore keeps gamma exactly 1 in HDR (its contrast comes from the HDR curve).
    const hdr = scene.highDynamicRange;
    // like a camera's auto-exposure, regional views (sub-pixel lights) are exposed a little longer;
    // one uniform for the whole layer, so this never creates seams between tiles
    const longer = 1 + 0.9 * smoothstep(3e4, 4e5, H);
    this.vec.brightness = ((hdr ? EXPOSE.vecHdr : EXPOSE.vec) * longer) / K;
    // the light from above is bluish (moon / twilight sky): a little extra saturation keeps sodium
    // lights orange (never exactly 1: no shader variant switch)
    this.vec.saturation = patched || sunMode ? (hdr ? 1.03 : 1.1) : (hdr ? 1.18 : 1.3);
    const bmB = (hdr ? EXPOSE.bmHdr : EXPOSE.bm) / K;
    const bmG = hdr ? 1 : BM_GAMMA;
    for (const l of [this.bmLights, this.bmFull]) { l.brightness = bmB; l.gamma = bmG; l.saturation = hdr ? 0.6 : 0.7; }

    if (this.debug) try { this.debug(this); } catch { /* diagnostics only */ }
    if (now - (this.info.t || 0) > 500) {
      this.info = {
        t: now, H: Math.round(H), mag: +mag.toFixed(2), K: +K.toFixed(3), sunMode, hdr, patched, sunEl: +sunEl.toFixed(1),
        alpha: { vec: +this.vec.alpha.toFixed(2), bmLights: +this.bmLights.alpha.toFixed(2), bmFull: +this.bmFull.alpha.toFixed(2) },
        show: { vec: this.vec.show, bmLights: this.bmLights.show, bmFull: this.bmFull.show },
        tileSize: this.vecProvider.tileSize,
        stats: { ...stats, paintAvg: stats.tiles ? +(stats.paintMs / (stats.tiles + stats.empty)).toFixed(1) : 0 },
      };
    }
  }

  destroy() {
    this.scene.preUpdate.removeEventListener(this.update, this);
    this.offQ?.();
    for (const l of [this.vec, this.bmLights, this.bmFull]) this.layers.remove(l, true);
  }
}

function mkLayer(provider, opts) {
  const l = new Cesium.ImageryLayer(provider, { show: false, ...opts });
  l.alpha = 0;
  l.dayAlpha = 0;
  l.nightAlpha = 0.999;
  l.minificationFilter = Cesium.TextureMinificationFilter.LINEAR; // -> mipmapped (power-of-two tiles)
  l.magnificationFilter = Cesium.TextureMagnificationFilter.LINEAR;
  return l;
}

const scratchUp = new Cesium.Cartesian3();
