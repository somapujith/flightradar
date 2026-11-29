// ICAO / FAA radiotelephony phraseology toolkit (pure, no DOM): spoken number & letter readouts,
// dual written/spoken "tokens", station names & frequencies, and the ATIS generator.
// Every phrase is built as { t: written text for the transcript, s: what a controller would say }.
import { hashStr } from "../core/geo.js";
import { telephony } from "./telephony.js";
import { parseMetar, COVER } from "./metar.js";

export const DIG = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "niner"];
export const PHON = {
  A: "alpha", B: "bravo", C: "charlie", D: "delta", E: "echo", F: "foxtrot", G: "golf", H: "hotel", I: "india", J: "juliett",
  K: "kilo", L: "lima", M: "mike", N: "november", O: "oscar", P: "papa", Q: "quebec", R: "romeo", S: "sierra", T: "tango",
  U: "uniform", V: "victor", W: "whiskey", X: "x-ray", Y: "yankee", Z: "zulu",
};
export const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const cap = w => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w);
export const letterWord = L => cap(PHON[String(L).toUpperCase()] || "");

/** "0915" -> "zero niner one five"; letters spelled phonetically; "." -> "decimal" */
export function digits(v) {
  return [...String(v).toUpperCase()].map(c => (c >= "0" && c <= "9" ? DIG[+c] : c === "." ? "decimal" : PHON[c] || "")).filter(Boolean).join(" ");
}

/** Runway designator: "09L" -> "zero niner left", "27" -> "two seven", "36C" -> "three six center" */
export function runwaySay(ident) {
  const m = String(ident || "").toUpperCase().match(/^(\d{1,2})([LRC])?$/);
  if (!m) return digits(ident);
  const side = { L: " left", R: " right", C: " center" }[m[2]] || "";
  return digits(m[1].padStart(2, "0")) + side;
}

/** Frequency: 118.505 -> "one one eight decimal five zero five", 121.900 -> "one two one decimal niner" */
export function freqText(f) { return Number(f).toFixed(3).replace(/(\.\d)0+$/, "$1"); }
export function freqSay(f) {
  let s = Number(f).toFixed(3).replace(/0+$/, "");
  if (s.endsWith(".")) s += "0";
  return digits(s);
}

/** Altitude in feet (ICAO): 4000 -> "four thousand", 2500 -> "two thousand five hundred", 11000 -> "one one thousand" */
export function altSay(ft) {
  ft = Math.round(ft / 100) * 100;
  if (ft <= 0) return "zero";
  const th = Math.floor(ft / 1000), hu = Math.round((ft % 1000) / 100);
  const parts = [];
  if (th) parts.push(`${digits(th)} thousand`);
  if (hu) parts.push(`${DIG[hu]} hundred`);
  return parts.join(" ");
}
/** Numbers read as quantities (visibility metres, kilometres): 1500 -> "one thousand five hundred", 7 -> "seven" */
export function numSay(n) {
  n = Math.round(n);
  if (n >= 100 && n % 100 === 0) return altSay(n);
  return digits(n);
}
export const altText = ft => `${Math.round(ft / 100) * 100} ft`;
export const flText = fl => `FL${String(Math.round(fl)).padStart(3, "0")}`;
export const flSay = fl => `flight level ${digits(String(Math.round(fl)).padStart(3, "0"))}`;
export const headingSay = h => digits(String(Math.round(h) % 360 || 360).padStart(3, "0"));

/** taxiway / stand / gate designators: "A3" -> "alpha three", "Link 22" -> "link two two", "512" -> "five one two" */
export function refSay(ref) {
  const parts = String(ref || "").toUpperCase().match(/[A-Z]+|\d+/g) || [];
  return parts.map(p => (/^\d+$/.test(p) ? digits(p) : p.length === 1 ? PHON[p] : p.length <= 3 && !/[AEIOU]/.test(p) ? digits(p) : p.toLowerCase())).join(" ");
}
export const timeSay = hhmm => digits(String(hhmm).padStart(4, "0"));

