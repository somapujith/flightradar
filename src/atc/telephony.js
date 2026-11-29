// ICAO airline designator -> radiotelephony callsign (as spoken on frequency).
// Unknown designators fall back to the spelled ICAO letters (what ATC does with unfamiliar ones).
export const TELEPHONY = {
  // North America
  AAL: "American", DAL: "Delta", UAL: "United", SWA: "Southwest", JBU: "JetBlue", ASA: "Alaska", NKS: "Spirit Wings",
  FFT: "Frontier Flight", HAL: "Hawaiian", SKW: "SkyWest", RPA: "Brickyard", ENY: "Envoy", EDV: "Endeavor", JIA: "Blue Streak",
  ASH: "Air Shuttle", GJS: "Lakes", QXE: "Horizon", AAY: "Allegiant", SCX: "Sun Country", MXY: "Moxy",
  ACA: "Air Canada", JZA: "Jazz", ROU: "Rouge", WJA: "WestJet", TSC: "Air Transat", POE: "Porter", FLE: "Flair",
  AMX: "Aeromexico", VOI: "Volaris", VIV: "Aerobus", CMP: "Copa", AVA: "Avianca", LAN: "LAN Chile", TAM: "TAM",
  GLO: "Gol Transporte", AZU: "Azul", ARG: "Argentina", LPE: "LAN Peru", BWA: "Caribbean",
  FDX: "FedEx", UPS: "UPS", GTI: "Giant", ABX: "Abex", ATN: "Air Transport", CKS: "Connie", PAC: "Polar", EJA: "Execjet",
  // Europe
  BAW: "Speedbird", SHT: "Shuttle", VIR: "Virgin", EZY: "Easy", EJU: "Alpine", EZS: "Topswiss", RYR: "Ryanair", RUK: "Bluemax",
  EIN: "Shamrock", EXS: "Channex", TOM: "Tomjet", LOG: "Logan", BEE: "Jersey", DLH: "Lufthansa", EWG: "Eurowings",
  CFG: "Condor", TUI: "Tuifly", AFR: "Airfrance", HOP: "Air Hop", KLM: "KLM", TRA: "Transavia", IBE: "Iberia", VLG: "Vueling",
  AEA: "Europa", IBS: "Iberexpress", ITY: "Itarrow", SWR: "Swiss", AUA: "Austrian", TAP: "Air Portugal", THY: "Turkish",
  PGT: "Sunturk", SXS: "Sunexpress", SAS: "Scandinavian", NOZ: "Nordic", NAX: "Nor Shuttle", FIN: "Finnair", LOT: "Lot",
  WZZ: "Wizz Air", WMT: "Wizz Malta", AEE: "Aegean", BEL: "Beeline", AFL: "Aeroflot", CSA: "CSA", TVS: "Skytravel",
  ICE: "Iceair", BTI: "Air Baltic", ROT: "Tarom", CTN: "Croatia", ADR: "Adria", LGL: "Luxair", DLA: "Dolomiti",
  // Middle East / Africa
  UAE: "Emirates", ETD: "Etihad", QTR: "Qatari", SVA: "Saudia", GFA: "Gulf Air", OMA: "Oman Air", FDB: "Sky Dubai",
  ABY: "Arabia", KAC: "Kuwaiti", RJA: "Jordanian", MEA: "Cedar Jet", ELY: "El Al", MSR: "Egyptair", RAM: "Royal Air Maroc",
  ETH: "Ethiopian", KQA: "Kenya", SAA: "Springbok", DAH: "Air Algerie", TAR: "Tunair", RWD: "Rwandair",
  // Asia / Pacific
  IGO: "Ifly", AIC: "Air India", VTI: "Vistara", AXB: "Express India", SEJ: "Spicejet", SIA: "Singapore", SLK: "Silkair",
  TGW: "Go Cat", CPA: "Cathay", HKE: "Hongkong Shuttle", ANA: "All Nippon", JAL: "Japan Air", APJ: "Air Peach", JJP: "Orange Liner",
  KAL: "Korean Air", AAR: "Asiana", JNA: "Jin Air", CCA: "Air China", CES: "China Eastern", CSN: "China Southern",
  CHH: "Hainan", CXA: "Xiamen Air", CSZ: "Shenzhen Air", EVA: "Eva", CAL: "Dynasty", THA: "Thai", AIQ: "Thai Asia",
  MAS: "Malaysian", AXM: "Red Cap", GIA: "Indonesia", PAL: "Philippine", CEB: "Cebu", HVN: "Viet Nam Airlines",
  QFA: "Qantas", VOZ: "Velocity", JST: "Jetstar", ANZ: "New Zealand", FJI: "Pacific", PIA: "Pakistan", ALK: "Srilankan",
};

const PHON = {
  A: "alpha", B: "bravo", C: "charlie", D: "delta", E: "echo", F: "foxtrot", G: "golf", H: "hotel", I: "india", J: "juliett",
  K: "kilo", L: "lima", M: "mike", N: "november", O: "oscar", P: "papa", Q: "quebec", R: "romeo", S: "sierra", T: "tango",
  U: "uniform", V: "victor", W: "whiskey", X: "x-ray", Y: "yankee", Z: "zulu",
};
const DIG = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "niner"];
const spellCh = c => (c >= "0" && c <= "9" ? DIG[+c] : PHON[c] || "");
const spell = s => [...String(s).toUpperCase()].map(spellCh).filter(Boolean).join(" ");
const cap = w => w.charAt(0).toUpperCase() + w.slice(1);

/** wake category from the ICAO type designator: "J" super, "H" heavy, "" otherwise */
export function wakeOf(type) {
  if (!type) return "";
  if (type === "A388" || type === "A225") return "J";
  if (/^(B74|B77|B78|A33|A34|A35|A30|B76|MD11|IL96|A332|A333|A339|C5|C17|AN12|AN22)/.test(type)) return "H";
  return "";
}

/**
 * Callsign readout: { t (written, "Speedbird 123A"), s (spoken), ok }.
 * cs: ICAO callsign as broadcast ("BAW123A"), reg: registration fallback.
 */
export function telephony(cs, reg, type, withWake = false) {
  const raw = String(cs || "").trim().toUpperCase().replace(/\s+/g, "");
  const wake = withWake ? wakeOf(type) : "";
  const wt = wake === "J" ? " Super" : wake === "H" ? " Heavy" : "";
  const ws = wt.toLowerCase();
  const m = raw.match(/^([A-Z]{3})(\d[0-9A-Z]{0,4})$/);
  if (m) {
    const name = TELEPHONY[m[1]];
    const num = m[2];
    if (name) return { t: `${name} ${num}${wt}`, s: `${name} ${spell(num)}${ws}`, ok: true, name };
    return { t: `${m[1]} ${num}${wt}`, s: `${spell(m[1])} ${spell(num)}${ws}`, ok: true, name: "" };
  }
  // registration-style (N123AB, G-ABCD, D-AIBC, JA123A, ...)
  const r = (raw && /^[A-Z0-9-]{3,8}$/.test(raw) ? raw : String(reg || "").toUpperCase()).replace(/[^A-Z0-9]/g, "");
  if (!r || r.length < 3) return { t: "", s: "", ok: false };
  const sp = spell(r);
  return { t: (raw.length >= 3 ? raw : String(reg || "").toUpperCase()) + wt, s: cap(sp) + ws, ok: true, name: "" };
}
