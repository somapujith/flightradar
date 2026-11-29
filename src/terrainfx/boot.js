// AeroScope add-on: shore & airfield-edge detailing — 3D riprap boulders along airport coastlines,
// breakwaters and seawalls, pebbles on natural shores, shrub clumps / trees / reeds / marsh islets
// and the perimeter fence (posts, chain-link, barbed wire, gates). Works in diorama mode and in the
// normal view when the camera is low near an airport. window.__terrainfx for diagnostics;
// localStorage.terrainfx = "off" disables it.
import { TerrainFX } from "./system.js";

let tries = 0;
function install() {
  const r = window.__radar;
  if (!r?.ctx?.airports || !r.viewer) {
    if (++tries < 2000) setTimeout(install, 300);
    return;
  }
  if (window.__terrainfx) return; // HMR / double import guard
  try {
    const sys = new TerrainFX(r);
    window.__terrainfx = { sys, get info() { return sys.info; }, setEnabled: v => sys.setEnabled(v) };
  } catch (e) { console.error("[terrainfx] install failed", e); }
}
if (typeof window !== "undefined") setTimeout(install, 400);
