// Serialize-once / gzip-once response bodies.
//
// Route handlers may return a RawJson (already serialized JSON text, e.g. straight from a
// disk cache or built from per-aircraft fragments); anything else is serialized once per
// object identity, so results that are themselves cached (airport boards, METARs, layouts)
// are not re-stringified and re-gzipped on every request.
import zlib from "node:zlib";

export class RawJson {
  constructor(json) {
    this.json = json;
    this._gz = null;
  }

  /** gzip once (zlib threadpool); concurrent requests share the same promise */
  gzip() {
    if (!this._gz) {
      this._gz = new Promise((ok, fail) => zlib.gzip(this.json, { level: 6 }, (e, b) => (e ? fail(e) : ok(b))));
      this._gz.catch(() => { this._gz = null; }); // don't remember failures
    }
    return this._gz;
  }
}

const memo = new WeakMap();
/** RawJson for any route result (objects memoised by identity) */
export function toRawJson(v) {
  if (v instanceof RawJson) return v;
  if (v === null || typeof v !== "object") return new RawJson(JSON.stringify(v) ?? "");
  let r = memo.get(v);
  if (!r) { r = new RawJson(JSON.stringify(v)); memo.set(v, r); }
  return r;
}

/** small LRU bounded by an approximate byte budget */
export class ByteLru {
  constructor(maxBytes, maxEntries = 64) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.map = new Map();
    this.bytes = 0;
  }

  get(k) {
    const e = this.map.get(k);
    if (!e) return undefined;
    this.map.delete(k); this.map.set(k, e); // most recently used last
    return e.v;
  }

  set(k, v, bytes) {
    this.delete(k);
    this.map.set(k, { v, bytes });
    this.bytes += bytes;
    while (this.map.size > 1 && (this.bytes > this.maxBytes || this.map.size > this.maxEntries)) this.delete(this.map.keys().next().value);
  }

  delete(k) {
    const e = this.map.get(k);
    if (!e) return;
    this.map.delete(k);
    this.bytes -= e.bytes;
  }
}
