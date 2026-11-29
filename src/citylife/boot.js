// AeroScope add-on: CityLife — moving road traffic and trains around the focused airport.
// Waits for the app runtime (window.__radar), then installs its own scene.preUpdate listener and an
// optional toggle in #addon-dock. Data: GET /api/airport/:icao/area (stays off if unavailable).
import { CityLife } from "./system.js";

const ICON = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 16V11.5L6.8 7.2A2 2 0 0 1 8.6 6h6.8a2 2 0 0 1 1.8 1.2L19 11.5V16"/><path d="M4 16h16v2.2a.8.8 0 0 1-.8.8H17.5a.8.8 0 0 1-.8-.8V17H7.3v1.2a.8.8 0 0 1-.8.8H4.8a.8.8 0 0 1-.8-.8z"/><circle cx="7.5" cy="13.2" r=".9"/><circle cx="16.5" cy="13.2" r=".9"/><path d="M5.5 11.5h13"/></svg>`;

function mountToggle(cl, tries = 0) {
  const dock = document.getElementById("addon-dock");
  if (!dock) { if (tries < 40) setTimeout(() => mountToggle(cl, tries + 1), 500); return; }
  if (dock.querySelector("#citylife-toggle")) return;
  const b = document.createElement("button");
  b.id = "citylife-toggle";
  b.type = "button";
  b.innerHTML = ICON;
  const sync = () => {
    b.classList.toggle("on", cl.enabled);
    b.title = cl.enabled ? "City life: traffic & trains (on)" : "City life: traffic & trains (off)";
    b.setAttribute("aria-pressed", String(cl.enabled));
  };
  b.setAttribute("aria-label", "Toggle city traffic and trains");
  b.addEventListener("click", () => { cl.setEnabled(!cl.enabled); sync(); });
  sync();
  dock.appendChild(b);
}

let tries = 0;
function waitForRadar() {
  const r = window.__radar;
  if (r?.ctx?.apMgr && r.viewer) {
    if (window.__citylife) return; // HMR / double import guard
    try {
      window.__citylife = new CityLife(r);
      mountToggle(window.__citylife);
    } catch (e) { console.error("[citylife] install failed", e); }
    return;
  }
  if (++tries < 2000) setTimeout(waitForRadar, 300);
}
if (typeof window !== "undefined") setTimeout(waitForRadar, 300);
