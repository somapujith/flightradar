// AeroScope add-on: night lights. Google-Earth-like night side at every zoom - NASA Black Marble
// from orbit, procedural lights painted from OpenFreeMap vector tiles (roads, buildings, airports)
// from regional down to street level. Fully automatic (night side only, scales with the shared
// graphics quality tier). Diagnostics: window.__nightlights.info
import { NightLights } from "./system.js";

let tries = 0;
function install() {
  const r = window.__radar;
  if (!r?.viewer || !r.ctx?.env) {
    if (++tries < 2000) setTimeout(install, 250);
    return;
  }
  if (window.__nightlights) return; // HMR / double import guard
  try { if (localStorage.getItem("nightlights") === "off") return; } catch { /* storage blocked */ } // A/B measurements
  try {
    const sys = new NightLights(r);
    window.__nightlights = { sys, get info() { return sys.info; }, setEnabled: v => sys.setEnabled(v) };
  } catch (e) { console.error("[nightlights] install failed", e); }
}
if (typeof window !== "undefined") setTimeout(install, 0);
