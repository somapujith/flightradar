// Airline logo proxy: GET /api/airline/:icao/logo[?iata=XX]
// Logos are fetched at runtime from FlightRadar24's CDN through the flightradarapi SDK
// (getAirlineLogo) and cached on disk in data/cache/logos/ (gitignored). Nothing is stored in
// the repository. Misses are cached too (for a day) so unknown airlines don't hammer the CDN.
import fs from "node:fs";
import path from "node:path";
import frPkg from "flightradarapi";

const { FlightRadar24API } = frPkg;
const DIR = path.resolve("data/cache/logos");
const MISS_TTL = 24 * 3600e3;
const AIRLINES_TTL = 7 * 24 * 3600e3;
let api = null;
let airlines = null; // Map ICAO -> IATA
let airlinesP = null;
const inflight = new Map();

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
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs < AIRLINES_TTL) return new Map(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch { /* no cache yet */ }
      const list = await sdk().getAirlines();
      const m = new Map();
      for (const a of list || []) if (a?.ICAO && a?.IATA) m.set(String(a.ICAO).toUpperCase(), String(a.IATA).toUpperCase());
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(file, JSON.stringify([...m]));
      return m;
    })().catch(() => new Map());
    airlines = await airlinesP;
  }
  return airlines.get(icao) || "";
}

async function fetchLogo(icao, iataHint) {
  const png = path.join(DIR, `${icao}.png`), miss = path.join(DIR, `${icao}.miss`);
  if (fs.existsSync(png)) return fs.readFileSync(png);
  try { if (Date.now() - fs.statSync(miss).mtimeMs < MISS_TTL) return null; } catch { /* not a known miss */ }
  const iata = /^[A-Z0-9]{2}$/.test(iataHint) ? iataHint : await iataFor(icao);
  let r = null;
  try { r = await sdk().getAirlineLogo(iata || "XX", icao); } catch { r = null; }
  fs.mkdirSync(DIR, { recursive: true });
  const buf = r && r[0] ? Buffer.from(r[0]) : null;
  // only accept real PNG data
  if (!buf || buf.length < 64 || buf.readUInt32BE(0) !== 0x89504e47) { fs.writeFileSync(miss, ""); return null; }
  fs.writeFileSync(png, buf);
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