// ------------------------------------------------------------------ tokens & lines
export const tok = (t, s = t) => ({ t: String(t), s: String(s) });
export const RWY = id => tok(id, runwaySay(id));
export const FREQ = f => tok(freqText(f), freqSay(f));
export const ALT = ft => tok(altText(ft), `${altSay(ft)} feet`);
export const FL = fl => tok(flText(fl), flSay(fl));
export const LEVEL = (ft, ta = 6000) => (ft >= ta + 500 ? FL(Math.round(ft / 1000) * 10) : ALT(ft));
export const REF = r => tok(r, refSay(r));
export const REFS = rs => tok(rs.join(", "), rs.map(refSay).join(", "));
export const DIGITS = v => tok(v, digits(v));
export const HDG = h => tok(String(Math.round(h) % 360 || 360).padStart(3, "0"), headingSay(h));
export const SPD = kt => tok(`${Math.round(kt)} kt`, `${numSay(Math.round(kt))} knots`);
export const LETTER = L => tok(letterWord(L), letterWord(L));
export const CS = (cs, reg, type, wake) => { const c = telephony(cs, reg, type, wake); return { t: c.t, s: c.s, cs: true }; };

/** Wind: ICAO "240° 13 kt" / "two four zero degrees one three knots"; FAA "240 at 13" / "two four zero at one three" */
export function WIND(w, us) {
  if (!w) return tok("calm", "calm");
  if (w.calm || (!w.spd && w.dir !== "VRB")) return tok("calm", "calm");
  const g = w.gst && w.gst > w.spd ? w.gst : 0;
  if (w.dir === "VRB") return tok(`variable ${w.spd} kt${g ? ` gusting ${g}` : ""}`, `variable ${digits(w.spd)} knots${g ? ` gusting ${digits(g)} knots` : ""}`);
  const d = String(Math.round(w.dir) % 360 || 360).padStart(3, "0");
  if (us) return tok(`${d} at ${w.spd}${g ? ` gust ${g}` : ""}`, `${digits(d)} at ${digits(w.spd)}${g ? ` gusts ${digits(g)}` : ""}`);
  return tok(`${d}° ${w.spd} kt${g ? ` gusting ${g}` : ""}`, `${digits(d)} degrees ${digits(w.spd)} knots${g ? ` gusting ${digits(g)} knots` : ""}`);
}

/** Tagged template: L`${cs}, runway ${RWY("27L")}, cleared to land` -> { t, s, cs? } */
export function L(strings, ...vals) {
  let t = "", s = "", cs = null;
  strings.forEach((str, i) => {
    t += str; s += str;
    if (i >= vals.length) return;
    const v = vals[i];
    if (v == null || v === false) return;
    if (typeof v === "object") { t += v.t; s += v.s; if (v.cs && !cs) cs = v.t; } else { t += v; s += v; }
  });
  return { t, s, cs };
}
/** final clean-up of a whole line: whitespace, stray commas, leading capital */
export function tidy(x) {
  x = String(x).replace(/\s+/g, " ").replace(/\s+([,.])/g, "$1").replace(/,\s*,/g, ",").replace(/,(\S)/g, ", $1").trim();
  return x.charAt(0).toUpperCase() + x.slice(1);
}
export const finish = line => ({ ...line, t: tidy(line.t), s: tidy(line.s) });

// ------------------------------------------------------------------ stations
/** FAA-style phraseology (US + Canada: "hold short", altimeter in inches, statute miles) */
export const isUS = ap => /^[KPC]/.test(ap?.icao || "") && !/^(PG|PK|PT|PM|PW)/.test(ap?.icao || "");

