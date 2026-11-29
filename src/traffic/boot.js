// Traffic explorer add-on: waits for the app (window.__radar) and installs the drawer + dock toggle.
import "./traffic.css";
import { TrafficExplorer } from "./explorer.js";

if (!window.__trafficExplorer) {
  window.__trafficExplorer = "pending";
  let tries = 0;
  const t = setInterval(() => {
    const radar = window.__radar;
    if (radar?.ctx?.layer) {
      clearInterval(t);
      try { window.__trafficExplorer = new TrafficExplorer(radar); }
      catch (e) { console.error("[traffic] failed to start", e); }
    } else if (++tries > 400) clearInterval(t); // ~2 min: app never started
  }, 300);
}
