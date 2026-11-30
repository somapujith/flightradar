// Watched flights, persisted in this browser (localStorage). A watch expires 24 h after it was set,
// or 30 min after the flight landed. Transient detector state lives in keys starting with "_" and
// is never written to storage.

const KEY = "aeroscope.watch.v1";
export const MAX_WATCHES = 20;
export const WATCH_TTL_MS = 24 * 3600e3;
export const LANDED_TTL_MS = 30 * 60e3;

const str = v => (typeof v === "string" ? v.slice(0, 24) : "");
const num = v => (Number.isFinite(v) ? v : 0);

/** a fresh watch record for a live track */
export function newWatch(t, now = Date.now()) {
  const m = t?.meta || {};
  return normalize({ id: t.id, cs: m.cs, reg: m.reg, fl: m.fl, from: m.from, to: m.to, t: now });
}

function normalize(w) {
  const st = w.st || {}, ev = w.ev || {};
  return {
    id: str(w.id), cs: str(w.cs), reg: str(w.reg), fl: str(w.fl), from: str(w.from), to: str(w.to), t: num(w.t),
    // last confirmed state: gnd (true / false / null = not observed yet), airborne = seen flying
    // during this watch, maxAlt (ft) since take-off, seenT / obsT = last fresh fix / last look (ms)
    st: {
      init: !!st.init, gnd: typeof st.gnd === "boolean" ? st.gnd : null, airborne: !!st.airborne, maxAlt: num(st.maxAlt),
      seenT: num(st.seenT), obsT: num(st.obsT), landedAt: num(st.landedAt), lost: !!st.lost,
    },
    // time each event was notified (delays: the delay in minutes last notified)
    ev: {
      taxi: num(ev.taxi), takeoff: num(ev.takeoff), tod: num(ev.tod), landing: num(ev.landing), lost: num(ev.lost),
      dlyDep: num(ev.dlyDep), dlyArr: num(ev.dlyArr),
    },
  };
}

export class WatchStore {
  constructor() {
    this.key = KEY;
    this.map = new Map();
    this.dirty = false;
    this.reload();
  }

  /** (re)read the stored list; records already known keep their transient detector state */
  reload() {
    const prev = this.map, next = new Map();
    try {
      const a = JSON.parse(localStorage.getItem(KEY) || "[]");
      if (Array.isArray(a)) {
        for (const raw of a) {
          if (!raw || typeof raw.id !== "string" || !raw.id || !Number.isFinite(raw.t)) continue;
          const w = normalize(raw), old = prev.get(w.id);
          if (old) for (const k of Object.keys(old)) if (k[0] === "_") w[k] = old[k];
          next.set(w.id, w);
        }
      }
    } catch { /* storage unavailable or corrupt: start empty */ }
    this.map = next;
  }

  get size() { return this.map.size; }
  has(id) { return !!id && this.map.has(id); }
  get(id) { return this.map.get(id) || null; }
  list() { return [...this.map.values()]; }
  add(w) { this.map.set(w.id, w); this.dirty = true; return w; }
  remove(id) { const had = this.map.delete(id); if (had) this.dirty = true; return had; }

  /** the flight's live id changed (e.g. an FR24-only track merged into its ICAO hex record) */
  rekey(w, id) {
    if (!id || id === w.id || this.map.has(id)) return false;
    this.map.delete(w.id);
    w.id = id;
    this.map.set(id, w);
    this.dirty = true;
    return true;
  }

  /** drop expired watches; returns the removed records */
  prune(now = Date.now()) {
    const out = [];
    for (const w of this.map.values()) {
      if (now - w.t > WATCH_TTL_MS || (w.st.landedAt && now - w.st.landedAt > LANDED_TTL_MS)) out.push(w);
    }
    for (const w of out) this.map.delete(w.id);
    if (out.length) this.dirty = true;
    return out;
  }

  save() {
    this.dirty = false;
    try { localStorage.setItem(KEY, JSON.stringify(this.list(), (k, v) => (k[0] === "_" ? undefined : v))); }
    catch { /* storage full / unavailable: watches last for this session only */ }
  }
}
