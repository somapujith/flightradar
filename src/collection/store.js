// Spotter's Logbook persistence: versioned JSON document in localStorage (small, synchronous, ~<1 MB).
// Schema v1 (see emptyBook). Export/import produce/accept the same document.

export const STORE_KEY = "aeroscope.logbook";
export const SCHEMA = 1;
const MAX_REGS = 6000, MAX_LOG = 80;

export function emptyBook() {
  return {
    schema: SCHEMA,
    created: Date.now(),
    xp: 0,
    stats: { spots: 0, selects: 0, ground: 0, night: 0, golden: 0, sec: 0, close: 0 },
    airlines: {},  // ICAO -> { n, first, ap, last, name? }
    types: {},     // ICAO type -> { n, first, ap, cat }
    cats: {},      // category -> { n, first }
    regs: {},      // registration -> { t, al, cs, n, first, ap, last, img?, credit? }
    airports: {},  // ICAO -> { n, first, name, city, cc, cont }
    ach: {},       // achievement id -> unlocked ts
    eggs: {},      // easter egg id -> found ts
    flags: {},     // one-shot facts used by achievements (night, golden hour, 7700, cockpit, ...)
    special: [],   // rare special-livery sightings [{ reg, al, t, ts }]
    viewed: {},    // tab -> ts the user last looked at it (drives NEW badges)
    log: [],       // recent events [{ ts, k, txt }]
  };
}

/** Bring any older/partial document up to the current schema (never throws). */
export function migrate(doc) {
  const base = emptyBook();
  if (!doc || typeof doc !== "object") return base;
  const out = { ...base, ...doc };
  for (const k of ["stats", "airlines", "types", "cats", "regs", "airports", "ach", "eggs", "flags", "viewed"]) {
    out[k] = { ...base[k], ...(doc[k] && typeof doc[k] === "object" && !Array.isArray(doc[k]) ? doc[k] : {}) };
  }
  for (const k of ["special", "log"]) out[k] = Array.isArray(doc[k]) ? doc[k].slice(-MAX_LOG) : [];
  out.xp = Number.isFinite(+doc.xp) ? +doc.xp : 0;
  out.schema = SCHEMA;
  return out;
}

export function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? migrate(JSON.parse(raw)) : emptyBook();
  } catch { return emptyBook(); }
}

export function save(book) {
  trim(book);
  try { localStorage.setItem(STORE_KEY, JSON.stringify(book)); return true; }
  catch { return false; }
}

function trim(book) {
  const regs = Object.entries(book.regs);
  if (regs.length > MAX_REGS) {
    regs.sort((a, b) => (b[1].last || 0) - (a[1].last || 0));
    book.regs = Object.fromEntries(regs.slice(0, MAX_REGS));
  }
  if (book.log.length > MAX_LOG) book.log.splice(0, book.log.length - MAX_LOG);
}

export function exportJson(book) {
  return JSON.stringify({ app: "AeroScope 3D", kind: "spotter-logbook", exported: new Date().toISOString(), ...book }, null, 1);
}

/** Merge an imported logbook into the current one (union, max counts, earliest first-seen). */
export function mergeInto(book, text) {
  const inc = migrate(JSON.parse(text));
  if (inc.kind && inc.kind !== "spotter-logbook") throw new Error("not a logbook file");
  const mergeMap = (a, b) => {
    for (const [k, v] of Object.entries(b)) {
      if (!v || typeof v !== "object") continue;
      const cur = a[k];
      if (!cur) { a[k] = v; continue; }
      cur.n = Math.max(cur.n || 0, v.n || 0);
      if (v.first && (!cur.first || v.first < cur.first)) { cur.first = v.first; if (v.ap) cur.ap = v.ap; }
      cur.last = Math.max(cur.last || 0, v.last || 0);
      for (const kk of Object.keys(v)) if (cur[kk] == null) cur[kk] = v[kk];
    }
  };
  for (const k of ["airlines", "types", "cats", "regs", "airports"]) mergeMap(book[k], inc[k]);
  for (const k of ["ach", "eggs"]) for (const [id, ts] of Object.entries(inc[k])) if (!book[k][id] || ts < book[k][id]) book[k][id] = ts;
  for (const [k, v] of Object.entries(inc.flags)) if (v && !book.flags[k]) book.flags[k] = v;
  for (const [k, v] of Object.entries(inc.stats)) if (Number.isFinite(v)) book.stats[k] = Math.max(book.stats[k] || 0, v);
  book.xp = Math.max(book.xp, inc.xp);
  book.special = [...book.special, ...inc.special].slice(-MAX_LOG);
  if (inc.created && inc.created < book.created) book.created = inc.created;
  return book;
}
