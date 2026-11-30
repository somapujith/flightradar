import * as Cesium from "cesium";
import { quality } from "./quality.js";
import { installPrewarm } from "./prewarm.js";
import { installFrameGovernor } from "./frameGovernor.js";
import { patchAtmosphereShaders } from "../atmosphere/globePatch.js";

// Where Esri has no imagery at a zoom level (z18/z19 over much of the world outside cities, oceans),
// it answers with a grey "Map data not yet available" tile (HTTP 200, byte-identical everywhere).
// Discard it (pixel match against a known-missing tile) so Cesium keeps showing the sharpest real
// parent imagery instead - what Cesium's own ArcGisMapServerImageryProvider does.
const ESRI_IMAGERY = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/";
const esriMissingTilePolicy = () => new Cesium.DiscardMissingTileImagePolicy({
  missingImageUrl: `${ESRI_IMAGERY}19/0/0`, // Arctic Ocean corner at z19: always the placeholder
  pixelsToCheck: [new Cesium.Cartesian2(0, 0), new Cesium.Cartesian2(200, 20), new Cesium.Cartesian2(20, 200), new Cesium.Cartesian2(80, 110), new Cesium.Cartesian2(160, 130)],
  disableCheckIfAllPixelsAreTransparent: true,
});

export const MAP_STYLES = {
  satellite: () => new Cesium.UrlTemplateImageryProvider({
    url: `${ESRI_IMAGERY}{z}/{y}/{x}`,
    maximumLevel: 19, credit: "Imagery © Esri, Maxar, Earthstar Geographics",
    tileDiscardPolicy: esriMissingTilePolicy(),
  }),
  // Esri Dark Gray Canvas (keyless, same provider as the imagery). CARTO's dark_all basemap now
  // answers every request without an API key with an "API KEY REQUIRED" tile.
  dark: () => new Cesium.UrlTemplateImageryProvider({
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    maximumLevel: 16, credit: "Base map © Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community",
  }),
};

