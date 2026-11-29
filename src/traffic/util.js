// Shared helpers for the traffic explorer (formatting, altitude colour ramp, category meta).
import { ALT_LEGEND } from "../render/aircraftLayer.js";
import { CATEGORY_INFO } from "../data/aircraftTypes.js";
import { aircraftIcon } from "../render/textures.js";

export const KT = 1.943844; // m/s -> kt
export const FPM = 196.8504; // m/s -> ft/min
export const EMERG = { 7500: "Unlawful interference", 7600: "Radio failure", 7700: "General emergency" };
export const CATS = ["heavy", "wide", "narrow", "regional", "turboprop", "bizjet", "light", "heli"];
export const CAT_SHORT = { heavy: "Heavy", wide: "Wide", narrow: "Narrow", regional: "Regional", turboprop: "Prop", bizjet: "Bizjet", light: "Light", heli: "Heli" };
export const CAT_COLOR = {
  heavy: "#ff7a59", wide: "#ffd166", narrow: "#5ee7ff", regional: "#7fb2ff",
  turboprop: "#38e08c", bizjet: "#c792ea", light: "#f78fb3", heli: "#9fb1c7",
};

const iconCache = new Map();
/** data-URL silhouette of a category (same artwork as the globe icons). */
export function catIcon(cat) {
  if (iconCache.has(cat)) return iconCache.get(cat);
  let url = "";
  try { url = aircraftIcon(CATEGORY_INFO[cat]?.icon || "narrow"); } catch { /* canvas unavailable */ }
  iconCache.set(cat, url);
  return url;
}
export const catName = c => CATEGORY_INFO[c]?.name || c;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rampCache = new Map();
/** CSS colour for an altitude, matching the globe's altitude ramp. */
export function rampCss(ft, gnd) {
  if (gnd) return "rgb(199,204,214)";
  const k = Math.round(clamp(ft || 0, 0, 45000) / 500);
  let c = rampCache.get(k);
  if (c) return c;
  const f = k * 500;
  let i = 0;
  while (i < ALT_LEGEND.length - 2 && f > ALT_LEGEND[i + 1][0]) i++;
  const [a, ca] = ALT_LEGEND[i], [b, cb] = ALT_LEGEND[i + 1];
  const t = clamp((f - a) / (b - a), 0, 1);
  c = `rgb(${[0, 1, 2].map(j => Math.round((ca[j] + (cb[j] - ca[j]) * t) * 255)).join(",")})`;
  rampCache.set(k, c);
  return c;
}

export function fmtAlt(ft, gnd) {
  if (gnd) return "GND";
  if (ft >= 18000) return `FL${String(Math.round(ft / 100)).padStart(3, "0")}`;
  return (Math.round(Math.max(0, ft) / 100) * 100).toLocaleString("en-US");
}
export const fmtN = n => Math.round(n).toLocaleString("en-US");

const SHORT_PHASE = {
  "Parked at stand": "Parked", "Taxiing to runway": "Taxi out", "Holding short / line-up": "Line-up", "Takeoff roll": "Takeoff",
  "Initial climb": "Init climb", "Final approach": "Final", "Landing rollout": "Rollout", "Taxiing to stand": "Taxi in",
  "Runway roll": "Rwy roll", "Level flight": "Level",
};
export const shortPhase = p => SHORT_PHASE[p] || p || "—";
export function phaseClass(p, gnd) {
  if (gnd) return "g";
  if (/climb|depart|takeoff/i.test(p)) return "up";
  if (/descen|approach|final|landing/i.test(p)) return "dn";
  if (/cruise/i.test(p)) return "cr";
  return "lv";
}

export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
