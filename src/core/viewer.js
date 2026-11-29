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
  globe.atmosphereLightIntensity = 11;
  globe.baseColor = Cesium.Color.fromBytes(8, 14, 24);
  scene.fog.enabled = true;
  scene.fog.density = 1.6e-4;
  scene.skyAtmosphere.show = true;
  scene.sun.show = true;
  scene.moon.show = true;
  scene.highDynamicRange = false;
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
  const nightLights = layers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
    url: "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_CityLights_2012/default/2012-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpg",
    maximumLevel: 8, credit: "Night lights: NASA Earth Observatory / GIBS",
  }));
  nightLights.dayAlpha = 0.0;
  nightLights.nightAlpha = 1.0;
  nightLights.brightness = 2.6; // the night side is shaded to ~30%: compensate so cities glow
  nightLights.gamma = 1.25;
  // black (unlit) pixels become transparent so the lights overlay the dimmed ground instead of
  // painting it black when the layer is blended in close to the ground
  nightLights.colorToAlpha = Cesium.Color.BLACK;
  nightLights.colorToAlphaThreshold = 0.035;
  return { viewer, layers: { base, nightLights, style: "satellite" } };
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
