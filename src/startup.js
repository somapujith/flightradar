import { initStartup, setStartupLoading } from "./ui/startup.js";

// Show the lightweight entry screen before downloading and evaluating the globe.
initStartup();
import("./main.js").catch(error => {
  console.error("[startup]", error);
  setStartupLoading("We couldn’t start your radar. Please try again.", true);
});

// main.js needs the airport database the moment it runs: download (and parse) it now, alongside the
// globe bundle, instead of after it. AirportDB.load() picks the promise up (and refetches on failure).
const airports = fetch("/data/airports.json").then(res => {
  if (!res.ok) throw new Error(`airports: HTTP ${res.status}`);
  return res.json();
});
airports.catch(() => {});
globalThis.__aeroscopeAirports = airports;

// Cesium rasterises label glyphs once, with whatever font is loaded at that moment: start the faces of
// the airport codes and aircraft callsigns now so they are in before the first globe frame.
for (const font of ['600 11.5px "IBM Plex Sans"', '700 13px "IBM Plex Sans"', '500 12px "IBM Plex Mono"']) document.fonts?.load(font).catch(() => {});
