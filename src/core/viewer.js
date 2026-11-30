import * as Cesium from "cesium";
import { quality } from "./quality.js";
import { installPrewarm } from "./prewarm.js";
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
  dark: () => new Cesium.UrlTemplateImageryProvider({
    url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png", subdomains: "abcd", maximumLevel: 19,
    credit: "© OpenStreetMap contributors © CARTO",
  }),
};

export function createViewer(container) {
  const token = import.meta.env.VITE_CESIUM_ION_TOKEN;
  if (token) Cesium.Ion.defaultAccessToken = token;
  const viewer = new Cesium.Viewer(container, {
    baseLayer: new Cesium.ImageryLayer(MAP_STYLES.satellite()),
    baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false, navigationHelpButton: false,
    animation: false, timeline: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
    scene3DOnly: true, shadows: true, msaaSamples: 4, requestRenderMode: false,
    contextOptions: { webgl: { alpha: false, antialias: true, powerPreference: "high-performance" } },
  });
  const scene = viewer.scene, globe = scene.globe;
  // fog colour = the haze's own radiance, no space-view haze pass close to the ground, HDR orbit look
  // (one-time source edits before the first frame: no recompiles; see src/atmosphere/globePatch.js)
  const patched = patchAtmosphereShaders(globe);
  if (!patched.globe || !patched.model) console.warn("[viewer] atmosphere shader patch partial", patched);
  viewer.cesiumWidget.creditContainer.classList.add("credits");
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
  sm.size = 2048;
  sm.maximumDistance = 4000;
  sm.darkness = 0.45;
  globe.shadows = Cesium.ShadowMode.RECEIVE_ONLY;
  // async (KHR_parallel_shader_compile) shader linking, program retention and the pre-warm queue
  try { installPrewarm(viewer); } catch (e) { console.warn("[viewer] prewarm unavailable:", e.message); }
  applyResolution(viewer);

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
const SKY_FACES = { positiveX: "px", negativeX: "nx", positiveY: "py", negativeY: "ny", positiveZ: "pz", negativeZ: "nz" };

function setupSpace(viewer) {
  const scene = viewer.scene;
  // Star field: NASA SVS "Deep Star Maps 2020" (public domain) converted to a 6 x 2048 px cube by
  // scripts/build-sky.mjs - replaces Cesium's soft, JPEG-noisy 1k Tycho sky box. Loaded once.
  try {
    const base = import.meta.env.BASE_URL || "/";
    const sources = {};
    for (const [k, f] of Object.entries(SKY_FACES)) sources[k] = `${base}sky/${f}.jpg`;
    const old = scene.skyBox;
    scene.skyBox = new Cesium.SkyBox({ sources });
    if (old && !old.isDestroyed?.()) old.destroy();
    viewer.creditDisplay.addStaticCredit(new Cesium.Credit(
      'Stars: <a href="https://svs.gsfc.nasa.gov/4851" target="_blank" rel="noopener">NASA/GSFC Scientific Visualization Studio</a>, Gaia DR2: ESA/Gaia/DPAC', false));
  } catch (e) {
    console.warn("[viewer] star field unavailable, keeping default sky box:", e.message);
  }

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
