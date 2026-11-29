// Airline logo proxy: GET /api/airline/:icao/logo[?iata=XX]
// Logos are fetched at runtime from FlightRadar24's CDN through the flightradarapi SDK
// (getAirlineLogo) and cached on disk in data/cache/logos/ (gitignored). Nothing is stored in
// the repository. Misses are cached too (for a day) so unknown airlines don't hammer the CDN.
import fs from "node:fs";
import path from "node:path";
import frPkg from "flightradarapi";
import { ByteLru } from "./httpcache.js";

const { FlightRadar24API } = frPkg;
const DIR = path.resolve("data/cache/logos");
const MISS_TTL = 24 * 3600e3;
const AIRLINES_TTL = 7 * 24 * 3600e3;
let api = null;
let airlines = null; // Map ICAO -> IATA
let airlinesP = null;
const inflight = new Map();
// served logos stay in memory (a few KB each; a busy view asks for the same ~100 again and
// again): no exists/read syscalls per request. Misses are remembered too (until MISS_TTL).
const pngs = new ByteLru(16 * 1048576, 4000);
const misses = new Map(); // icao -> time the miss was recorded

const fail = (code, msg) => Object.assign(new Error(msg), { code });

function sdk() {
  api ||= new FlightRadar24API();
  return api;
}

async function iataFor(icao) {
  if (!airlines) {
    airlinesP ||= (async () => {
      const file = path.join(DIR, "airlines.json");
      try {
        const st = await fs.promises.stat(file);
        if (Date.now() - st.mtimeMs < AIRLINES_TTL) return new Map(JSON.parse(await fs.promises.readFile(file, "utf8")));
      } catch { /* no cache yet */ }
      const list = await sdk().getAirlines();
      const m = new Map();
      for (const a of list || []) if (a?.ICAO && a?.IATA) m.set(String(a.ICAO).toUpperCase(), String(a.IATA).toUpperCase());
      await fs.promises.mkdir(DIR, { recursive: true });
      await fs.promises.writeFile(file, JSON.stringify([...m]));
      return m;
    })().catch(() => new Map());
    airlines = await airlinesP;
  }
  return airlines.get(icao) || "";
}

async function fetchLogo(icao, iataHint) {
  const png = path.join(DIR, `${icao}.png`), miss = path.join(DIR, `${icao}.miss`);
  const mem = pngs.get(icao);
  if (mem) return mem;
  if (Date.now() - (misses.get(icao) || 0) < MISS_TTL) return null;
  try { const b = await fs.promises.readFile(png); pngs.set(icao, b, b.length); return b; } catch { /* not cached on disk */ }
  try {
    const t = (await fs.promises.stat(miss)).mtimeMs;
    if (Date.now() - t < MISS_TTL) { misses.set(icao, t); return null; }
  } catch { /* not a known miss */ }
  const iata = /^[A-Z0-9]{2}$/.test(iataHint) ? iataHint : await iataFor(icao);
  let r = null;
  try { r = await sdk().getAirlineLogo(iata || "XX", icao); } catch { r = null; }
  await fs.promises.mkdir(DIR, { recursive: true });
  const buf = r && r[0] ? Buffer.from(r[0]) : null;
  // only accept real PNG data
  if (!buf || buf.length < 64 || buf.readUInt32BE(0) !== 0x89504e47) {
    misses.set(icao, Date.now());
    if (misses.size > 20000) misses.delete(misses.keys().next().value);
    await fs.promises.writeFile(miss, "").catch(() => {});
    return null;
  }
  await fs.promises.writeFile(png, buf).catch(() => {});
  pngs.set(icao, buf, buf.length);
  return buf;
}

/** Route handler: returns { png } or throws a 400/404 error. */
export async function airlineLogo([, icaoRaw], url) {
  const icao = String(icaoRaw).toUpperCase();
  if (!/^[A-Z0-9]{3}$/.test(icao)) throw fail(400, "bad airline code");
  const iata = String(url.searchParams.get("iata") || "").toUpperCase();
  let p = inflight.get(icao);
  if (!p) { p = fetchLogo(icao, iata).finally(() => inflight.delete(icao)); inflight.set(icao, p); }
  const buf = await p;
  if (!buf) throw fail(404, "no logo");
  return { png: buf };
}
