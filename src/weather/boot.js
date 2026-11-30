// Weather add-on entry: waits for the app (window.__radar with the airport manager), then installs
// the live weather system and its widget. Debug/demo API on window.__weather:
//   __weather.force({ cloud: 90, base: 600, rain: 4, thunder: true, vis: 3000, wind: 20 })
//   __weather.force("storm")  // presets: clear cumulus overcast rain storm snow fog
//   __weather.force(null)     // back to live weather
//   __weather.stats()
// Public handles for other effects (installed by WeatherSystem):
//   window.__clouds.flash(cartesianECEF, rgb, intensity, radiusM)
//       light the volumetric clouds / fog / rain from inside for ~0.1 s (lightning, strobes,
//       beacons). rgb: [r,g,b] 0..1 or Cesium.Color; intensity ~1 strobe .. 6 lightning; returns
//       true if accepted (4 lights at a time, the weakest is replaced). window.__clouds.active.
//   window.__weatherState  (updated 4x per second for the area the camera is looking at)
//       { rain 0..1, snow 0..1 (snowfall), wetness 0..1 (slow to dry), fog 0..1, tempC, windKt,
//         windDir, gustKt, cloudBaseM (ceiling, scene metres), cloudCover 0..1, thunder,
//         snowCover 0..1 (snow lying on the ground), visibilityM, precipType, inCloud 0..1
//         (camera inside a cloud), local 0..1 (how much it applies to the current view) }
import { WeatherSystem } from "./weatherSystem.js";
import { WeatherWidget } from "./weatherWidget.js";

function install() {
  const radar = window.__radar;
  if (!radar?.ctx?.apMgr || !radar.viewer) return false;
  if (window.__weather) return true;
  try {
    const sys = new WeatherSystem(radar);
    const widget = new WeatherWidget(sys);
    window.__weather = { sys, widget, force: o => sys.force(o), stats: () => sys.stats() };
  } catch (e) {
    console.error("[weather] install failed", e);
  }
  return true;
}

if (!install()) {
  const timer = setInterval(() => { if (install()) clearInterval(timer); }, 300);
}
