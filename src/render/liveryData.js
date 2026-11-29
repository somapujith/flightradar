// Airline paint schemes (approximate, recognisable colours; geometric motifs + text titles only,
// no logo artwork). Pure data + resolver: no DOM / Cesium so the data module can import it.
//
// Scheme fields (all colours sRGB hex):
//   f   fuselage crown colour (default white)        b   belly colour (default = f)
//   by  crown/belly split height, in fuselage radii (y/R; 0 = centreline, windows sit at ~+0.3)
//   c   up to two cheatlines: [[colour, y0, y1], ...] (y/R)
//   aft tail colour swept onto the rear fuselage: fraction of the length from the tail (0..0.4)
//   t   tail colour   t2 secondary   t3 tertiary   m motif   mp motif parameter
//       motifs: 0 solid, 1 split (diagonal, t2 upper-aft), 2 stripe (diagonal band t2 + thin t3),
//               3 circle emblem (t2 disc, t3 inner disc -> ring when t3 = t), 4 gradient (t root -> t2 tip),
//               5 horizontal bands (t2 + t3), 6 flag (t2 front / t middle / t3 aft vertical-ish bands)
//   e   engine nacelles   wt  wingtips/winglets   st  horizontal stabiliser ("t" = tail colour)
//   n   titles text   nc colour   nf font: sans | wide | serif | italic | thin | round   ns size scale
//   lg  0 = no logo on the tail (the motif itself is the airline's tail art)
export const MOTIF = { solid: 0, split: 1, stripe: 2, circle: 3, gradient: 4, bands: 5, flag: 6 };
const S = MOTIF;
const W = "#f7f8fa";

