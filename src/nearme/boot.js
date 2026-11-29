// AeroScope add-on: "My location — flights near me". Dock button / H opens a panel listing the
// aircraft around the user's location (browser geolocation on request, or set manually), with a
// "you are here" marker + range rings, opt-in overhead alerts and a look-up "sky view".
// The location stays in this browser (localStorage). window.__nearme for automation / debugging.
import "./nearme.css";
import { NearMe } from "./nearme.js";

let installed = false;
const poll = setInterval(() => {
  const R = window.__radar;
  if (installed || !R?.api || !R.ctx?.layer || !R.viewer || !R.ctx.airports) return;
  installed = true;
  clearInterval(poll);
  if (window.__nearme) return; // HMR / double import guard
  try { window.__nearme = new NearMe(R).publicApi; }
  catch (e) { console.error("[nearme] install failed", e); }
}, 300);