export function createViewer(container) {
  const token = import.meta.env.VITE_CESIUM_ION_TOKEN;
  if (token) Cesium.Ion.defaultAccessToken = token;
  // A bare CesiumWidget, not a Viewer: the app shows none of the Viewer's widgets (animation, timeline,
  // geocoder, pickers, info box, ...) and only uses what the widget has itself (scene, camera, clock,
  // imageryLayers, render loop, credits). Saves ~0.25 MB of JS + 22 kB of CSS, and the Viewer's
  // per-tick clock view-model / per-frame layout work.
  const viewer = new Cesium.CesiumWidget(container, {
    baseLayer: new Cesium.ImageryLayer(MAP_STYLES.satellite()),
    // MSAA from the start at the tier's sample count (src/post/builtins.js keeps it tiered: 1 / 2 / 4 / 4)
    // - a phone at the low tier never allocates 4x multisample buffers it would drop a moment later
    scene3DOnly: true, shadows: true, msaaSamples: [1, 2, 4, 4][quality.tier] ?? 4, requestRenderMode: false,
    contextOptions: { webgl: { alpha: false, antialias: true, powerPreference: "high-performance" } },
  });
  const scene = viewer.scene, globe = scene.globe;
  // fog colour = the haze's own radiance, no space-view haze pass close to the ground, HDR orbit look
  // (one-time source edits before the first frame: no recompiles; see src/atmosphere/globePatch.js)
  const patched = patchAtmosphereShaders(globe);
  if (!patched.globe || !patched.model) console.warn("[viewer] atmosphere shader patch partial", patched);
  // credits: the widget's own .cesium-widget-credits element is styled by src/style.css (a bare
  // widget's creditContainer is the whole widget element: no class on it)
  globe.enableLighting = true;
  globe.dynamicAtmosphereLighting = true;
  globe.dynamicAtmosphereLightingFromSun = true;
  globe.showGroundAtmosphere = true;
  globe.depthTestAgainstTerrain = true;
  globe.maximumScreenSpaceError = 1.6;
  globe.tileCacheSize = 600;
  globe.preloadSiblings = true;
  // keep the day/night shading at every zoom level (defaults switch it off below 10,000 km)
  globe.lightingFadeOutDistance = 1;
  globe.lightingFadeInDistance = 2;
  // ground-atmosphere "night darkness" would paint over the night side (and the city lights) when
  // seen from altitude: push its fade range beyond any camera distance so the imagery stays visible
  globe.nightFadeOutDistance = 1e9;
  globe.nightFadeInDistance = 1.1e9;
  globe.atmosphereLightIntensity = 6.5; // ground haze seen from orbit: thin, not milky
  globe.baseColor = Cesium.Color.fromBytes(8, 14, 24);
  scene.fog.enabled = true;
  scene.fog.density = 1.6e-4;
  scene.skyAtmosphere.show = true;
  scene.sun.show = true;
  scene.moon.show = true;
  scene.highDynamicRange = false;
  setupSpace(viewer);
  scene.postProcessStages.fxaa.enabled = true;
  scene.screenSpaceCameraController.minimumZoomDistance = 8;
  scene.screenSpaceCameraController.maximumZoomDistance = 3.5e7;
  scene.screenSpaceCameraController.enableCollisionDetection = true;
  const sm = scene.shadowMap;
  sm.softShadows = true;
  sm.size = quality.tier === 0 ? 1024 : 2048; // tiered from here on by core/env.js (SHADOW_TIER)
  sm.maximumDistance = 4000;
  sm.darkness = 0.45;
  globe.shadows = Cesium.ShadowMode.RECEIVE_ONLY;
  // async (KHR_parallel_shader_compile) shader linking, program retention and the pre-warm queue
  try { installPrewarm(viewer); } catch (e) { console.warn("[viewer] prewarm unavailable:", e.message); }
  applyResolution(viewer);
  // 60 fps cap, ~30 fps while nothing needs smoothness, resize on ResizeObserver instead of a
  // per-frame layout read (src/core/frameGovernor.js)
  try { installFrameGovernor(viewer); } catch (e) { console.warn("[viewer] frame governor unavailable:", e.message); }

  const layers = viewer.imageryLayers;
  const base = layers.get(0);
  base.dayAlpha = 1.0;
  base.nightAlpha = 0.12;
  // No night city-lights layer: the public Black Marble imagery tops out at ~600 m/px and looked
  // blocky and blurred when zoomed in (removed at the user's request). The night side is the dimmed
  // satellite base map instead.
  const nightLights = null;
  return { viewer, layers: { base, nightLights, style: "satellite" } };
}

/** Phones / tablets: render pixel ratio from quality.res (tier cap + fps adaptation, see
 *  core/quality.js). With Cesium's default useBrowserRecommendedResolution the canvas is sized in
 *  CSS pixels, so resolutionScale is the effective device-pixel ratio. Desktop (res null) keeps 1. */
function applyResolution(viewer) {
  const set = r => {
    if (!(r > 0)) return;
    const v = Math.round(r * 100) / 100;
    if (viewer.resolutionScale !== v) viewer.resolutionScale = v;
  };
  set(quality.res);
  quality.onRes(set);
}