export const LIVERIES = {
  // ---------------------------------------------------------------- North America
  DAL: { lg: 0, n: "DELTA", nc: "#0b1f45", nf: "wide", b: "#0b1f45", by: -0.18, t: "#e01933", t2: "#9b1b30", m: S.split, mp: 1.05, e: "#0b1f45", wt: "#0b1f45" },
  UAL: { n: "UNITED", nc: "#0b2341", nf: "wide", b: "#1d4f91", by: -0.2, c: [["#0b2341", -0.24, -0.2]], t: "#0b2341", t2: "#1d5fa6", t3: "#1d5fa6", m: S.circle, mp: 0.34, e: "#1d4f91", wt: "#1d4f91" },
  AAL: { lg: 0, n: "American", nc: "#36495a", nf: "sans", f: "#c6cbd1", b: "#b7bcc3", by: -0.35, t: W, t2: "#0078d2", t3: "#c30019", m: S.flag, e: "#aab0b7", wt: "#0078d2" },
  SWA: { n: "SOUTHWEST", nc: "#ffffff", nf: "wide", f: "#304cb2", b: "#304cb2", c: [["#ffbf27", -0.5, -0.36], ["#e2231a", -0.36, -0.22]], t: "#304cb2", t2: "#e2231a", t3: "#ffbf27", m: S.stripe, mp: 0.95, e: "#304cb2", aft: 0.06 },
  JBU: { n: "jetBlue", nc: "#0033a0", nf: "round", t: "#0033a0", t2: "#7ab8e8", m: S.split, mp: 0.9, e: "#0033a0", wt: "#0033a0" },
  ASA: { n: "Alaska", nc: "#0b3d64", nf: "italic", c: [["#33b5e5", -0.12, -0.04], ["#48a23f", -0.04, 0.02]], t: "#0b3d64", t2: "#33b5e5", m: S.gradient, e: "#0b3d64", wt: "#0b3d64" },
  FFT: { n: "FRONTIER", nc: "#0d6b3d", nf: "wide", t: "#0d6b3d", t2: "#76bc21", m: S.gradient, e: "#0d6b3d", aft: 0.08 },
  NKS: { n: "spirit", nc: "#111111", nf: "wide", f: "#ffec00", b: "#ffec00", t: "#ffec00", t2: "#111111", m: S.solid, e: "#ffec00" },
  HAL: { n: "HAWAIIAN", nc: "#4b1e74", nf: "serif", t: "#4b1e74", t2: "#e2007a", t3: "#e2007a", m: S.circle, mp: 0.3, e: W, c: [["#4b1e74", -0.15, -0.05]] },
  SKW: { n: "SKYWEST", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c8102e", m: S.stripe, mp: 0.95, e: "#0b2a5b" },
  ENY: { lg: 0, n: "American Eagle", nc: "#36495a", nf: "sans", f: "#c6cbd1", t: W, t2: "#0078d2", t3: "#c30019", m: S.flag, e: "#aab0b7" },
  RPA: { n: "REPUBLIC", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c8102e", m: S.split, mp: 1.1 },
  SCX: { n: "SUN COUNTRY", nc: "#f47920", nf: "wide", t: "#0b2a5b", t2: "#f47920", m: S.split, mp: 0.95, e: "#0b2a5b" },
  AAY: { n: "Allegiant", nc: "#0b2a5b", nf: "sans", t: "#f7a800", t2: "#0b2a5b", m: S.gradient, e: "#0b2a5b" },
  ACA: { n: "AIR CANADA", nc: "#111111", nf: "sans", b: "#1b1b1b", by: -0.3, t: "#1b1b1b", t2: "#d22630", t3: "#d22630", m: S.circle, mp: 0.26, e: "#1b1b1b", wt: "#d22630" },
  ROU: { n: "AIR CANADA rouge", nc: "#d22630", nf: "sans", t: "#d22630", t2: "#ffffff", t3: "#d22630", m: S.circle, mp: 0.26, e: "#d22630" },
  JZA: { n: "AIR CANADA EXPRESS", nc: "#111111", nf: "sans", t: "#1b1b1b", t2: "#d22630", t3: "#d22630", m: S.circle, mp: 0.26 },
  WJA: { n: "WESTJET", nc: "#1b365d", nf: "wide", t: "#00a3ad", t2: "#1b365d", m: S.split, mp: 1.0, e: "#1b365d", aft: 0.05 },
  TSC: { n: "Air Transat", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#00a1de", m: S.gradient },
  POE: { n: "PORTER", nc: "#0b2a5b", nf: "serif", t: "#0b2a5b", t2: "#ffffff", m: S.solid, e: "#0b2a5b" },
  AMX: { n: "AEROMEXICO", nc: "#0b2341", nf: "sans", b: "#0b2341", by: -0.3, t: "#0b2341", t2: "#b7a46b", m: S.stripe, mp: 0.9, e: "#0b2341" },
  VOI: { n: "volaris", nc: "#a4005b", nf: "round", t: "#a4005b", t2: "#00a1de", m: S.gradient, e: "#a4005b" },
  VIV: { n: "VivaAerobus", nc: "#00a650", nf: "round", t: "#00a650", t2: "#ffffff", m: S.solid, e: "#00a650" },
  CMP: { n: "COPA AIRLINES", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c4a35a", m: S.stripe, mp: 0.9, e: "#0b2a5b" },
  // ---------------------------------------------------------------- cargo / bizav
  FDX: { n: "FedEx", nc: "#4d148c", nf: "wide", ns: 1.6, f: "#4d148c", b: W, by: 0.62, t: "#4d148c", t2: "#ff6600", m: S.bands, mp: 0.5, e: W, aft: 0.08 },
  UPS: { n: "UPS", nc: "#351c15", nf: "wide", ns: 1.4, f: "#351c15", b: W, by: 0.2, t: "#351c15", t2: "#ffb500", t3: "#351c15", m: S.circle, mp: 0.3, e: "#351c15", aft: 0.12 },
  GTI: { n: "ATLAS AIR", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c8102e", m: S.stripe, mp: 0.95 },
  CLX: { n: "CARGOLUX", nc: "#0b2a5b", nf: "wide", f: "#c9ccd1", t: "#0b2a5b", t2: "#c8102e", m: S.split, mp: 1.0, e: "#0b2a5b" },
  DHK: { n: "DHL", nc: "#d40511", nf: "wide", ns: 1.5, f: "#ffcc00", b: "#ffcc00", c: [["#d40511", -0.25, -0.05]], t: "#ffcc00", t2: "#d40511", m: S.bands, mp: 0.45, e: "#ffcc00" },
  BOX: { n: "DHL", nc: "#d40511", nf: "wide", ns: 1.5, f: "#ffcc00", b: "#ffcc00", t: "#ffcc00", t2: "#d40511", m: S.bands, mp: 0.45, e: "#ffcc00" },
  ABW: { n: "AirBridgeCargo", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#f7941d", m: S.split, mp: 0.95 },
  CKS: { n: "KALITTA AIR", nc: "#c8102e", nf: "wide", t: "#c8102e", t2: "#ffffff", m: S.solid },
  GEC: { n: "Lufthansa Cargo", nc: "#05164d", nf: "sans", t: "#05164d", t2: W, t3: "#05164d", m: S.circle, mp: 0.3, e: "#05164d" },
  CAO: { n: "AIR CHINA CARGO", nc: "#111111", nf: "sans", t: "#c8102e", t2: W, m: S.circle, mp: 0.28 },
  EJA: { n: "NetJets", nc: "#0b2a5b", nf: "sans", f: "#e3e5e8", t: "#0b2a5b", t2: "#c9c9c9", m: S.split, mp: 1.1, e: "#0b2a5b" },
  VJT: { n: "VISTAJET", nc: "#c8102e", nf: "thin", f: "#e8eaed", t: "#c9ccd1", t2: "#c8102e", m: S.stripe, mp: 0.85, e: "#c9ccd1" },
  // ---------------------------------------------------------------- Europe
  BAW: { lg: 0, n: "BRITISH AIRWAYS", nc: "#0b2a5b", nf: "sans", b: "#0b2a5b", by: -0.2, c: [["#c8102e", -0.27, -0.2]], t: W, t2: "#0b2a5b", t3: "#c8102e", m: S.flag, e: "#0b2a5b", wt: "#0b2a5b" },
  VIR: { n: "virgin atlantic", nc: "#c8102e", nf: "italic", f: "#e3e5e8", t: "#c8102e", t2: "#5c0b2e", m: S.gradient, e: "#c8102e", aft: 0.1 },
  EZY: { n: "easyJet", nc: "#ff6600", nf: "wide", t: "#ff6600", t2: "#ff6600", m: S.solid, e: "#ff6600", aft: 0.16, wt: "#ff6600" },
  TOM: { n: "TUI", nc: "#70cbf4", nf: "wide", ns: 1.3, t: "#70cbf4", t2: "#d40e14", t3: "#d40e14", m: S.circle, mp: 0.24, e: "#0b2a5b", aft: 0.06 },
  EXS: { n: "Jet2.com", nc: "#c8102e", nf: "italic", t: "#c8102e", t2: "#ffffff", m: S.solid, e: "#c8102e" },
  LOG: { n: "Loganair", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c8102e", m: S.stripe, mp: 0.9 },
  RYR: { n: "RYANAIR", nc: "#073590", nf: "wide", b: "#073590", by: -0.25, t: "#073590", t2: "#f1c933", t3: "#f1c933", m: S.circle, mp: 0.2, e: "#073590", aft: 0.1, wt: "#073590" },
  RUK: { n: "RYANAIR", nc: "#073590", nf: "wide", b: "#073590", by: -0.25, t: "#073590", t2: "#f1c933", t3: "#f1c933", m: S.circle, mp: 0.2, e: "#073590", aft: 0.1 },
  EIN: { n: "AER LINGUS", nc: "#006272", nf: "sans", f: "#d9ece8", t: "#00805a", t2: "#50b848", t3: W, m: S.circle, mp: 0.22, e: "#00805a", wt: "#00805a" },
  DLH: { n: "Lufthansa", nc: "#05164d", nf: "sans", t: "#05164d", t2: W, t3: "#05164d", m: S.circle, mp: 0.31, e: "#05164d", wt: "#05164d", by: -0.6, b: "#c9ccd1" },
  EWG: { n: "eurowings", nc: "#a5027d", nf: "round", t: "#a5027d", t2: "#ffd700", m: S.split, mp: 1.1, e: "#a5027d" },
  CFG: { n: "Condor", nc: "#111111", nf: "sans", t: "#f4b400", t2: "#e94e1b", m: S.stripe, mp: 0.9, e: "#f4b400" },
  AFR: { lg: 0, n: "AIRFRANCE", nc: "#002157", nf: "wide", t: W, t2: "#002157", t3: "#e4002b", m: S.stripe, mp: 0.6, e: W, wt: "#002157" },
  KLM: { n: "KLM", nc: "#00a1de", nf: "sans", ns: 1.4, f: "#00a1de", b: W, by: -0.05, c: [["#003082", -0.12, -0.05]], t: "#00a1de", t2: W, m: S.solid, e: "#00a1de", wt: "#00a1de" },
  TRA: { n: "transavia", nc: "#00d66c", nf: "round", t: "#00d66c", t2: "#1a1a6c", m: S.split, mp: 1.0, e: "#00d66c" },
  IBE: { n: "IBERIA", nc: "#d7192d", nf: "wide", t: "#d7192d", t2: "#ffcc00", m: S.split, mp: 0.85, e: "#d7192d", wt: "#d7192d" },
  VLG: { n: "vueling", nc: "#333333", nf: "round", t: "#ffcc00", t2: "#333333", m: S.split, mp: 1.3, e: "#ffcc00" },
  AEA: { n: "Air Europa", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#00a1de", m: S.gradient, e: "#0b2a5b" },
  ITY: { n: "ITA AIRWAYS", nc: "#0b2d6b", nf: "sans", t: "#0b2d6b", t2: "#2e9cdb", m: S.gradient, e: "#0b2d6b" },
  SWR: { n: "SWISS", nc: "#e20613", nf: "wide", t: "#e20613", t2: W, m: S.solid, e: "#c9ccd1" },
  EDW: { n: "edelweiss", nc: "#7a1f2b", nf: "round", t: "#7a1f2b", t2: "#ffffff", m: S.solid },
  AUA: { n: "Austrian", nc: "#e20613", nf: "sans", t: "#e20613", t2: W, m: S.bands, mp: 0.45, e: "#e20613", b: "#e20613", by: -0.6 },
  BEL: { n: "brussels airlines", nc: "#0b2a5b", nf: "round", t: "#0b2a5b", t2: "#c8102e", m: S.circle, mp: 0.24 },
  SAS: { n: "SAS", nc: "#000f9f", nf: "wide", f: "#f1efe9", t: "#000f9f", t2: "#000f9f", m: S.solid, e: "#000f9f" },
  NAX: { n: "NORWEGIAN", nc: "#d81939", nf: "wide", t: "#d81939", t2: W, m: S.solid, e: "#d81939", b: "#0b2a5b", by: -0.55 },
  FIN: { n: "FINNAIR", nc: "#0b1560", nf: "sans", t: W, t2: "#0b1560", m: S.bands, mp: 0.5, e: W },
  ICE: { n: "ICELANDAIR", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#f7a800", m: S.stripe, mp: 0.9, e: "#0b2a5b" },
  TAP: { n: "TAP AIR PORTUGAL", nc: "#00a14b", nf: "sans", t: "#00a14b", t2: "#e4002b", m: S.split, mp: 1.0, e: W },
  LOT: { n: "LOT", nc: "#11397e", nf: "wide", ns: 1.4, t: "#11397e", t2: W, t3: "#11397e", m: S.circle, mp: 0.28, e: "#11397e", c: [["#11397e", 0.55, 0.62]] },
  CSA: { n: "CZECH AIRLINES", nc: "#0b2a5b", nf: "sans", t: W, t2: "#c8102e", m: S.split, mp: 1.0 },
  WZZ: { n: "wizzair", nc: "#c6007e", nf: "round", t: "#24206e", t2: "#c6007e", m: S.split, mp: 0.95, e: "#c6007e" },
  WMT: { n: "wizzair", nc: "#c6007e", nf: "round", t: "#24206e", t2: "#c6007e", m: S.split, mp: 0.95, e: "#c6007e" },
  AEE: { n: "AEGEAN", nc: "#003b7a", nf: "sans", t: "#003b7a", t2: "#5fa8d3", t3: "#5fa8d3", m: S.circle, mp: 0.24, e: "#003b7a" },
  THY: { n: "TURKISH AIRLINES", nc: "#0b2a5b", nf: "sans", t: "#c70a0c", t2: W, t3: "#c70a0c", m: S.circle, mp: 0.3, e: "#c9ccd1", wt: "#c70a0c" },
  PGT: { n: "Pegasus", nc: "#3a3a3a", nf: "round", t: "#fdb913", t2: "#c8102e", m: S.split, mp: 1.0, e: "#fdb913" },
  SXS: { n: "SunExpress", nc: "#f7a800", nf: "sans", t: "#f7a800", t2: "#0b2a5b", m: S.gradient },
  AFL: { lg: 0, n: "AEROFLOT", nc: "#0b2a5b", nf: "wide", f: "#e3e5e8", c: [["#0b2a5b", 0.0, 0.08]], t: "#0b2a5b", t2: W, t3: "#c8102e", m: S.flag, e: "#0b2a5b" },
  SDM: { n: "ROSSIYA", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: "#0b2a5b", m: S.split, mp: 1.0 },
  SBI: { n: "S7", nc: "#8cc63f", nf: "wide", f: "#8cc63f", b: "#8cc63f", t: "#8cc63f", t2: W, m: S.solid, e: "#8cc63f" },
  UIA: { n: "UKRAINE INTERNATIONAL", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#ffcc00", m: S.split, mp: 1.0 },
  BTI: { n: "airBaltic", nc: "#c6d300", nf: "round", t: "#c6d300", t2: W, m: S.solid, e: "#c6d300" },
  ROT: { n: "TAROM", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: W, m: S.circle, mp: 0.22 },
  CTN: { n: "CROATIA AIRLINES", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c8102e", m: S.split, mp: 1.0 },
  LGL: { n: "Luxair", nc: "#00a1de", nf: "sans", t: "#00a1de", t2: W, m: S.solid },
  // ---------------------------------------------------------------- Middle East / Africa
  UAE: { n: "Emirates", nc: "#a6192e", nf: "serif", t: W, t2: "#d71921", t3: "#00873e", m: S.bands, mp: 0.2, e: W, wt: "#d71921" },
  ETD: { n: "ETIHAD", nc: "#8b6b3e", nf: "thin", f: "#e9e2d4", b: "#e9e2d4", t: "#bd8b13", t2: "#5b4a3a", m: S.gradient, e: "#5b4a3a" },
  QTR: { n: "QATAR", nc: "#5c0632", nf: "wide", f: "#a4a6a9", b: W, by: 0.6, t: "#5c0632", t2: "#5c0632", m: S.solid, e: "#a4a6a9", wt: "#5c0632" },
  SVA: { n: "SAUDIA", nc: "#006c35", nf: "wide", f: "#e6e7e3", b: "#006c35", by: -0.45, c: [["#0b2f6b", -0.45, -0.38]], t: "#006c35", t2: "#c8a95b", m: S.split, mp: 1.05, e: "#006c35" },
  FDB: { n: "flydubai", nc: "#00558c", nf: "round", t: "#ef7d00", t2: "#00558c", m: S.split, mp: 0.9, e: "#00558c", b: "#00558c", by: -0.5 },
  ABY: { n: "Air Arabia", nc: "#c8102e", nf: "round", t: "#c8102e", t2: "#a6a6a6", m: S.split, mp: 1.0 },
  GFA: { n: "GULF AIR", nc: "#8a1538", nf: "serif", t: "#8a1538", t2: "#c8a95b", t3: "#c8a95b", m: S.circle, mp: 0.24, e: "#8a1538" },
  OMA: { n: "OMAN AIR", nc: "#6c5b3e", nf: "sans", t: "#008f86", t2: "#c8a95b", m: S.split, mp: 1.0, e: "#008f86" },
  KAC: { n: "KUWAIT AIRWAYS", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#40a9e0", m: S.split, mp: 1.0 },
  RJA: { n: "ROYAL JORDANIAN", nc: "#8a1538", nf: "serif", f: "#d7d3cc", t: "#8a1538", t2: "#b0a26a", m: S.split, mp: 1.0, e: "#8a1538" },
  MEA: { n: "MEA", nc: "#00843d", nf: "wide", t: W, t2: "#00843d", t3: "#c8102e", m: S.circle, mp: 0.24 },
  ELY: { n: "EL AL", nc: "#0b2a5b", nf: "sans", c: [["#0b2a5b", 0.02, 0.1]], t: "#0b2a5b", t2: W, m: S.bands, mp: 0.55, e: "#0b2a5b" },
  IRA: { n: "IRAN AIR", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: W, m: S.circle, mp: 0.26 },
  MSR: { n: "EGYPTAIR", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#d4af37", t3: "#d4af37", m: S.circle, mp: 0.24, e: "#0b2a5b" },
  RAM: { n: "ROYAL AIR MAROC", nc: "#c8102e", nf: "serif", t: "#c8102e", t2: "#00643c", m: S.split, mp: 1.05, e: "#c8102e" },
  ETH: { lg: 0, n: "Ethiopian", nc: "#078930", nf: "serif", t: "#078930", t2: "#fcdd09", t3: "#da121a", m: S.flag, e: W },
  KQA: { n: "KENYA AIRWAYS", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: "#111111", m: S.stripe, mp: 0.95, c: [["#c8102e", -0.1, -0.03]] },
  SAA: { lg: 0, n: "SOUTH AFRICAN", nc: "#0b2a5b", nf: "sans", t: "#00843d", t2: "#0b2a5b", t3: "#ffb612", m: S.flag, e: "#0b2a5b" },
  DAH: { n: "AIR ALGERIE", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: W, m: S.circle, mp: 0.24 },
  TAR: { n: "TUNISAIR", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: W, m: S.circle, mp: 0.22 },
  RWD: { n: "RwandAir", nc: "#00a1de", nf: "round", t: "#00a1de", t2: "#f7d117", m: S.gradient },
  // ---------------------------------------------------------------- Asia / Pacific
  SIA: { n: "SINGAPORE AIRLINES", nc: "#0b1f4b", nf: "serif", t: "#0b1f4b", t2: "#f7b52c", m: S.split, mp: 1.0, e: "#0b1f4b", c: [["#0b1f4b", -0.08, 0.0], ["#f7b52c", 0.0, 0.03]] },
  SCO: { n: "Scoot", nc: "#111111", nf: "round", t: "#ffd200", t2: "#111111", m: S.split, mp: 1.0, e: "#ffd200" },
  CPA: { n: "CATHAY PACIFIC", nc: "#00645a", nf: "sans", f: "#e6e8e8", b: "#a8adad", by: -0.3, t: "#00645a", t2: W, m: S.stripe, mp: 0.95, e: "#00645a", wt: "#00645a" },
  HKE: { n: "HK express", nc: "#6a1f8f", nf: "round", t: "#6a1f8f", t2: "#f9a31a", m: S.split, mp: 1.0 },
  CRK: { n: "HONG KONG AIRLINES", nc: "#7a1f3d", nf: "sans", t: "#7a1f3d", t2: "#c8a95b", m: S.circle, mp: 0.22 },
  ANA: { n: "ANA", nc: "#0b2a7a", nf: "wide", ns: 1.3, c: [["#0b2a7a", -0.1, -0.02], ["#00a1e9", -0.02, 0.04]], t: "#0b2a7a", t2: "#00a1e9", m: S.split, mp: 1.3, e: "#0b2a7a" },
  JAL: { n: "JAPAN AIRLINES", nc: "#111111", nf: "sans", t: W, t2: "#c8102e", t3: "#c8102e", m: S.circle, mp: 0.33, e: W },
  APJ: { n: "peach", nc: "#d1006e", nf: "round", t: "#d1006e", t2: "#a2007d", m: S.gradient },
  SKY: { n: "SKYMARK", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#ffb612", m: S.split, mp: 1.0 },
  KAL: { n: "KOREAN AIR", nc: "#0b2a5b", nf: "sans", f: "#a6d5ef", b: "#c9ccd1", by: -0.15, c: [["#c9ccd1", -0.18, -0.12]], t: W, t2: "#c8102e", t3: "#0b2a5b", m: S.circle, mp: 0.3, e: "#a6d5ef" },
  AAR: { n: "ASIANA AIRLINES", nc: "#4d4d4f", nf: "sans", f: "#e8e6e1", t: "#4d4d4f", t2: "#c8102e", t3: "#f7a800", m: S.bands, mp: 0.15, e: "#4d4d4f" },
  JNA: { n: "JINAIR", nc: "#00a1de", nf: "round", t: "#00a1de", t2: "#7fd3f0", m: S.gradient },
  CCA: { n: "AIR CHINA", nc: "#111111", nf: "serif", t: W, t2: "#c8102e", t3: "#c8102e", m: S.circle, mp: 0.3, e: W, c: [["#c8102e", -0.26, -0.21]] },
  CES: { n: "CHINA EASTERN", nc: "#0b2a5b", nf: "sans", b: "#0b2a5b", by: -0.3, t: W, t2: "#c8102e", t3: "#0b2a5b", m: S.circle, mp: 0.3, e: "#0b2a5b" },
  CSN: { n: "CHINA SOUTHERN", nc: "#0b4ea2", nf: "sans", c: [["#0b4ea2", -0.14, -0.06]], t: "#4ab0e6", t2: "#c8102e", t3: "#c8102e", m: S.circle, mp: 0.26, e: W },
  CHH: { n: "HAINAN AIRLINES", nc: "#c8102e", nf: "serif", t: "#c8102e", t2: "#f7a800", t3: "#f7a800", m: S.circle, mp: 0.28 },
  CXA: { n: "XIAMEN AIR", nc: "#0b4ea2", nf: "sans", t: "#4ab0e6", t2: "#0b4ea2", m: S.split, mp: 1.0 },
  CSZ: { n: "SHENZHEN AIRLINES", nc: "#c8102e", nf: "serif", t: "#c8102e", t2: "#f7a800", m: S.circle, mp: 0.24 },
  CSC: { n: "SICHUAN AIRLINES", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: "#f7a800", m: S.split, mp: 1.0 },
  CQH: { n: "SPRING AIRLINES", nc: "#00845a", nf: "sans", t: "#00845a", t2: "#7ab929", m: S.circle, mp: 0.26 },
  EVA: { n: "EVA AIR", nc: "#00645a", nf: "wide", c: [["#00645a", -0.12, -0.03], ["#f7941d", -0.03, 0.02]], t: "#00645a", t2: "#f7941d", t3: "#f7941d", m: S.circle, mp: 0.24, e: "#00645a" },
  CAL: { n: "CHINA AIRLINES", nc: "#0b2a5b", nf: "serif", c: [["#0b2a5b", -0.12, -0.05]], t: W, t2: "#e8a0b4", t3: "#c8102e", m: S.circle, mp: 0.3, e: "#0b2a5b" },
  SJX: { n: "STARLUX", nc: "#b8995a", nf: "thin", t: "#2b2b2b", t2: "#b8995a", m: S.split, mp: 1.2, e: "#2b2b2b" },
  THA: { n: "THAI", nc: "#4b1e74", nf: "wide", ns: 1.3, t: "#4b1e74", t2: "#c69214", t3: "#e2007a", m: S.circle, mp: 0.32, e: "#4b1e74" },
  AIQ: { n: "AirAsia", nc: "#ff0000", nf: "italic", t: "#ff0000", t2: W, m: S.solid, e: "#ff0000", aft: 0.1 },
  AXM: { n: "AirAsia", nc: "#ff0000", nf: "italic", t: "#ff0000", t2: W, m: S.solid, e: "#ff0000", aft: 0.1 },
  MAS: { n: "MALAYSIA", nc: "#0b2a7a", nf: "sans", c: [["#c8102e", -0.12, -0.06], ["#0b2a7a", -0.06, -0.02]], t: W, t2: "#c8102e", t3: "#0b2a7a", m: S.stripe, mp: 0.8, e: W },
  GIA: { n: "Garuda Indonesia", nc: "#007a8a", nf: "sans", t: "#007a8a", t2: "#6bb9c4", m: S.gradient, e: "#007a8a", wt: "#007a8a" },
  LNI: { n: "Lion Air", nc: "#c8102e", nf: "wide", t: "#c8102e", t2: "#f7a800", m: S.split, mp: 1.0 },
  PAL: { lg: 0, n: "PHILIPPINE AIRLINES", nc: "#0b2a5b", nf: "sans", t: "#0b2a5b", t2: "#c8102e", t3: "#f7d117", m: S.flag, e: W },
  CEB: { n: "cebu pacific", nc: "#0067b1", nf: "round", t: "#ffcc00", t2: "#0067b1", m: S.split, mp: 0.9 },
  HVN: { n: "VIETNAM AIRLINES", nc: "#00647c", nf: "sans", t: "#00647c", t2: "#d4af37", t3: "#d4af37", m: S.circle, mp: 0.22, e: "#00647c" },
  VJC: { n: "vietjet", nc: "#e2001a", nf: "round", t: "#e2001a", t2: "#ffd200", m: S.split, mp: 0.95, e: "#e2001a" },
  AIC: { n: "AIR INDIA", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: "#7a1f6e", t3: "#d4a72c", m: S.stripe, mp: 0.7, e: "#7a1f6e", wt: "#c8102e" },
  AXB: { n: "Air India Express", nc: "#c8102e", nf: "sans", t: "#c8102e", t2: "#f47920", m: S.gradient },
  IGO: { n: "IndiGo", nc: "#1c1c6e", nf: "round", t: "#1c1c6e", t2: "#2b3cbe", m: S.gradient, e: "#1c1c6e", aft: 0.06 },
  VTI: { n: "vistara", nc: "#6b1d48", nf: "thin", t: "#6b1d48", t2: "#c9a227", m: S.split, mp: 1.1, e: "#6b1d48" },
  SEJ: { n: "SpiceJet", nc: "#c8102e", nf: "round", t: "#c8102e", t2: "#f7a800", m: S.split, mp: 1.0, b: "#c8102e", by: -0.55 },
  AKJ: { n: "Akasa Air", nc: "#ff6a2a", nf: "round", t: "#ff6a2a", t2: "#ff9f6b", m: S.gradient },
  ALK: { n: "SriLankan", nc: "#0b2a5b", nf: "serif", t: "#0b2a5b", t2: "#c8102e", m: S.split, mp: 1.0 },
  PIA: { n: "PIA", nc: "#00643c", nf: "wide", t: "#00643c", t2: W, m: S.flag, t3: "#00643c" },
  BBC: { n: "BIMAN", nc: "#00643c", nf: "sans", t: "#c8102e", t2: "#00643c", m: S.split, mp: 1.0 },
  QFA: { n: "QANTAS", nc: "#111111", nf: "wide", t: "#e0001b", t2: W, t3: "#e0001b", m: S.circle, mp: 0.28, e: "#c9ccd1", wt: "#e0001b", aft: 0.04 },
  QLK: { n: "QantasLink", nc: "#111111", nf: "sans", t: "#e0001b", t2: W, t3: "#e0001b", m: S.circle, mp: 0.26, e: "#c9ccd1" },
  VOZ: { n: "VIRGIN AUSTRALIA", nc: "#5c0b2e", nf: "italic", t: "#5c0b2e", t2: "#c8102e", m: S.gradient, e: "#5c0b2e" },
  JST: { n: "Jetstar", nc: "#ff6600", nf: "wide", t: "#111111", t2: "#ff6600", t3: "#ff6600", m: S.circle, mp: 0.2, e: "#111111" },
  ANZ: { n: "AIR NEW ZEALAND", nc: "#111111", nf: "sans", t: "#111111", t2: W, m: S.solid, e: "#111111", aft: 0.06 },
  FJI: { n: "FIJI AIRWAYS", nc: "#0b2a5b", nf: "sans", t: "#4a3b2c", t2: "#c8a95b", m: S.stripe, mp: 0.9 },
  // ---------------------------------------------------------------- Latin America
  TAM: { n: "LATAM", nc: "#1b1464", nf: "wide", t: "#1b1464", t2: "#e6007e", m: S.split, mp: 1.1, e: "#1b1464", b: "#1b1464", by: -0.6 },
  LAN: { n: "LATAM", nc: "#1b1464", nf: "wide", t: "#1b1464", t2: "#e6007e", m: S.split, mp: 1.1, e: "#1b1464", b: "#1b1464", by: -0.6 },
  LPE: { n: "LATAM", nc: "#1b1464", nf: "wide", t: "#1b1464", t2: "#e6007e", m: S.split, mp: 1.1, e: "#1b1464" },
  GLO: { n: "GOL", nc: "#ff6600", nf: "wide", ns: 1.3, t: "#ff6600", t2: "#ffffff", t3: "#ff6600", m: S.circle, mp: 0.26, e: "#ff6600" },
  AZU: { n: "Azul", nc: "#0b3d91", nf: "round", ns: 1.2, t: "#0b3d91", t2: "#00a1de", m: S.split, mp: 0.9, e: "#0b3d91" },
  ARG: { n: "AEROLINEAS ARGENTINAS", nc: "#0b2a5b", nf: "sans", c: [["#5fa8d3", -0.12, -0.04]], t: "#5fa8d3", t2: "#0b2a5b", m: S.gradient, e: "#0b2a5b" },
  AVA: { n: "avianca", nc: "#c8102e", nf: "round", t: "#c8102e", t2: "#c8102e", m: S.solid, e: "#c8102e", aft: 0.05 },
  SKU: { n: "SKY", nc: "#3a1f8a", nf: "round", t: "#3a1f8a", t2: "#e2007a", m: S.gradient },
  JAT: { n: "JetSMART", nc: "#1b3f8f", nf: "round", t: "#1b3f8f", t2: "#c8102e", m: S.split, mp: 1.0 },
  BWA: { n: "Caribbean", nc: "#0b2a5b", nf: "sans", t: "#00a1de", t2: "#f7a800", m: S.stripe, mp: 0.9 },
};

// Generated schemes for airlines without an entry: a stable hash picks the colours & motif.
const PALETTE = ["#0b2a5b", "#c8102e", "#00645a", "#4b1e74", "#ff6600", "#1d5fa6", "#7a1f3d", "#00843d", "#111111", "#0b6e8a", "#b8860b", "#d1006e", "#2e3192", "#00a1de", "#8a1538", "#3a3a3a"];

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

function generated(key, isAirline) {
  const h = hash(key || "?");
  const t = PALETTE[h % PALETTE.length];
  let t2 = PALETTE[(h >>> 5) % PALETTE.length];
  if (t2 === t) t2 = "#f7b52c";
  const m = [S.solid, S.split, S.stripe, S.circle, S.gradient, S.split][(h >>> 9) % 6];
  const g = { t, t2, t3: m === S.circle ? t2 : t, m, mp: m === S.circle ? 0.26 : m === S.stripe ? 0.9 : 1.0, e: (h >>> 13) % 3 ? W : t, generated: true };
  if (isAirline) {
    const style = (h >>> 15) % 4;
    if (style === 1) { g.b = t; g.by = -0.3; }
    else if (style === 2) g.c = [[t, -0.14, -0.04], [t2, -0.04, 0.0]];
    else if (style === 3) g.aft = 0.1;
  } else {
    // private / unknown operator: white with a simple cheatline in the tail colour
    g.c = [[t, -0.1, -0.02]];
  }
  return g;
}

/** Fully resolved scheme (defaults filled). Cached by airline / seed. */
const cache = new Map();
export function schemeFor(airlineIcao, seed = "") {
  const key = airlineIcao ? `A:${airlineIcao}` : `S:${seed}`;
  let s = cache.get(key);
  if (s) return s;
  const src = (airlineIcao && LIVERIES[airlineIcao]) || generated(airlineIcao || seed, !!airlineIcao);
  s = {
    code: airlineIcao || "", f: W, b: null, by: -0.05, c: [], aft: 0, t: "#c8102e", t2: null, t3: null, m: 0, mp: 1,
    e: "#c9ccd1", wt: null, st: null, n: "", nc: "#0b2a5b", nf: "sans", ns: 1, ...src,
  };
  s.b ||= s.f;
  s.t2 ||= s.t;
  s.t3 ||= s.m === S.circle ? s.t2 : s.t;
  s.wt ||= s.t;
  if (s.st === "t") s.st = s.t;
  s.st ||= "#d8dbdf";
  cache.set(key, s);
  return s;
}
export const hasLivery = code => !!LIVERIES[code];
export const LIVERY_CODES = Object.keys(LIVERIES);

export function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
