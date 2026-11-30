// Serialize-once / compress-once response bodies (gzip; brotli with HTTP_BROTLI=1).
//
// Route handlers may return a RawJson (already serialized JSON text, e.g. straight from a
// disk cache or built from per-aircraft fragments); anything else is serialized once per
// object identity, so results that are themselves cached (airport boards, METARs, layouts)
// are not re-stringified and re-gzipped on every request.
import zlib from "node:zlib";

/**
 * HTTP_BROTLI=1: brotli for clients that accept it (gzip otherwise). Off by default: on this app's JSON
 * (flights snapshot, OSM layouts, diorama areas) quality 5 is only 1.5-6.5 % smaller than gzip-6 for
 * about twice the CPU, and the live feed no longer goes over HTTP (see server/wire.js).
 */
export const brotliEnabled = /^(1|true|yes|on)$/i.test(process.env.HTTP_BROTLI || "");
const BR_QUALITY = 5; // 11 is far too slow to do per response

export class RawJson {
  constructor(json) {
    this.json = json;
    this._gz = null;
    this._br = null;
  }

  /** gzip once (zlib threadpool); concurrent requests share the same promise */
  gzip() {
    if (!this._gz) {
      this._gz = new Promise((ok, fail) => zlib.gzip(this.json, { level: 6 }, (e, b) => (e ? fail(e) : ok(b))));
      this._gz.catch(() => { this._gz = null; }); // don't remember failures
    }
    return this._gz;
  }

  /** brotli once (zlib threadpool); concurrent requests share the same promise */
  brotli() {
    if (!this._br) {
      const P = zlib.constants;
      const params = { [P.BROTLI_PARAM_QUALITY]: BR_QUALITY, [P.BROTLI_PARAM_MODE]: P.BROTLI_MODE_TEXT, [P.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(this.json) };
      this._br = new Promise((ok, fail) => zlib.brotliCompress(this.json, { params }, (e, b) => (e ? fail(e) : ok(b))));
      this._br.catch(() => { this._br = null; }); // don't remember failures
    }
    return this._br;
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