const NAME_OVR = {
  EGLL: ["London Heathrow", "Heathrow", "London"], EGKK: ["London Gatwick", "Gatwick", "London"], EGSS: ["London Stansted", "Stansted", "Essex"],
  KSFO: ["San Francisco International", "San Francisco", "NorCal"], KJFK: ["Kennedy International", "Kennedy", "New York"],
  KLGA: ["La Guardia", "La Guardia", "New York"], KEWR: ["Newark", "Newark", "New York"], KLAX: ["Los Angeles International", "Los Angeles", "SoCal"],
  KORD: ["Chicago O'Hare", "O'Hare", "Chicago"], KATL: ["Atlanta Hartsfield", "Atlanta", "Atlanta"], KDFW: ["Dallas Fort Worth", "Regional", "Regional"],
  KSEA: ["Seattle Tacoma", "Seattle", "Seattle"], KBOS: ["Boston Logan", "Boston", "Boston"], KDEN: ["Denver International", "Denver", "Denver"],
  LFPG: ["Paris Charles de Gaulle", "De Gaulle", "Paris"], EHAM: ["Amsterdam Schiphol", "Schiphol", "Schiphol"], EDDF: ["Frankfurt", "Frankfurt", "Langen"],
  EDDM: ["Munich", "Munich", "Munich"], LEMD: ["Madrid Barajas", "Madrid", "Madrid"], LIRF: ["Roma Fiumicino", "Roma", "Roma"],
  LSZH: ["Zurich", "Zurich", "Zurich"], OMDB: ["Dubai", "Dubai", "Dubai"], OTHH: ["Hamad", "Hamad", "Doha"], WSSS: ["Singapore Changi", "Changi", "Singapore"],
  VHHH: ["Hong Kong", "Hong Kong", "Hong Kong"], RJTT: ["Tokyo Haneda", "Tokyo", "Tokyo"], RJAA: ["Narita", "Narita", "Tokyo"], YSSY: ["Sydney", "Sydney", "Sydney"],
  CYYZ: ["Toronto Pearson", "Toronto", "Toronto"], EIDW: ["Dublin", "Dublin", "Dublin"], LTFM: ["Istanbul", "Istanbul", "Istanbul"],
};
const STRIP = /\b(international|intl|airport|aeropuerto|aéroport|aeroport|aeroporto|flughafen|airfield|aerodrome|airpark|air base|regional|municipal|county)\b\.?/gi;

