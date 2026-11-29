// Merged live aircraft state. Every provider pushes normalized observations here;
// the store keeps the freshest position per aircraft and merges metadata.
import { config } from "./config.js";

const META_KEYS = ["cs", "fl", "type", "reg", "from", "to", "al", "sq", "cat", "fr24Id"];

export class AircraftStore {
  constructor() {
    this.map = new Map();
    this.byFr24 = new Map();
    this.version = 0;
    this.removed = [];
  }

  /** obs: {hex?, fr24Id?, lat, lon, alt(ft), gs(kt), trk(deg), vs(fpm), gnd, t(ms), cs, fl, type, reg, from, to, al, sq, cat, roll, tr, src} */
  upsert(obs) {
    if (!Number.isFinite(obs.lat) || !Number.isFinite(obs.lon)) return;
    const hex = obs.hex ? obs.hex.toLowerCase().replace(/^~/, "") : "";
    let id = hex || (obs.fr24Id ? `fr${obs.fr24Id}` : null);
    if (!id) return;
    // an FR24-only record that later shows up with a hex: re-key it
    if (hex && obs.fr24Id && this.byFr24.has(obs.fr24Id) && this.byFr24.get(obs.fr24Id) !== hex) {
      const old = this.byFr24.get(obs.fr24Id);
      if (old.startsWith("fr")) this.remove(old);
    }
    let a = this.map.get(id);
    const v = ++this.version;
    if (!a) {
      a = { id, hex, posV: 0, metaV: 0, t: 0, srcT: {} };
      this.map.set(id, a);
    }
    if (obs.fr24Id) this.byFr24.set(obs.fr24Id, id);
    a.srcT[obs.src] = Date.now();

    // metadata: keep non-empty values; FR24 wins on route data
    let metaChanged = false;
    for (const k of META_KEYS) {
      const val = obs[k];
      if (val === undefined || val === null || val === "") continue;
      if (k === "from" || k === "to") {
        if (a[k] && obs.src !== "fr24" && a.routeSrc === "fr24") continue;
      }
      if (a[k] !== val) { a[k] = val; metaChanged = true; }
    }
    if ((obs.from || obs.to) && obs.src === "fr24") a.routeSrc = "fr24";
    if (metaChanged) a.metaV = v;

    // position: only accept newer fixes
    if (obs.t > a.t + 200) {
      a.lat = obs.lat; a.lon = obs.lon; a.alt = obs.alt ?? a.alt ?? 0;
      a.gs = obs.gs ?? 0; a.trk = obs.trk ?? a.trk ?? 0; a.vs = obs.vs ?? 0;
      a.gnd = !!obs.gnd; a.t = obs.t; a.src = obs.src;
      a.roll = obs.roll ?? null; a.tr = obs.tr ?? null;
      a.posV = v;
    }
  }

  remove(id) {
    const a = this.map.get(id);
    if (!a) return;
    this.map.delete(id);
    if (a.fr24Id && this.byFr24.get(a.fr24Id) === id) this.byFr24.delete(a.fr24Id);
    this.removed.push(id);
  }

  prune(now = Date.now()) {
    for (const a of this.map.values()) {
      const age = (now - a.t) / 1000;
      if (age > (a.gnd ? config.staleGroundSeconds : config.staleAirSeconds)) this.remove(a.id);
    }
  }

  get(id) { return this.map.get(id) || this.map.get(this.byFr24.get(id)); }

  static pos(a) {
    return [a.id, +a.lat.toFixed(5), +a.lon.toFixed(5), Math.round(a.alt), Math.round(a.trk * 10) / 10, Math.round(a.gs), Math.round(a.vs), a.gnd ? 1 : 0, a.t, a.roll ?? null, a.tr ?? null];
  }
  static meta(a) {
    return [a.id, a.cs || "", a.fl || "", a.type || "", a.reg || "", a.from || "", a.to || "", a.al || "", a.sq || "", a.src || "", a.fr24Id || "", a.cat || ""];
  }

  snapshot() {
    const p = [], m = [];
    for (const a of this.map.values()) { p.push(AircraftStore.pos(a)); m.push(AircraftStore.meta(a)); }
    return { p, m };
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

  counts() {
    const c = { total: this.map.size, fr24: 0, adsb: 0, ground: 0 };
    const now = Date.now();
    for (const a of this.map.values()) {
      if (now - (a.srcT.fr24 || 0) < 60000) c.fr24++;
      if (now - (a.srcT.adsb || 0) < 60000) c.adsb++;
      if (a.gnd) c.ground++;
    }
    return c;
  }
}