// ---------------------------------------------------------------------------- space look
// Google-Earth-like view from orbit: a crisp, calm starfield with the Milky Way, a thin blue limb.
function setupSpace(viewer) {
  const scene = viewer.scene;
  // Star field: NASA SVS "Deep Star Maps 2020" (public domain), built by scripts/build-sky.mjs -
  // replaces Cesium's soft, JPEG-noisy 1k Tycho sky box. Not on the startup path: a plain black sky
  // until the globe has drawn its first tiles, then the faces load in the background and fade in.
  const old = scene.skyBox;
  scene.skyBox = undefined; // the default Tycho box never loads (it is only fetched on first update)
  if (old && !old.isDestroyed?.()) old.destroy();
  const credit = new Cesium.Credit(
    'Stars: <a href="https://svs.gsfc.nasa.gov/4851" target="_blank" rel="noopener">NASA/GSFC Scientific Visualization Studio</a>, Gaia DR2: ESA/Gaia/DPAC', false);
  viewer.creditDisplay.addStaticCredit(credit);
  scheduleStars(viewer, credit);

  // thin, saturated blue limb (sky atmosphere = the rim seen against space)
  const sky = scene.skyAtmosphere;
  sky.atmosphereLightIntensity = 40;
  sky.atmosphereMieCoefficient = new Cesium.Cartesian3(12e-6, 12e-6, 12e-6);
  sky.atmosphereMieAnisotropy = 0.92;
  sky.atmosphereRayleighScaleHeight = 9000;
  sky.hueShift = 0.0;
  sky.saturationShift = 0.08;
  sky.brightnessShift = 0.0;
  sky.perFragmentAtmosphere = true; // smooth gradient across the limb (no per-vertex banding)
  // larger sun quad: room for the corona drawn by src/atmosphere/skyShader.js (set once: a change
  // re-renders the sun texture). Sky, sun disc, haze and light are then driven by core/env.js.
  scene.sun.glowFactor = 2.5;
}

// ---------------------------------------------------------------------------- star field
// public/sky/<size>/<face>.<avif|webp> (scripts/build-sky.mjs): 2048 px faces (~2.2 MB AVIF, about
// 1:1 texels to pixels on a desktop view, ~100 MB of GPU memory as RGBA), 1024 px on phones and the
// low tier (~0.6 MB, ~25 MB GPU). AVIF where the browser decodes it, else WebP. The blob gets its
// type from the extension (some static servers send image/avif / webp as octet-stream).
const SKY_FACES = { positiveX: "px", negativeX: "nx", positiveY: "py", negativeY: "ny", positiveZ: "pz", negativeZ: "nz" };
const SKY_FADE_MS = 1200;
const AVIF_PROBE = "data:image/avif;base64,AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAAB0AAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgSACAAAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAAlbWRhdBIACgc4AAaQENBpMhAZQmMEwAA0AACQQM6Xt10S";

/** start loading once the globe has drawn its first tiles (6 s at the latest), in an idle slice */
function scheduleStars(viewer, credit) {
  const scene = viewer.scene, t0 = performance.now();
  let frames = 0, off = null;
  const go = () => loadStars(viewer, credit).catch(e => console.warn("[viewer] star field:", e?.message || e));
  off = scene.postRender.addEventListener(() => {
    const t = performance.now() - t0;
    if (++frames < 3 || !((scene.globe.tilesLoaded && t > 800) || t > 6000)) return;
    off(); off = null;
    if (window.requestIdleCallback) window.requestIdleCallback(go, { timeout: 1500 }); else setTimeout(go, 50);
  });
}

async function loadStars(viewer, credit) {
  const scene = viewer.scene;
  const size = quality.device === "phone" || quality.tier === 0 ? 1024 : 2048;
  const base = `${import.meta.env.BASE_URL || "/"}sky/${size}/`;
  const bitmaps = await Cesium.Resource.supportsImageBitmapOptions().catch(() => false);
  const formats = (await decodes(AVIF_PROBE)) ? ["avif", "webp"] : ["webp"];
  let faces = null;
  for (const fmt of formats) {
    const got = await Promise.allSettled(Object.values(SKY_FACES).map(f => loadFace(`${base}${f}.${fmt}`, `image/${fmt}`, bitmaps)));
    const bad = got.find(r => r.status === "rejected");
    if (!bad) { faces = got.map(r => r.value); break; }
    for (const r of got) r.value?.close?.();
    console.warn(`[viewer] star field ${fmt}:`, bad.reason?.message || bad.reason);
  }
  if (viewer.isDestroyed()) { for (const f of faces || []) f.close?.(); return; }
  let sky;
  if (faces) {
    sky = new Cesium.SkyBox({ sources: Object.fromEntries(Object.keys(SKY_FACES).map((k, i) => [k, faces[i]])) });
  } else { // keep a sky: Cesium's stock Tycho box
    viewer.creditDisplay.removeStaticCredit(credit);
    sky = Cesium.SkyBox.createEarthSkyBox();
  }
  fadeIn(sky, () => { for (const f of faces || []) f.close?.(); });
  const old = scene.skyBox;
  scene.skyBox = sky;
  if (old && old !== sky && !old.isDestroyed?.()) old.destroy();
}

