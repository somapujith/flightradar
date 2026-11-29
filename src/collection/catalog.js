// Static catalogue for the Spotter's Logbook: continents, icons, levels, achievements, easter eggs.

const CONT_SRC = {
  AF: "DZ AO BJ BW BF BI CM CV CF TD KM CG CD CI DJ EG GQ ER ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU YT MA MZ NA NE NG RE RW SH ST SN SC SL SO ZA SS SD SZ TZ TG TN UG EH ZM ZW",
  AS: "AF AM AZ BH BD BT BN KH CN CY GE HK IN ID IR IQ IL JP JO KZ KW KG LA LB MO MY MV MN MM NP KP OM PK PS PH QA SA SG KR LK SY TW TJ TH TL TR TM AE UZ VN YE IO",
  EU: "AL AD AT BY BE BA BG HR CZ DK EE FO FI FR DE GI GR GG HU IS IE IM IT JE XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB VA AX SJ",
  NA: "AI AG AW BS BB BZ BM BQ VG CA KY CR CU CW DM DO SV GL GD GP GT HT HN JM MQ MX MS NI PA PR BL KN LC MF PM VC SX TT TC US VI UM",
  SA: "AR BO BR CL CO EC FK GF GY PY PE SR UY VE GS",
  OC: "AS AU CK FJ PF GU KI MH FM NR NC NZ NU NF MP PW PG PN WS SB TK TO TV VU WF",
  AN: "AQ TF HM BV",
};
const CONT = {};
for (const [c, list] of Object.entries(CONT_SRC)) for (const cc of list.split(" ")) CONT[cc] = c;
export const continentOf = cc => CONT[(cc || "").toUpperCase()] || null;
export const CONTINENTS = { NA: "North America", SA: "South America", EU: "Europe", AF: "Africa", AS: "Asia", OC: "Oceania", AN: "Antarctica" };

// ---------------------------------------------------------------- category silhouettes (top-down, 24x24)
const JET = "M12 1.6c.9 0 1.4 1 1.4 2.2v5.3l8 4.7v2.1l-8-2.5v4.5l2.4 1.8v1.6L12 20.4l-3.8.9v-1.6l2.4-1.8v-4.5l-8 2.5v-2.1l8-4.7V3.8c0-1.2.5-2.2 1.4-2.2z";
export const CAT_ICON = {
  heavy: `<path d="${JET}"/><circle cx="6.4" cy="12.6" r="1"/><circle cx="9" cy="11" r="1"/><circle cx="15" cy="11" r="1"/><circle cx="17.6" cy="12.6" r="1"/>`,
  wide: `<path d="${JET}"/><circle cx="8" cy="11.6" r="1.2"/><circle cx="16" cy="11.6" r="1.2"/>`,
  narrow: `<path d="${JET}" transform="translate(12 12) scale(.88) translate(-12 -12)"/>`,
  regional: `<path d="M12 2.5c.7 0 1.1.8 1.1 1.8v5.4l6.4 3.7v1.8l-6.4-2v4.3l2.8 1.6v1.4L12 19.6l-3.9.9v-1.4l2.8-1.6v-4.3l-6.4 2v-1.8l6.4-3.7V4.3c0-1 .4-1.8 1.1-1.8z"/>`,
  turboprop: `<path d="M12 2c.7 0 1.2.8 1.2 1.8V9h8.3v2.1l-8.3 1.1v5.4l2.6 1.4v1.6L12 19.9l-3.8.7V19l2.6-1.4v-5.4l-8.3-1.1V9h8.3V3.8C10.8 2.8 11.3 2 12 2z"/><rect x="5.2" y="6.6" width="3.2" height=".9" rx=".4"/><rect x="15.6" y="6.6" width="3.2" height=".9" rx=".4"/>`,
  bizjet: `<path d="M12 2c.6 0 1 .9 1 2v6.4l5.6 3.2v1.5L13 13.7v4.5l3.6 1.6v1.4L12 20l-4.6 1.2v-1.4l3.6-1.6v-4.5l-5.6 1.4v-1.5l5.6-3.2V4c0-1.1.4-2 1-2z"/><circle cx="10.2" cy="15.4" r=".9"/><circle cx="13.8" cy="15.4" r=".9"/>`,
  light: `<path d="M12 3.2c.6 0 1 .6 1 1.4v3.3h8.6v2.2H13v6.6l3 .8v1.6h-8v-1.6l3-.8V10.1H2.4V7.9H11V4.6c0-.8.4-1.4 1-1.4z"/><rect x="9.8" y="2" width="4.4" height=".9" rx=".4"/>`,
  heli: `<circle cx="12" cy="10" r="3.4"/><path d="M11.3 12.8h1.4v7.4h2.6v1.2H8.7v-1.2h2.6z"/><path d="M2.5 4.2l1-1 17 13.6-1 1zM20.5 4.2l1 1-17 13.6-1-1z" opacity=".75"/>`,
};
export const catIcon = (cat, cls = "") => `<svg class="cl-ico ${cls}" viewBox="0 0 24 24" aria-hidden="true">${CAT_ICON[cat] || CAT_ICON.narrow}</svg>`;