/** { atis: "London Heathrow", short: "Heathrow" (tower/ground prefix), app: "London" (approach prefix) } */
export function stationNames(ap) {
  const o = NAME_OVR[ap.icao];
  if (o) return { atis: o[0], short: o[1], app: o[2] };
  const city = (ap.city || "").split(/[,/(]/)[0].trim();
  let n = String(ap.name || "").replace(/\s*\(.*?\)/g, "").replace(STRIP, "").replace(/[-–]\s*$/g, "").replace(/\s+/g, " ").trim();
  if (!n) n = city || ap.icao;
  let short = n;
  if (city && n.toLowerCase().startsWith(city.toLowerCase()) && n.length > city.length + 2) short = n.slice(city.length).replace(/^[\s-–]+/, "").trim();
  if (short.split(" ").length > 3) short = short.split(" ").slice(0, 2).join(" ");
  const atis = city && !n.toLowerCase().includes(city.toLowerCase()) && n.split(" ").length < 3 ? `${city} ${n}` : n;
  return { atis, short: short || city || n, app: city || short };
}

// published frequencies for a few showcase airports (indicative, not for navigation)
const FREQ_OVR = {
  EGLL: { atis: 128.075, del: 121.980, gnd: 121.905, twr: 118.505, app: 119.725, dep: 118.825 },
  KSFO: { atis: 118.850, del: 118.200, gnd: 121.800, twr: 120.500, app: 135.650, dep: 135.100 },
  KJFK: { atis: 128.725, del: 135.050, gnd: 121.900, twr: 119.100, app: 132.400, dep: 135.900 },
  KLAX: { atis: 133.800, del: 120.350, gnd: 121.750, twr: 133.900, app: 124.300, dep: 125.200 },
};
/** plausible per-airport VHF set (25 kHz channels), stable per ICAO code */
export function frequencies(ap) {
  if (FREQ_OVR[ap.icao]) return { ...FREQ_OVR[ap.icao] };
  let h = hashStr(ap.icao + "freq");
  const nxt = n => { h = (Math.imul(h ^ (h >>> 15), 2246822507) + 0x9e3779b9) >>> 0; return h % n; };
  const ch = (lo, hi) => Math.round((lo + nxt(Math.round((hi - lo) / 0.025)) * 0.025) * 1000) / 1000;
  const f = { twr: ch(118.0, 120.95), gnd: ch(121.6, 121.975), del: ch(121.6, 121.975), app: ch(119.0, 134.95), dep: ch(120.0, 127.95), atis: ch(126.0, 128.95) };
  if (f.del === f.gnd) f.del = Math.round((f.gnd >= 121.95 ? f.gnd - 0.15 : f.gnd + 0.025) * 1000) / 1000;
  return f;
}

export const UNIT_NAMES = { DEL: "Delivery", GND: "Ground", TWR: "Tower", APP: "Approach", DEP: "Departure", ATIS: "ATIS" };
export function unitCall(ap, unit) {
  const n = stationNames(ap), us = isUS(ap);
  if (unit === "APP" || unit === "DEP") return `${n.app} ${unit === "APP" ? "Approach" : "Departure"}`;
  if (unit === "DEL") return `${n.short} ${us ? "Clearance" : "Delivery"}`;
  return `${n.short} ${UNIT_NAMES[unit]}`;
}

// ------------------------------------------------------------------ ATIS
export function atisLetterFor(seed, n) { return LETTERS[((hashStr(seed) % 26) + (n || 0)) % 26]; }

function visPhrase(v, us) {
  if (!v) return null;
  if (v.sm != null && v.m == null) {
    const sm = v.sm;
    if (us) {
      const whole = Math.floor(sm), fr = sm - whole;
      const frs = Math.abs(fr - 0.5) < 0.01 ? "one half" : Math.abs(fr - 0.25) < 0.01 ? "one quarter" : Math.abs(fr - 0.75) < 0.01 ? "three quarters" : "";
      const say = whole && frs ? `${digits(whole)} and ${frs}` : frs || digits(whole);
      return tok(`${v.plus ? "more than " : v.minus ? "less than " : ""}${sm} SM`, `visibility ${v.plus ? "greater than " : v.minus ? "less than " : ""}${say}`);
    }
    const km = sm * 1.609;
    if (km >= 10 || v.plus) return tok("10 km or more", "visibility one zero kilometres or more");
    if (km >= 5) return tok(`${Math.round(km)} km`, `visibility ${numSay(Math.round(km))} kilometres`);
    const m = Math.round(km * 10) * 100;
    return tok(`${m} m`, `visibility ${numSay(m)} metres`);
  }
  if (us) {
    const sm = v.ge10 ? 10 : Math.round(v.m / 1609 * 4) / 4;
    return visPhrase({ sm, plus: false }, true);
  }
  if (v.ge10 || v.m >= 9999) return tok("10 km or more", "visibility one zero kilometres or more");
  if (v.m >= 5000) return tok(`${Math.round(v.m / 1000)} km`, `visibility ${numSay(Math.round(v.m / 1000))} kilometres`);
  return tok(`${v.m} m`, `visibility ${numSay(v.m)} metres`);
}

function cloudPhrase(w, us) {
  if (w.cavok) return null;
  if (w.skc) return tok("sky clear", "sky clear");
  if (!w.clouds.length) return w.nsc ? tok("no significant cloud", "no significant cloud") : null;
  const t = [], s = [];
  let ceilingDone = false;
  for (const c of w.clouds.slice(0, 4)) {
    const base = c.base;
    const typ = c.type === "CB" ? " cumulonimbus" : c.type === "TCU" ? " towering cumulus" : "";
    const typT = c.type ? ` ${c.type}` : "";
    if (c.cover === "VV") { t.push(`VV ${base ?? "///"} ft`); s.push(`vertical visibility ${base != null ? altSay(base) : "unknown"} feet`); continue; }
    const cov = COVER[c.cover];
    const baseT = base != null ? `${base} ft` : "";
    if (us) {
      const isCeil = !ceilingDone && (c.cover === "BKN" || c.cover === "OVC");
      if (isCeil) ceilingDone = true;
      t.push(`${c.cover} ${baseT}${typT}`);
      s.push(isCeil ? `ceiling ${base != null ? altSay(base) : ""} ${cov}${typ}` : `${cov} clouds at ${base != null ? altSay(base) : ""}${typ}`);
    } else {
      t.push(`${c.cover} ${baseT}${typT}`);
      s.push(`${cov}${typ} ${base != null ? `${altSay(base)} feet` : ""}`);
    }
  }
  return tok(t.join(", "), s.join(", "));
}

const tempSay = v => (v < 0 ? `minus ${digits(-v)}` : digits(v));

/**
 * Build the ATIS broadcast.
 * opts: { ap, metar (backend JSON or null), letter, arr: [idents], dep: [idents], wind (fallback {dir,spd}), now (ms) }
 * returns { letter, time, lines: [{k, v}] (card), t (written), s (spoken), wind, qnh, inhg, us }
 */
export function buildAtis({ ap, metar, letter, arr = [], dep = [], wind = null, now = Date.now() }) {
  const us = isUS(ap);
  const names = stationNames(ap);
  const w = parseMetar(metar) || { wind: null, vis: null, wx: [], clouds: [], cavok: false, nsc: false, skc: false, temp: null, dewp: null, qnh: null, inhg: null, nosig: false, cat: "" };
  const d = new Date(now);
  const time = w.time || `${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const windV = w.wind || (wind ? { dir: wind.dir, spd: wind.spd, gst: 0 } : null);
  const S = [], card = [];
  const Lw = letterWord(letter);
  S.push(us ? `${names.atis} information ${Lw}, ${timeSay(time)} zulu` : `This is ${names.atis} information ${Lw}, time ${timeSay(time)} zulu`);
  card.push({ k: "Time", v: `${time}Z` });
  // runways
  const same = arr.length && dep.length && arr.join() === dep.join();
  const rwT = ids => ids.join(" & ");
  const rwS = ids => ids.map(runwaySay).join(" and ");
  if (us) {
    if (arr.length) S.push(`${arr.length > 1 ? "simultaneous ILS approaches in use" : "ILS approach in use"}, landing runway${arr.length > 1 ? "s" : ""} ${rwS(arr)}`);
    if (dep.length) S.push(`departing runway${dep.length > 1 ? "s" : ""} ${rwS(dep)}`);
  } else if (same) S.push(`runway in use ${rwS(arr)}`);
  else {
    if (arr.length) S.push(`landing runway${arr.length > 1 ? "s" : ""} ${rwS(arr)}`);
    if (dep.length) S.push(`departing runway${dep.length > 1 ? "s" : ""} ${rwS(dep)}`);
  }
  card.push({ k: "Landing", v: arr.length ? rwT(arr) : "—" }, { k: "Departing", v: dep.length ? rwT(dep) : "—" });
  // wind
  const wt = WIND(windV, us);
  S.push(wt.t === "calm" ? "wind calm" : `wind ${wt.s}`);
  if (windV?.from != null && windV?.to != null) S.push(`varying between ${headingSay(windV.from)} and ${headingSay(windV.to)} degrees`);
  card.push({ k: "Wind", v: wt.t === "calm" ? "Calm" : wt.t + (windV?.from != null ? ` (${String(windV.from).padStart(3, "0")}V${String(windV.to).padStart(3, "0")})` : "") });
  // visibility / weather / cloud
  if (w.cavok) { S.push("CAV OK"); card.push({ k: "Vis", v: "CAVOK" }); }
  else {
    const v = visPhrase(w.vis, us);
    if (v) { S.push(v.s); card.push({ k: "Vis", v: v.t }); }
    if (w.wx.length) { S.push(w.wx.join(", ")); card.push({ k: "Weather", v: w.wx.join(", ") }); }
    const c = cloudPhrase(w, us);
    if (c) { S.push(c.s); card.push({ k: "Cloud", v: c.t }); }
  }
  // temperature / pressure
  if (w.temp != null) {
    S.push(us ? `temperature ${tempSay(w.temp)}${w.dewp != null ? `, dew point ${tempSay(w.dewp)}` : ""}` : `temperature ${tempSay(w.temp)}${w.dewp != null ? `, dew point ${tempSay(w.dewp)}` : ""}`);
    card.push({ k: "Temp / dew", v: `${w.temp}° / ${w.dewp ?? "—"}°` });
  }
  if (us && w.inhg) { S.push(`altimeter ${digits(Math.round(w.inhg * 100))}`); card.push({ k: "Altimeter", v: `${w.inhg.toFixed(2)} inHg` }); }
  else if (w.qnh) { S.push(`QNH ${digits(w.qnh)}${w.qnh < 1000 ? " hectopascals" : ""}`); card.push({ k: "QNH", v: `${w.qnh} hPa` }); }
  if (w.nosig) S.push("no significant change");
  if (!metar) S.push("weather information not available, runway selection based on reported wind");
  if (us) S.push("readback all runway hold short instructions");
  S.push(`advise on initial contact you have information ${Lw}`);
  const spoken = S.map(cap).join(". ").replace(/\.\./g, ".") + ".";
  const written = `${ap.icao} ATIS ${letter} ${time}Z · ${card.filter(c => c.k !== "Time").map(c => `${c.k.toUpperCase()} ${c.v}`).join(" · ")}`;
  return { letter, time, lines: card, t: written, s: spoken, wind: windV, qnh: w.qnh, inhg: w.inhg, us, cat: w.cat || metar?.cat || "", parsed: w };
}

/** pick a deterministic variant for a seed */
export const variant = (seed, arr) => arr[hashStr(String(seed)) % arr.length];
