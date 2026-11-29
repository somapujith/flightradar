// AeroScope add-on: classic ATC radar scope (PPI) overlay.
// Waits for the app runtime (window.__radar) and then installs the scope panel + dock toggle.
import "./radarscope.css";
import { RadarScope } from "./scope.js";

let tries = 0;
function waitForRadar() {
  const r = window.__radar;
  // the panel mounts inside #hud, so the boot loading overlay (z 50 in #hud) still covers it
  if (r?.ctx?.layer) {
    if (window.__radarScope) return; // HMR / double import guard
    try { window.__radarScope = new RadarScope(r); }
    catch (e) { console.error("[radarscope] install failed", e); }
    return;
  }
  if (++tries < 2000) setTimeout(waitForRadar, 300);
}
if (typeof window !== "undefined") setTimeout(waitForRadar, 300);
