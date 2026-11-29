// ICAO type designator -> rendering category / model, plus airline paint colours.

const CAT = {};
const add = (cat, list) => list.split(/\s+/).filter(Boolean).forEach(t => (CAT[t] = cat));
add("heavy", "A388 A380 B741 B742 B743 B744 B748 B74S B74R A343 A346 A345 A342 AN124 A124 A225 C5M IL96 B52");
add("wide", "A332 A333 A338 A339 A359 A35K A306 A30B A310 B762 B763 B764 B772 B773 B77L B77W B778 B779 B788 B789 B78X MD11 DC10 L101 IL86 A400 C17 KC10 K35R KC46 B703 E3TF A3ST");
add("narrow", "A318 A319 A320 A321 A19N A20N A21N B731 B732 B733 B734 B735 B736 B737 B738 B739 B37M B38M B39M B3XM B752 B753 B712 B717 MD81 MD82 MD83 MD87 MD88 MD90 BCS1 BCS3 C919 SU95 T204 A148 E190 E195 E290 E295 B722 TU54 Y42 C130 C30J P8 E6");
add("regional", "CRJ1 CRJ2 CRJ7 CRJ9 CRJX E135 E145 E170 E175 E75L E75S RJ70 RJ85 RJ1H B461 B462 B463 F70 F100 F28 E35L AJ27 J328");
add("turboprop", "AT43 AT44 AT45 AT46 AT72 AT73 AT75 AT76 DH8A DH8B DH8C DH8D SF34 SB20 JS31 JS32 JS41 B190 SW4 D228 D328 DHC6 DHC7 F27 F50 L410 AN26 AN24 AN32 C212 CN35 C295 PC12 C208 B350 BE20 BE9L BE30 P180 PC24T TBM7 TBM8 TBM9 M600 MA60 Y12 E120 SH36 ATP");
add("bizjet", "C25A C25B C25C C25M C500 C501 C510 C525 C550 C55B C560 C56X C650 C680 C68A C700 C750 CL30 CL35 CL60 GL5T GL6T GL7T GLEX GLF2 GLF3 GLF4 GLF5 GLF6 G150 G280 GALX E50P E55P E545 E550 FA10 FA20 FA50 FA6X FA7X FA8X F2TH F900 H25A H25B H25C LJ31 LJ35 LJ40 LJ45 LJ55 LJ60 LJ70 LJ75 PC24 HDJT SF50 PRM1 BE40 ASTR WW24 E35P");
add("heli", "A109 A119 A139 A169 A189 AS32 AS35 AS50 AS55 AS65 B06 B105 B212 B412 B407 B427 B429 B430 BK17 EC20 EC25 EC30 EC35 EC45 EC55 EC75 H135 H145 H160 H175 R22 R44 R66 S76 S92 MI8 MI17 NH90 UH60 H60 H47 CH47 AW09 KMAX EXPL G2CA");
add("light", "C150 C152 C162 C170 C172 C175 C177 C180 C182 C185 C195 C206 C207 C210 C310 C340 C402 C414 C421 P28A P28B P28R P28T P32R P46T PA18 PA22 PA24 PA27 PA31 PA34 PA44 PA46 SR20 SR22 S22T DA40 DA42 DA62 DA20 BE33 BE35 BE36 BE55 BE58 BE76 M20P M20T RV7 RV8 RV10 RV12 RV14 AA5 TB20 TB10 GLID ULAC DV20 C77R TOBA P210 ECHO");

const BY_ADSB_CAT = { A1: "light", A2: "bizjet", A3: "narrow", A4: "narrow", A5: "wide", A6: "bizjet", A7: "heli", B1: "light", B4: "light", B6: "light" };

export function categoryOf(type, adsbCat) {
  if (type && CAT[type]) return CAT[type];
  if (type) {
    if (/^A3[0-4]\d/.test(type) || /^B7[4]/.test(type)) return "wide";
    if (/^(A3[12]|B73|B3)/.test(type)) return "narrow";
    if (/^(B7[67]|B78|A3[35])/.test(type)) return "wide";
    if (/^E1[79]|^E2/.test(type)) return "narrow";
    if (/^CRJ|^E1[34]/.test(type)) return "regional";
    if (/^(AT|DH8)/.test(type)) return "turboprop";
    if (/^(C1|C2|P2|PA|SR|DA|BE|M20)/.test(type)) return "light";
    if (/^(EC|AS|H1|R4|R2|R6|S7|B4|A1)/.test(type)) return "heli";
  }
  return BY_ADSB_CAT[adsbCat] || "narrow";
}

