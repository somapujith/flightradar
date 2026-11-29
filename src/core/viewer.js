import * as Cesium from "cesium";

export const MAP_STYLES = {
  satellite: () => new Cesium.UrlTemplateImageryProvider({
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    maximumLevel: 19, credit: "Imagery © Esri, Maxar, Earthstar Geographics",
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

  const layers = viewer.imageryLayers;
  const base = layers.get(0);
  base.dayAlpha = 1.0;
  base.nightAlpha = 0.12;
  // Night side: NASA VIIRS "Black Marble" 2016 composite (lossless PNG, moonlit land, crisp point
  // lights) instead of the 2012 city-lights JPEG whose compression noise and wide halos turned
  // into beige blotches once brightened. GIBS publishes it down to GoogleMapsCompatible_Level8
  // (~600 m/px): maximumLevel 8 so Cesium never requests (404) deeper tiles and simply magnifies.
  // Brightness/gamma/colorToAlpha are driven per frame by Environment (env.js).
  const nightLights = layers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
    url: "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png",
    maximumLevel: 8, tileWidth: 256, tileHeight: 256,
    credit: "Night lights: NASA Earth Observatory / GIBS (VIIRS Black Marble 2016)",
  }));
  nightLights.dayAlpha = 0.0;
  nightLights.nightAlpha = 1.0;
  nightLights.minificationFilter = Cesium.TextureMinificationFilter.LINEAR; // -> mipmapped
  nightLights.magnificationFilter = Cesium.TextureMagnificationFilter.LINEAR;
  nightLights.brightness = 1;
  nightLights.contrast = 1.15;
  nightLights.gamma = 0.75;
  nightLights.saturation = 0.65; // Black Marble's moonlit land is strongly blue: keep it a deep navy
  // Close to the ground (moonlight mode) the unlit background is keyed out so the lights overlay
  // the dimmed ground; env.js enables this only there - from space the full Black Marble image is
  // the night side (keying it there left hard-edged, blocky fringes around every lit area).
  nightLights.colorToAlpha = Cesium.Color.BLACK;
  nightLights.colorToAlphaThreshold = 0;
  return { viewer, layers: { base, nightLights, style: "satellite" } };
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
  scene.sun.glowFactor = 1.0;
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
