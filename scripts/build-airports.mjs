// Downloads the OurAirports open dataset and compiles a compact airports+runways
// database used by the client (rendering / sim / search) and scripts/test-sim.mjs.
//   node scripts/build-airports.mjs
// Output: format 2 (see src/data/airports.js): runway ends as integer 1e-5 degree offsets from the
// airport, heading / length as the difference to the values derived from those ends. AirportDB decodes
// it to exactly the values of the plain format (checked below before writing).
import fs from "node:fs";
import path from "node:path";
import { runwayHdg10, runwayLen } from "../src/data/airports.js";

const BASE = "https://davidmegginson.github.io/ourairports-data";
const OUT = path.resolve("public/data/airports.json");

function parseCSV(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift();
  return rows.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

async function get(name) {
  const cache = path.resolve("data/cache", name);
  if (fs.existsSync(cache)) return fs.readFileSync(cache, "utf8");
  console.log("downloading", name);
  const res = await fetch(`${BASE}/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const txt = await res.text();
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, txt);
  return txt;
}

const num = v => (v === "" || v == null ? null : Number(v));
const r5 = v => Math.round(v * 1e5) / 1e5;
const R = 6371008.8, D2R = Math.PI / 180;
function bearing(la1, lo1, la2, lo2) {
  const p1 = la1 * D2R, p2 = la2 * D2R, dl = (lo2 - lo1) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / D2R + 360) % 360;
}
function dist(la1, lo1, la2, lo2) {
  const p1 = la1 * D2R, p2 = la2 * D2R;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * D2R / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const airports = parseCSV(await get("airports.csv"));
const runways = parseCSV(await get("runways.csv"));

const rwByAirport = new Map();
for (const r of runways) {
  if (r.closed === "1") continue;
  const la1 = num(r.le_latitude_deg), lo1 = num(r.le_longitude_deg);
  const la2 = num(r.he_latitude_deg), lo2 = num(r.he_longitude_deg);
  if (la1 == null || lo1 == null || la2 == null || lo2 == null) continue;
  const len = dist(la1, lo1, la2, lo2);
  if (len < 300 || len > 6000) continue;
  const surf = (r.surface || "").toUpperCase();
  const paved = /ASP|CON|PEM|BIT|TAR|ASF|PAV|CONC|ASPH|MAC/.test(surf) ? 1 : 0;
  const widthM = Math.max(15, Math.min(90, (num(r.width_ft) || (len > 2500 ? 150 : 100)) * 0.3048));
  const list = rwByAirport.get(r.airport_ident) || [];
  list.push([
    r.le_ident || "", r.he_ident || "",
    r5(la1), r5(lo1), r5(la2), r5(lo2),
    Math.round(widthM),
    Math.round((num(r.le_displaced_threshold_ft) || 0) * 0.3048),
    Math.round((num(r.he_displaced_threshold_ft) || 0) * 0.3048),
    r.lighted === "1" ? 1 : 0,
    paved,
    Math.round(bearing(la1, lo1, la2, lo2) * 10) / 10,
    Math.round(len),
  ]);
  rwByAirport.set(r.airport_ident, list);
}

const TYPE = { large_airport: 3, medium_airport: 2, small_airport: 1 };
const out = [];
for (const a of airports) {
  const t = TYPE[a.type];
  if (!t) continue;
  const rws = rwByAirport.get(a.ident);
  const sched = a.scheduled_service === "yes";
  if (t === 1 && !(a.iata_code && sched)) continue;
  if (!rws && t < 3) continue;
  out.push([
    a.gps_code || a.icao_code || a.ident,
    a.iata_code || "",
    a.name,
    a.municipality || "",
    a.iso_country,
    r5(num(a.latitude_deg)), r5(num(a.longitude_deg)),
    num(a.elevation_ft) || 0,
    t,
    sched ? 1 : 0,
    rws || [],
  ]);
}
// big airports first so the client can draw / label in priority order
out.sort((a, b) => b[8] - a[8] || b[10].length - a[10].length);

// format 2: runway [le, he, leLat, leLon, heLat, heLon, widthM, leDisp, heDisp, lighted, paved, hdg, lenM]
// -> [le, he, dLat1, dLon1, dLat2, dLon2, widthM, leDisp, heDisp, lighted, paved, hdgFix, lenFix]
const i5 = v => Math.round(v * 1e5);
const packed = out.map(a => {
  const la = i5(a[5]), lo = i5(a[6]);
  return [...a.slice(0, 10), a[10].map(r => {
    const d = [i5(r[2]) - la, i5(r[3]) - lo, i5(r[4]) - la, i5(r[5]) - lo];
    // the client's decode (src/data/airports.js), checked here so the file always round-trips exactly
    const leLat = (la + d[0]) / 1e5, leLon = (lo + d[1]) / 1e5, heLat = (la + d[2]) / 1e5, heLon = (lo + d[3]) / 1e5;
    if (leLat !== r[2] || leLon !== r[3] || heLat !== r[4] || heLon !== r[5]) throw new Error(`${a[0]} ${r[0]}: coordinates do not round-trip`);
    const hdgFix = Math.round(r[11] * 10) - runwayHdg10(leLat, leLon, heLat, heLon);
    const lenFix = r[12] - runwayLen(leLat, leLon, heLat, heLon);
    if ((runwayHdg10(leLat, leLon, heLat, heLon) + hdgFix) / 10 !== r[11]) throw new Error(`${a[0]} ${r[0]}: heading does not round-trip`);
    return [r[0], r[1], ...d, ...r.slice(6, 11), hdgFix, lenFix];
  })];
});

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({
  format: 2,
  fields: ["icao", "iata", "name", "city", "country", "lat", "lon", "elevFt", "size", "scheduled", "runways"],
  runwayFields: ["le", "he", "leDLat", "leDLon", "heDLat", "heDLon", "widthM", "leDispM", "heDispM", "lighted", "paved", "hdgFix", "lenFix"],
  airports: packed,
}));
const n = t => out.filter(a => a[8] === t).length;
console.log(`wrote ${out.length} airports (large ${n(3)}, medium ${n(2)}, small ${n(1)}) -> ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(2)} MB)`);