export const CATEGORY_INFO = {
  heavy: { model: "heavy", icon: "heavy", scale: 1.3, name: "Heavy (4 engines)" },
  wide: { model: "wide", icon: "wide", scale: 1.18, name: "Wide-body" },
  narrow: { model: "narrow", icon: "narrow", scale: 1.0, name: "Narrow-body" },
  regional: { model: "regional", icon: "narrow", scale: 0.88, name: "Regional jet" },
  turboprop: { model: "turboprop", icon: "prop", scale: 0.85, name: "Turboprop" },
  bizjet: { model: "bizjet", icon: "bizjet", scale: 0.75, name: "Business jet" },
  light: { model: "light", icon: "light", scale: 0.62, name: "Light aircraft" },
  heli: { model: "heli", icon: "heli", scale: 0.7, name: "Helicopter" },
};

// Approximate tail colours of well-known airlines (main, accent). Others get a stable hashed colour.
const LIVERY = {
  AAL: ["#b6bcc4", "#c8102e"], DAL: ["#0b2a5b", "#c8102e"], UAL: ["#1e3a8a", "#0b1f4b"], SWA: ["#304cb2", "#e2231a"],
  JBU: ["#0033a0", "#7ab8e8"], ASA: ["#0b3d64", "#33b5e5"], FFT: ["#0d6b3d", "#76bc21"], NKS: ["#ffec00", "#111111"],
  ACA: ["#1b1b1b", "#d22630"], WJA: ["#00a3ad", "#1b365d"], AMX: ["#0b2341", "#b7a46b"],
  BAW: ["#0b2a5b", "#c8102e"], VIR: ["#c8102e", "#5c0b2e"], EZY: ["#ff6600", "#ffffff"], RYR: ["#073590", "#f1c933"],
  DLH: ["#05164d", "#f9b000"], AFR: ["#ffffff", "#002157"], KLM: ["#00a1de", "#ffffff"], IBE: ["#d7192d", "#ffcc00"],
  SWR: ["#e20613", "#ffffff"], AUA: ["#e20613", "#ffffff"], SAS: ["#000f9f", "#c8102e"], FIN: ["#0b1560", "#ffffff"],
  TAP: ["#00a14b", "#e4002b"], ITY: ["#0b2d6b", "#2e9cdb"], AZA: ["#00843d", "#c8102e"], EIN: ["#00805a", "#ffffff"],
  WZZ: ["#c6007e", "#24206e"], VLG: ["#ffcc00", "#333333"], EWG: ["#a5027d", "#0b1560"], NAX: ["#d81939", "#ffffff"],
  THY: ["#c70a0c", "#ffffff"], PGT: ["#fdb913", "#7d7d7d"], AEE: ["#003b7a", "#5fa8d3"], LOT: ["#11397e", "#ffffff"],
  UAE: ["#d71921", "#00873e"], ETD: ["#bd8b13", "#5b4a3a"], QTR: ["#5c0632", "#a6a6a6"], SVA: ["#006c35", "#0b2f6b"],
  ELY: ["#0b2a5b", "#ffffff"], MSR: ["#0b2a5b", "#d4af37"], RJA: ["#8a1538", "#b0a26a"], GFA: ["#c8102e", "#b7a46b"],
  SIA: ["#0b1f4b", "#f7b52c"], CPA: ["#00645a", "#a6a6a6"], CRK: ["#7a1f3d", "#ffffff"], ANA: ["#0b2a7a", "#00a1e9"],
  JAL: ["#ffffff", "#c8102e"], KAL: ["#7ab8e8", "#0b2a5b"], AAR: ["#4d4d4f", "#c8102e"], CCA: ["#c8102e", "#ffffff"],
  CES: ["#0b2a5b", "#c8102e"], CSN: ["#0b4ea2", "#c8102e"], HDA: ["#00645a", "#ffffff"], CAL: ["#e8a0b4", "#0b2a5b"],
  EVA: ["#00645a", "#f7941d"], THA: ["#4b1e74", "#c69214"], MAS: ["#0b2a7a", "#c8102e"], GIA: ["#007a8a", "#6bb9c4"],
  QFA: ["#e0001b", "#ffffff"], VOZ: ["#c8102e", "#5c0b2e"], ANZ: ["#111111", "#ffffff"], JST: ["#ff6600", "#111111"],
  AIC: ["#c8102e", "#f7a800"], IGO: ["#1c1c6e", "#ffffff"], VTI: ["#6b1d48", "#c9a227"], AXB: ["#c8102e", "#f47920"],
  TAM: ["#1b1464", "#e6007e"], GLO: ["#ff6600", "#ffffff"], AZU: ["#0b3d91", "#00a1de"], ARG: ["#5fa8d3", "#0b2a5b"],
  AVA: ["#c8102e", "#111111"], CMP: ["#0b2a5b", "#c4a35a"], LAN: ["#1b1464", "#e6007e"],
  ETH: ["#078930", "#fcdd09"], KQA: ["#c8102e", "#111111"], SAA: ["#0b2a5b", "#00843d"], RAM: ["#c8102e", "#00643c"],
  FDX: ["#4d148c", "#ff6600"], UPS: ["#351c15", "#ffb500"], GTI: ["#0b2a5b", "#c8102e"], CLX: ["#0b2a5b", "#c8102e"],
  DHK: ["#ffcc00", "#d40511"], BOX: ["#ffcc00", "#d40511"], ABW: ["#0b2a5b", "#f7941d"], CKS: ["#c8102e", "#ffffff"],
  EJA: ["#c9c9c9", "#0b2a5b"], VJT: ["#c8102e", "#ffffff"],
};

