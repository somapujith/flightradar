// Merged live aircraft state. Every provider pushes normalized observations here;
// the store keeps the freshest position per aircraft and merges metadata.
//
// Identity: records are keyed by ICAO hex. FR24 sometimes has no hex (FAA radar,
// FLARM, estimated tracks); such records are keyed `fr<fr24Id>` and, as soon as the
// same aircraft is recognised from another observation (hex attached later, or same
// callsign close by), the other key is aliased onto the existing record so the
// aircraft is never shown twice and never changes id (no pop / flicker on clients).
//
// Pruning is evidence based: providers report every area they covered
// (coverEvent). An aircraft is dropped once each source that was tracking it has
// looked at its predicted position and not seen it, or when it exceeds a hard age.
// Aircraft in areas nobody could refresh (e.g. FR24 rate limited) simply coast.
import { config } from "./config.js";

const META_KEYS = ["cs", "fl", "type", "reg", "from", "to", "al", "sq", "cat", "fr24Id"];
const HEX_RE = /^[0-9a-f]{6}$/;
const D2R = Math.PI / 180;
const KT_KMS = 0.000514444; // knots -> km/s
const GENERIC_CS = new Set(["", "BLOCKED", "NONE", "UNKNOWN", "TEST", "N/A"]);
/** observation `src` tags of the community ADS-B networks (readsb v2 sources) */
export const ADSB_SOURCES = ["adsbfi", "airplaneslive", "adsblol"];
/** last time any community ADS-B source saw this record (ms, 0 = never) */
export const adsbSeen = a => Math.max(a.srcT.adsbfi || 0, a.srcT.airplaneslive || 0, a.srcT.adsblol || 0, a.srcT.adsb || 0);

const kmBetween = (la1, lo1, la2, lo2) => {
  let dLo = lo2 - lo1;
  if (dLo > 180) dLo -= 360; else if (dLo < -180) dLo += 360;
  const x = dLo * Math.cos(((la1 + la2) / 2) * D2R), y = la2 - la1;
  return Math.hypot(x, y) * 111.2;
};

/** dead-reckoned position of a record at time t (ms); pass `out` to avoid allocating (hot loops) */
function predict(a, t, out = [0, 0]) {
  const dt = Math.min(600, Math.max(0, (t - a.t) / 1000));
  if (a.gnd || !a.gs) { out[0] = a.lat; out[1] = a.lon; return out; }
  const d = a.gs * KT_KMS * dt, th = (a.trk || 0) * D2R;
  const lat = a.lat + (d * Math.cos(th)) / 111.2;
  let lon = a.lon + (d * Math.sin(th)) / (111.2 * Math.max(0.05, Math.cos(a.lat * D2R)));
  if (lon > 180) lon -= 360; else if (lon < -180) lon += 360;
  out[0] = Math.max(-89.9, Math.min(89.9, lat)); out[1] = lon;
  return out;
}
const SCRATCH = [0, 0];

export class AircraftStore {
  constructor() {
    this.map = new Map();
    this.alias = new Map(); // hex | fr<fr24Id> -> record id
    this.byCs = new Map(); // callsign -> record id
    this.version = 0;
    this.removed = [];
    this.cover = []; // coverage events, oldest first
    this.stats = { merged: 0, rejected: 0, prunedEvidence: 0, prunedAge: 0 };
  }

  /** A provider looked at an area. ev: {src, t, box:[n,s,w,e]} | {src, t, circle:[lat,lon,km]} */
  coverEvent(ev) {
    this.cover.push(ev);
    const cut = Date.now() - 20 * 60000;
    while (this.cover.length && this.cover[0].t < cut) this.cover.shift();
  }

  resolve(key) {
    let id = key, n = 0;
    while (this.alias.has(id) && n++ < 4) id = this.alias.get(id);
    return this.map.has(id) ? id : null;
  }