const hex = c => "#" + c.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("");
/** Little vertical-stabiliser swatch painted in an airline's tail colours. */
export function tailSvg(livery, opts = {}) {
  const uid = "t" + Math.random().toString(36).slice(2, 8);
  if (!livery) {
    return `<svg class="cl-tail ghost" viewBox="0 0 64 64" aria-hidden="true"><path d="M4 60 L38 8 Q40 4 45 4 L56 4 Q60 4 59 9 L52 60 Z" fill="currentColor" opacity=".16"/><text x="40" y="44" text-anchor="middle" font-size="18" font-weight="800" fill="currentColor" opacity=".35">?</text></svg>`;
  }
  const [tail, acc] = livery.map(hex);
  return `<svg class="cl-tail${opts.gold ? " gold" : ""}" viewBox="0 0 64 64" aria-hidden="true">
    <defs><clipPath id="${uid}"><path d="M4 60 L38 8 Q40 4 45 4 L56 4 Q60 4 59 9 L52 60 Z"/></clipPath>
    <linearGradient id="${uid}g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".25"/></linearGradient></defs>
    <g clip-path="url(#${uid})"><rect width="64" height="64" fill="${tail}"/>
    <path d="M0 52 L64 26 L64 36 L0 62 Z" fill="${acc}"/><circle cx="44" cy="22" r="6" fill="${acc}" opacity=".9"/><path d="M57 8 L51 58" stroke="rgba(0,0,0,.25)" stroke-width="1"/>
    <rect width="64" height="64" fill="url(#${uid}g)"/></g>
    <path d="M4 60 L38 8 Q40 4 45 4 L56 4 Q60 4 59 9 L52 60 Z" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="1.2"/>
    <rect x="2" y="59" width="56" height="3" rx="1.5" fill="rgba(255,255,255,.18)"/></svg>`;
}

// ---------------------------------------------------------------- levels
const TITLES = [[1, "Rookie Spotter"], [3, "Fence Hugger"], [5, "Avgeek"], [8, "Ramp Rat"], [12, "Tower Regular"], [16, "Jetstream Hunter"], [20, "Living Logbook"], [26, "Legend of the Apron"]];
export function levelOf(xp) {
  const lvl = Math.floor(Math.sqrt(Math.max(0, xp) / 40)) + 1;
  const lo = 40 * (lvl - 1) ** 2, hi = 40 * lvl ** 2;
  let title = TITLES[0][1];
  for (const [l, t] of TITLES) if (lvl >= l) title = t;
  return { lvl, title, lo, hi, frac: (xp - lo) / (hi - lo) };
}
export const XP = { aircraft: 2, reg: 5, type: 30, airline: 40, cat: 25, airport: 50, egg: 150, golden: 120 };

