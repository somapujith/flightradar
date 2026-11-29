// Weather add-on entry: waits for the app (window.__radar with the airport manager), then installs
// the live weather system and its widget. Debug/demo API on window.__weather:
//   __weather.force({ cloud: 90, base: 600, rain: 4, thunder: true, vis: 3000, wind: 20 })
//   __weather.force("storm")  // presets: clear cumulus overcast rain storm snow fog
//   __weather.force(null)     // back to live weather
//   __weather.stats()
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