  /** existing record that is evidently the same aircraft (same callsign, close by, no conflicting hex) */
  matchByCallsign(obs, hex) {
    const cs = obs.cs?.trim().toUpperCase();
    if (!cs || cs.length < 3 || GENERIC_CS.has(cs)) return null;
    const id = this.byCs.get(cs);
    const a = id && this.map.get(id);
    if (!a || a.cs !== cs) return null;
    // FR24 fills the callsign of "blocked" aircraft with the type code: not an identity
    if (cs === String(obs.type || "").toUpperCase() || cs === String(a.type || "").toUpperCase()) return null;
    if (hex && a.hex && a.hex !== hex) return null;
    if (!hex && !a.hex && a.fr24Id && obs.fr24Id && a.fr24Id !== obs.fr24Id) return null;
    const [pl, po] = predict(a, obs.t || Date.now());
    return kmBetween(pl, po, obs.lat, obs.lon) < 40 ? a : null;
  }

  /** obs: {hex?, fr24Id?, lat, lon, alt(ft), gs(kt), trk(deg), vs(fpm), gnd, t(ms), cs, fl, type, reg, from, to, al, sq, cat, roll, tr, src} */
  upsert(obs) {
    if (!Number.isFinite(obs.lat) || !Number.isFinite(obs.lon) || Math.abs(obs.lat) > 90) return;
    if (obs.lat === 0 && obs.lon === 0) return;
    const now = Date.now();
    const rawHex = (obs.hex || "").toLowerCase().replace(/^~/, "");
    const hex = HEX_RE.test(rawHex) && rawHex !== "000000" ? rawHex : "";
    const frKey = obs.fr24Id ? `fr${obs.fr24Id}` : "";
    if (!hex && !frKey) return;

    let id = (hex && this.resolve(hex)) || (frKey && this.resolve(frKey)) || null;
    if (!id) {
      const m = this.matchByCallsign(obs, hex);
      if (m) { id = m.id; this.stats.merged++; }
    }
    let a = id && this.map.get(id);
    const v = ++this.version;
    if (!a) {
      id = hex || frKey;
      a = { id, hex, posV: 0, metaV: 0, t: 0, srcT: {}, rollT: 0 };
      this.map.set(id, a);
    }
    // a separate FR24-only record turned out to be this aircraft: drop the duplicate
    if (frKey && frKey !== id && this.map.has(frKey) && !this.map.get(frKey).hex) { this.remove(frKey); this.stats.merged++; }
    if (hex && !a.hex) a.hex = hex;
    if (hex && hex !== id) this.alias.set(hex, id);
    if (frKey && frKey !== id) this.alias.set(frKey, id);
    // only fresh observations count as "this source currently sees the aircraft"
    if (now - obs.t < 120000) a.srcT[obs.src] = now;

    // metadata: keep non-empty values; FR24 wins on route data
    let metaChanged = false;
    for (const k of META_KEYS) {
      let val = obs[k];
      if (val === undefined || val === null || val === "") continue;
      if (k === "cs") val = String(val).trim().toUpperCase();
      if ((k === "from" || k === "to") && a[k] && obs.src !== "fr24" && a.routeSrc === "fr24") continue;
      if (a[k] !== val) {
        if (k === "cs" && this.byCs.get(a.cs) === id) this.byCs.delete(a.cs);
        a[k] = val; metaChanged = true;
      }
    }
    if (a.cs) this.byCs.set(a.cs, id);
    if ((obs.from || obs.to) && obs.src === "fr24") a.routeSrc = "fr24";
    if (metaChanged) a.metaV = v;

    // position: only accept newer fixes
    if (!(obs.t > a.t + 200)) return;
    if (a.t && obs.src !== a.src && now - (a.srcT[a.src] || 0) < 20000 && obs.t - a.t < 60000) {
      // another source contradicting the source that is actively tracking it: ignore
      // implausible jumps (bad MLAT / estimated positions) instead of snapping back and forth
      const [pl, po] = predict(a, obs.t);
      if (kmBetween(pl, po, obs.lat, obs.lon) > 8 + (a.gs || 0) * KT_KMS * 0.3 * ((obs.t - a.t) / 1000)) { this.stats.rejected++; return; }
    }
    a.lat = obs.lat; a.lon = obs.lon;
    a.gnd = !!obs.gnd;
    a.alt = a.gnd ? 0 : (Number.isFinite(obs.alt) ? obs.alt : a.alt ?? 0);
    a.gs = Number.isFinite(obs.gs) ? obs.gs : 0;
    a.trk = Number.isFinite(obs.trk) ? obs.trk : a.trk ?? 0;
    a.vs = a.gnd ? 0 : (Number.isFinite(obs.vs) ? obs.vs : 0);
    a.t = obs.t; a.src = obs.src;
    if (obs.roll != null || obs.tr != null) { a.roll = obs.roll ?? null; a.tr = obs.tr ?? null; a.rollT = obs.t; }
    else if (obs.t - a.rollT > 12000) { a.roll = null; a.tr = null; } // keep a recent measured bank across sources
    a.posV = v;
  }

