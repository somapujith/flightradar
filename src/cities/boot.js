// AeroScope add-on: global 3D cities. Real building massing from OpenFreeMap vector tiles
// (OpenMapTiles schema, © OpenStreetMap contributors) streamed around the camera wherever it is
// low enough (scales with the graphics quality tier). Fully automatic: no UI.
// Diagnostics: window.__cities.info
import { CityLayer } from "./layer.js";

let tries = 0;
function install() {
  const r = window.__radar;
  if (!r?.viewer || !r.ctx?.env) {
    if (++tries < 2000) setTimeout(install, 300);
    return;
  }
  if (window.__cities) return; // HMR / double import guard
  try {
    const layer = new CityLayer(r);
    r.viewer.scene.primitives.add(layer);
    window.__cities = { layer, get info() { return layer.info; }, set show(v) { layer.show = !!v; }, get show() { return layer.show; } };
  } catch (e) { console.error("[cities] install failed", e); }
}
if (typeof window !== "undefined") setTimeout(install, 200);