const decodes = src => new Promise(res => {
  const img = new Image();
  img.onload = () => res(img.width > 0);
  img.onerror = () => res(false);
  img.src = src;
});

/** one cube face, oriented like Cesium's own loadCubeMap (ImageBitmap pre-flipped; an <img> is
 *  flipped on upload by the cube map's UNPACK_FLIP_Y) */
async function loadFace(url, type, bitmaps) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const blob = new Blob([await r.arrayBuffer()], { type });
  if (bitmaps) return createImageBitmap(blob, { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "default" });
  const u = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = u;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(u), 30000); }
}

/** Fades the sky box in over SKY_FADE_MS from the first frame it draws (no pop on a black sky):
 *  its command is drawn with a constant-alpha blend against the cleared (black) background, then
 *  gets its stock render state back. onUploaded: the cube map exists (the decoded faces can go). */
function fadeIn(sky, onUploaded) {
  const update = sky.update;
  const states = new Map();
  let start = 0, stock = null;
  sky.update = function (frameState, useHdr) {
    const cmd = update.call(this, frameState, useHdr);
    if (!cmd) return cmd; // faces not uploaded yet / not the render pass
    const now = performance.now();
    if (!start) { start = now; try { onUploaded?.(); } catch { /* ignore */ } }
    if (!stock) stock = cmd.renderState;
    const k = Math.min(1, (now - start) / SKY_FADE_MS);
    if (k >= 1) { cmd.renderState = stock; delete sky.update; return cmd; }
    const a = Math.max(1, Math.round(k * k * (3 - 2 * k) * 64)) / 64;
    let rs = states.get(a);
    if (!rs) {
      const B = Cesium.BlendFunction, E = Cesium.BlendEquation;
      rs = Cesium.RenderState.fromCache({
        depthTest: { enabled: false }, depthMask: false,
        blending: {
          enabled: true, color: { red: 0, green: 0, blue: 0, alpha: a },
          equationRgb: E.ADD, equationAlpha: E.ADD,
          functionSourceRgb: B.CONSTANT_ALPHA, functionDestinationRgb: B.ONE_MINUS_CONSTANT_ALPHA,
          functionSourceAlpha: B.ONE, functionDestinationAlpha: B.ONE_MINUS_SOURCE_ALPHA,
        },
      });
      states.set(a, rs);
    }
    cmd.renderState = rs;
    return cmd;
  };
}

export function setMapStyle(viewer, layersRef, style) {
  const layers = viewer.imageryLayers;
  const old = layersRef.base;
  if (!MAP_STYLES[style] || layersRef.style === style) return;
  const nl = new Cesium.ImageryLayer(MAP_STYLES[style]());
  nl.dayAlpha = 1;
  nl.nightAlpha = style === "dark" ? 1 : 0.12;
  // the dark map is already a night palette: keep it fully visible on the night side
  // (Environment reads _styleNight; undefined = automatic satellite dimming)
  nl._styleNight = style === "dark" ? 1 : undefined;
  if (style === "dark") nl.brightness = 1.35;
  layers.add(nl, 0); // always below the city-lights layer
  layers.remove(old, true);
  layersRef.base = nl;
  layersRef.style = style;
}