  remove(id) {
    const a = this.map.get(id);
    if (!a) return;
    this.map.delete(id);
    if (a.hex && this.alias.get(a.hex) === id) this.alias.delete(a.hex);
    if (a.fr24Id && this.alias.get(`fr${a.fr24Id}`) === id) this.alias.delete(`fr${a.fr24Id}`);
    if (a.cs && this.byCs.get(a.cs) === id) this.byCs.delete(a.cs);
    this.removed.push(id);
  }

  /** number of coverage events of `src` after time `since` that looked at a's predicted position and did not see it */
  misses(a, src, since) {
    const ev = this.cover;
    let lo = 0, hi = ev.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ev[mid].t <= since) lo = mid + 1; else hi = mid; }
    let n = 0;
    for (let i = lo; i < ev.length; i++) {
      const e = ev[i];
      if (e.src !== src) continue;
      const pr = predict(a, e.t, SCRATCH), la = pr[0], lo2 = pr[1];
      if (e.box) {
        const [N, S, W, E] = e.box, m = 0.3;
        if (la < N - m && la > S + m && lo2 > W + m && lo2 < E - m) n++;
      } else if (kmBetween(la, lo2, e.circle[0], e.circle[1]) < e.circle[2] - 30) n++;
      if (n >= 2) break;
    }
    return n;
  }

  prune(now = Date.now()) {
    for (const a of this.map.values()) {
      const age = (now - a.t) / 1000;
      if (age < 60) continue;
      if (age > (a.gnd ? config.staleGroundSeconds : config.staleMaxSeconds)) { this.stats.prunedAge++; this.remove(a.id); continue; }
      const need = age > (a.gnd ? config.staleGroundSeconds * 0.6 : config.staleAirSeconds) ? 1 : 2;
      let tracking = 0, gone = 0;
      for (const src in a.srcT) {
        if (now - a.srcT[src] > 15 * 60000) continue;
        tracking++;
        if (this.misses(a, src, a.srcT[src] + 1000) >= need) gone++;
      }
      if (tracking && gone === tracking) { this.stats.prunedEvidence++; this.remove(a.id); }
    }
  }

  get(id) { const k = this.resolve(id); return k ? this.map.get(k) : undefined; }

  static pos(a) {
    return [a.id, +a.lat.toFixed(5), +a.lon.toFixed(5), Math.round(a.alt), Math.round(a.trk * 10) / 10, Math.round(a.gs), Math.round(a.vs), a.gnd ? 1 : 0, a.t, a.roll ?? null, a.tr ?? null];
  }
  static meta(a) {
    return [a.id, a.cs || "", a.fl || "", a.type || "", a.reg || "", a.from || "", a.to || "", a.al || "", a.sq || "", a.src || "", a.fr24Id || "", a.cat || ""];
  }

  // Serialized fragments, cached per record: a position is stringified once per change (not
  // once per client / snapshot / request). Byte-identical to JSON.stringify(pos(a) | meta(a)).
  static posJson(a) {
    if (a._pjV !== a.posV) { a._pj = JSON.stringify(AircraftStore.pos(a)); a._pjV = a.posV; }
    return a._pj;
  }
  static metaJson(a) {
    // meta carries `src`, which changes with positions (no metaV bump): key on both
    if (a._mjV !== a.metaV || a._mjS !== a.src) { a._mj = JSON.stringify(AircraftStore.meta(a)); a._mjV = a.metaV; a._mjS = a.src; }
    return a._mj;
  }

  snapshot() {
    const p = [], m = [];
    for (const a of this.map.values()) { p.push(AircraftStore.pos(a)); m.push(AircraftStore.meta(a)); }
    return { p, m };
  }

  /** `"p":[...],"m":[...]` (the body of JSON.stringify({...snapshot()})), cached per store version */
  snapshotJson() {
    if (this._snapV === this.version && this._snapSize === this.map.size) return this._snapJson;
    const p = new Array(this.map.size), m = new Array(this.map.size);
    let i = 0;
    for (const a of this.map.values()) { p[i] = AircraftStore.posJson(a); m[i++] = AircraftStore.metaJson(a); }
    this._snapJson = `"p":[${p.join(",")}],"m":[${m.join(",")}]`;
    this._snapV = this.version; this._snapSize = this.map.size;
    return this._snapJson;
  }

  /**
   * Broadcast message for everything that changed since `sinceVersion`, serialized once:
   * identical to JSON.stringify({type: "u", now, ...delta(sinceVersion)}); null when nothing changed.
   */
  deltaJson(sinceVersion, now = Date.now()) {
    const p = [], m = [];
    for (const a of this.map.values()) {
      if (a.posV > sinceVersion) p.push(AircraftStore.posJson(a));
      if (a.metaV > sinceVersion) m.push(AircraftStore.metaJson(a));
    }
    const r = this.removed; this.removed = [];
    if (!p.length && !m.length && !r.length) return null;
    return `{"type":"u","now":${now},"p":[${p.join(",")}],"m":[${m.join(",")}],"r":${JSON.stringify(r)}}`;
  }

  delta(sinceVersion) {
    const p = [], m = [];
    for (const a of this.map.values()) {
      if (a.posV > sinceVersion) p.push(AircraftStore.pos(a));
      if (a.metaV > sinceVersion) m.push(AircraftStore.meta(a));
    }
    const r = this.removed; this.removed = [];
    return { p, m, r };
  }

  /** aircraft positions for tile planning: [lat, lon] of everything known */
  positions() {
    const out = [];
    for (const a of this.map.values()) out.push([a.lat, a.lon]);
    return out;
  }

  /** counts().bySrc, recomputed at most every 5 s (per-source aircraft in status payloads) */
  srcCounts(now = Date.now()) {
    if (!this._srcC || now - this._srcC.t >= 5000) this._srcC = { t: now, v: this.counts().bySrc };
    return this._srcC.v;
  }

  /** adsb / both = any community ADS-B source; bySrc = per source tag (seen in the last 5 min) */
  counts() {
    const c = { total: this.map.size, fr24: 0, adsb: 0, both: 0, ground: 0, fresh60: 0, stale: 0, bySrc: { fr24: 0 } };
    for (const id of ADSB_SOURCES) c.bySrc[id] = 0;
    const now = Date.now();
    for (const a of this.map.values()) {
      const f = now - (a.srcT.fr24 || 0) < 300000, d = now - adsbSeen(a) < 300000;
      if (f) c.fr24++;
      if (d) c.adsb++;
      if (f && d) c.both++;
      for (const src in a.srcT) if (now - a.srcT[src] < 300000) c.bySrc[src] = (c.bySrc[src] || 0) + 1;
      if (a.gnd) c.ground++;
      const age = now - a.t;
      if (age < 60000) c.fresh60++;
      if (age > 90000) c.stale++;
    }
    return c;
  }
}