// ---------------------------------------------------------------- achievements
const n = o => Object.keys(o).length;
const conts = B => new Set(Object.values(B.airports).map(a => a.cont).filter(Boolean)).size;
const HEAVY = new Set(["A388", "A380", "B741", "B742", "B743", "B744", "B748", "B74S", "B74R"]);
const CARGO = new Set(["FDX", "UPS", "DHK", "BOX", "CLX", "GTI", "CKS", "ABW", "CAO", "CKK", "GEC", "BCS", "MPH", "QTR_C"]);
export const isHeavyType = t => HEAVY.has(t);
export const isCargo = al => CARGO.has(al);

const prog = (cur, max) => [Math.min(cur, max), max];
export const ACHIEVEMENTS = [
  { id: "first", icon: "👀", name: "First Contact", desc: "Spot your first aircraft up close", xp: 30, test: B => B.stats.spots >= 1, p: B => prog(B.stats.spots, 1) },
  { id: "spot25", icon: "📒", name: "Notebook Out", desc: "Spot 25 aircraft", xp: 60, test: B => B.stats.spots >= 25, p: B => prog(B.stats.spots, 25) },
  { id: "spot250", icon: "🔭", name: "Long Lens", desc: "Spot 250 aircraft", xp: 150, test: B => B.stats.spots >= 250, p: B => prog(B.stats.spots, 250) },
  { id: "spot1000", icon: "🏆", name: "Fence Legend", desc: "Spot 1,000 aircraft", xp: 400, test: B => B.stats.spots >= 1000, p: B => prog(B.stats.spots, 1000) },
  { id: "heavy", icon: "👑", name: "Queen of the Skies", desc: "Spot a four-engined heavy (A380 or 747)", xp: 120, test: B => !!B.flags.heavy },
  { id: "night", icon: "🦉", name: "Night Owl", desc: "Spot an aircraft in deep night", xp: 80, test: B => !!B.flags.night },
  { id: "golden", icon: "🌅", name: "Golden Hour", desc: "Spot an aircraft while the sun is low on the horizon", xp: 80, test: B => !!B.flags.goldenHour },
  { id: "liv10", icon: "🎨", name: "Paint Shop", desc: "Collect 10 airline liveries", xp: 100, test: B => n(B.airlines) >= 10, p: B => prog(n(B.airlines), 10) },
  { id: "liv25", icon: "🖌️", name: "Livery Hunter", desc: "Collect 25 airline liveries", xp: 250, test: B => n(B.airlines) >= 25, p: B => prog(n(B.airlines), 25) },
  { id: "liv50", icon: "🌈", name: "Rainbow Fleet", desc: "Collect 50 airline liveries", xp: 500, test: B => n(B.airlines) >= 50, p: B => prog(n(B.airlines), 50) },
  { id: "types15", icon: "🧩", name: "Type Rated", desc: "Spot 15 different aircraft types", xp: 150, test: B => n(B.types) >= 15, p: B => prog(n(B.types), 15) },
  { id: "allcats", icon: "🛩️", name: "Full Hangar", desc: "Spot every category: heavy to helicopter", xp: 300, test: B => n(B.cats) >= 8, p: B => prog(n(B.cats), 8) },
  { id: "heli", icon: "🚁", name: "Rotor Head", desc: "Spot a helicopter", xp: 80, test: B => !!B.cats.heli },
  { id: "biz", icon: "💼", name: "Jet Set", desc: "Spot a business jet", xp: 60, test: B => !!B.cats.bizjet },
  { id: "prop", icon: "🌀", name: "Prop Wash", desc: "Spot a turboprop", xp: 50, test: B => !!B.cats.turboprop },
  { id: "cargo", icon: "📦", name: "Special Delivery", desc: "Spot a cargo airline", xp: 80, test: B => !!B.flags.cargo },
  { id: "regs100", icon: "🔖", name: "Tail Number Nerd", desc: "Log 100 registrations", xp: 200, test: B => n(B.regs) >= 100, p: B => prog(n(B.regs), 100) },
  { id: "ground", icon: "🧯", name: "Ramp Rat", desc: "Spot 20 aircraft on the ground", xp: 80, test: B => B.stats.ground >= 20, p: B => prog(B.stats.ground, 20) },
  { id: "close", icon: "😮", name: "Face to Face", desc: "Get within 400 m of an aircraft", xp: 70, test: B => B.stats.close >= 1 },
  { id: "ap3", icon: "🛬", name: "Weekend Trip", desc: "Visit 3 airports", xp: 60, test: B => n(B.airports) >= 3, p: B => prog(n(B.airports), 3) },
  { id: "globe", icon: "🌍", name: "Globetrotter", desc: "Visit 10 airports on 4 continents", xp: 300, test: B => n(B.airports) >= 10 && conts(B) >= 4, p: B => [Math.min(n(B.airports), 10) + Math.min(conts(B), 4), 14] },
  { id: "rare", icon: "🦜", name: "Rare Bird", desc: "Spot a type that makes up under 0.5% of the traffic", xp: 120, test: B => !!B.flags.rare },
  { id: "e7700", icon: "🚨", name: "Emergency Watch", desc: "Witness a squawk 7700", xp: 150, test: B => !!B.flags.sq7700 },
  { id: "cockpit", icon: "🧑‍✈️", name: "Cockpit Pilot", desc: "Ride along in the cockpit camera", xp: 50, test: B => !!B.flags.cockpit },
  { id: "tower", icon: "🗼", name: "Cleared to Land", desc: "Watch from the control tower", xp: 50, test: B => !!B.flags.tower },
  { id: "curious", icon: "🔍", name: "Curious Mind", desc: "Inspect 15 aircraft", xp: 60, test: B => B.stats.selects >= 15, p: B => prog(B.stats.selects, 15) },
  { id: "hour", icon: "⏱️", name: "Dedicated", desc: "Spend an hour at the fence", xp: 150, test: B => B.stats.sec >= 3600, p: B => prog(Math.floor(B.stats.sec / 60), 60) },
  { id: "s7600", icon: "📻", name: "Radio Silence", desc: "…", hidden: true, xp: 150, test: B => !!B.flags.sq7600, reveal: "Witness a squawk 7600 (lost comms)" },
  { id: "unicorn", icon: "🦄", name: "Unicorn", desc: "…", hidden: true, xp: 200, test: B => !!B.flags.unicorn, reveal: "Spot the only aircraft of its type in the sky" },
  { id: "eggs3", icon: "🥚", name: "Egg Hunter", desc: "Find 3 easter eggs", xp: 150, test: B => n(B.eggs) >= 3, p: B => prog(n(B.eggs), 3) },
  { id: "eggsall", icon: "🐣", name: "Nothing Left Unturned", desc: "Find every easter egg", xp: 500, test: (B, total) => n(B.eggs) >= total, p: (B, total) => prog(n(B.eggs), total) },
];

