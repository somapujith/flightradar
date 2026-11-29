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
    return raw ? migrate(unpack(JSON.parse(raw))) : emptyBook();
  } catch { return emptyBook(); }
}

/** Serialise for localStorage. regs (up to 6000 records, ~85% of the document) are stored as
 *  positional rows instead of keyed objects, roughly halving the payload and stringify time. */
export function save(book) {
  trim(book);
  try { localStorage.setItem(STORE_KEY, JSON.stringify(pack(book))); return true; }
  catch { return false; }
}

// packed reg row: [reg, t, al, cs, n, first, last - first, ap, live, extra?]
const REG_KEYS = new Set(["t", "al", "cs", "n", "first", "last", "ap", "live"]);
function pack(book) {
  const rows = [];
  for (const reg in book.regs) {
    const r = book.regs[reg];
    if (!r) continue;
    const first = r.first || 0;
    const row = [reg, r.t || "", r.al || "", r.cs || "", r.n || 0, first, (r.last || first) - first, r.ap || "", r.live ? 1 : 0];
    let extra = null;
    for (const k in r) if (!REG_KEYS.has(k) && r[k] != null) (extra ||= {})[k] = r[k];
    if (extra) row.push(extra);
    rows.push(row);
  }
  return { ...book, regs: {}, regsPacked: rows };
}
function unpack(doc) {
  if (!doc || !Array.isArray(doc.regsPacked)) return doc;
  const regs = {};
  for (const row of doc.regsPacked) {
    if (!Array.isArray(row) || typeof row[0] !== "string") continue;
    const [reg, t, al, cs, n, first, dl, ap, live, extra] = row;
    regs[reg] = { t, al, cs, n, first, ap: ap || null, last: first + (dl || 0), live, ...(extra && typeof extra === "object" ? extra : {}) };
  }
  const { regsPacked, ...rest } = doc;
  return { ...rest, regs: { ...(doc.regs || {}), ...regs } };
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