const cache = new Map();
export function liveryOf(airlineIcao, seed = "") {
  const key = airlineIcao || seed;
  if (cache.has(key)) return cache.get(key);
  let v;
  if (LIVERY[airlineIcao]) v = LIVERY[airlineIcao].map(hexToRgb);
  else {
    let h = 0;
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    const hue = (h % 360) / 360;
    v = [hsl(hue, 0.55, 0.36), hsl((hue + 0.08) % 1, 0.6, 0.55)];
  }
  cache.set(key, v);
  return v;
}

function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function hsl(h, s, l) {
  const f = n => { const k = (n + h * 12) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
}

// Airlines used by the simulator, by country of departure.
export const SIM_AIRLINES = {
  US: ["AAL", "DAL", "UAL", "SWA", "JBU", "ASA"], CA: ["ACA", "WJA"], MX: ["AMX"], GB: ["BAW", "VIR", "EZY"],
  IE: ["RYR", "EIN"], DE: ["DLH", "EWG"], FR: ["AFR"], NL: ["KLM"], ES: ["IBE", "VLG"], IT: ["ITY"], CH: ["SWR"],
  AT: ["AUA"], PT: ["TAP"], TR: ["THY", "PGT"], AE: ["UAE", "ETD"], QA: ["QTR"], SA: ["SVA"], IN: ["IGO", "AIC", "VTI"],
  SG: ["SIA"], HK: ["CPA"], JP: ["ANA", "JAL"], KR: ["KAL", "AAR"], CN: ["CCA", "CES", "CSN"], TW: ["EVA", "CAL"],
  TH: ["THA"], MY: ["MAS"], ID: ["GIA"], AU: ["QFA", "VOZ", "JST"], NZ: ["ANZ"], BR: ["TAM", "GLO", "AZU"],
  AR: ["ARG"], CO: ["AVA"], PA: ["CMP"], CL: ["LAN"], ET: ["ETH"], KE: ["KQA"], ZA: ["SAA"], MA: ["RAM"], EG: ["MSR"],
  PL: ["LOT"], FI: ["FIN"], SE: ["SAS"], NO: ["SAS"], DK: ["SAS"], HU: ["WZZ"], GR: ["AEE"], RU: ["AFL"],
};
export const AIRLINE_IATA = {
  AAL: "AA", DAL: "DL", UAL: "UA", SWA: "WN", JBU: "B6", ASA: "AS", ACA: "AC", WJA: "WS", AMX: "AM", BAW: "BA", VIR: "VS",
  EZY: "U2", RYR: "FR", EIN: "EI", DLH: "LH", EWG: "EW", AFR: "AF", KLM: "KL", IBE: "IB", VLG: "VY", ITY: "AZ", SWR: "LX",
  AUA: "OS", TAP: "TP", THY: "TK", PGT: "PC", UAE: "EK", ETD: "EY", QTR: "QR", SVA: "SV", IGO: "6E", AIC: "AI", VTI: "UK",
  SIA: "SQ", CPA: "CX", ANA: "NH", JAL: "JL", KAL: "KE", AAR: "OZ", CCA: "CA", CES: "MU", CSN: "CZ", EVA: "BR", CAL: "CI",
  THA: "TG", MAS: "MH", GIA: "GA", QFA: "QF", VOZ: "VA", JST: "JQ", ANZ: "NZ", TAM: "LA", GLO: "G3", AZU: "AD", ARG: "AR",
  AVA: "AV", CMP: "CM", LAN: "LA", ETH: "ET", KQA: "KQ", SAA: "SA", RAM: "AT", MSR: "MS", LOT: "LO", FIN: "AY", SAS: "SK",
  WZZ: "W6", AEE: "A3", AFL: "SU",
};
export const AIRLINE_NAMES = {
  AAL: "American Airlines", DAL: "Delta Air Lines", UAL: "United Airlines", SWA: "Southwest", JBU: "JetBlue", ASA: "Alaska Airlines",
  ACA: "Air Canada", WJA: "WestJet", AMX: "Aeromexico", BAW: "British Airways", VIR: "Virgin Atlantic", EZY: "easyJet",
  RYR: "Ryanair", EIN: "Aer Lingus", DLH: "Lufthansa", EWG: "Eurowings", AFR: "Air France", KLM: "KLM", IBE: "Iberia",
  VLG: "Vueling", ITY: "ITA Airways", SWR: "Swiss", AUA: "Austrian", TAP: "TAP Air Portugal", THY: "Turkish Airlines",
  PGT: "Pegasus", UAE: "Emirates", ETD: "Etihad", QTR: "Qatar Airways", SVA: "Saudia", IGO: "IndiGo", AIC: "Air India",
  VTI: "Vistara", SIA: "Singapore Airlines", CPA: "Cathay Pacific", ANA: "All Nippon Airways", JAL: "Japan Airlines",
  KAL: "Korean Air", AAR: "Asiana", CCA: "Air China", CES: "China Eastern", CSN: "China Southern", EVA: "EVA Air",
  CAL: "China Airlines", THA: "Thai Airways", MAS: "Malaysia Airlines", GIA: "Garuda Indonesia", QFA: "Qantas",
  VOZ: "Virgin Australia", JST: "Jetstar", ANZ: "Air New Zealand", TAM: "LATAM Brasil", GLO: "GOL", AZU: "Azul",
  ARG: "Aerolineas Argentinas", AVA: "Avianca", CMP: "Copa Airlines", LAN: "LATAM", ETH: "Ethiopian", KQA: "Kenya Airways",
  SAA: "South African", RAM: "Royal Air Maroc", MSR: "EgyptAir", LOT: "LOT Polish", FIN: "Finnair", SAS: "SAS",
  WZZ: "Wizz Air", AEE: "Aegean", AFL: "Aeroflot", FDX: "FedEx", UPS: "UPS Airlines", EJA: "NetJets",
};
export const TYPE_NAMES = {
  A20N: "Airbus A320neo", A21N: "Airbus A321neo", A320: "Airbus A320", A319: "Airbus A319", A321: "Airbus A321",
  B738: "Boeing 737-800", B38M: "Boeing 737 MAX 8", B39M: "Boeing 737 MAX 9", B739: "Boeing 737-900",
  B77W: "Boeing 777-300ER", B789: "Boeing 787-9", B788: "Boeing 787-8", B78X: "Boeing 787-10", A359: "Airbus A350-900",
  A35K: "Airbus A350-1000", A333: "Airbus A330-300", A339: "Airbus A330-900neo", A388: "Airbus A380-800", B748: "Boeing 747-8",
  B744: "Boeing 747-400", E75L: "Embraer E175", E190: "Embraer E190", E195: "Embraer E195", CRJ9: "Bombardier CRJ900",
  AT76: "ATR 72-600", DH8D: "Dash 8 Q400", BCS3: "Airbus A220-300", B763: "Boeing 767-300", B772: "Boeing 777-200",
};