// ---------------------------------------------------------------- easter eggs (shown as ??? until found)
export const EGGS = [
  { id: "ufo", icon: "🛸", name: "Unidentified", hint: "Old-school gamers know the code…", how: "Typed the Konami code (↑↑↓↓←→←→BA)" },
  { id: "ufoclick", icon: "👽", name: "Close Encounter", hint: "Some visitors can be touched.", how: "Clicked the UFO mid-flight" },
  { id: "tower", icon: "🗼", name: "Tower Talks Back", hint: "Knock, knock… knock knock knock.", how: "Clicked a control tower 5 times" },
  { id: "golden", icon: "✨", name: "Special Livery", hint: "Keep spotting. Some paint jobs are one in a hundred.", how: "Spotted a rare gold special livery" },
  { id: "santa", icon: "🎅", name: "Sleigh Tracker", hint: "Check the skies on a certain winter night.", how: "Tracked Santa's sleigh (24 December)" },
  { id: "paper", icon: "📄", name: "Paper Pilot", hint: "Hold a key that lifts things up, and move.", how: "Held Shift and drew a paper-plane trail" },
  { id: "wright", icon: "🪁", name: "Kitty Hawk", hint: "The brand has a history. Tap it a few times.", how: "Clicked the AeroScope logo 7 times" },
  { id: "jumbo", icon: "🐘", name: "Jumbo Jet", hint: "Type the number of the Queen.", how: "Typed 747" },
  { id: "midnight", icon: "🕛", name: "Witching Hour", hint: "Be here when the day turns over.", how: "Had AeroScope open at local midnight" },
];
