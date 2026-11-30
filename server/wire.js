// Compact binary live feed ("wire v2"), opt-in per WebSocket: a browser that connects to
// /ws?v=2 gets ArrayBuffer frames instead of the JSON {type:"snap"|"u"} messages (which every
// other client - old cached bundles, test tools, server/history.js testIngest - still gets).
// Render's proxy strips permessage-deflate, so the savings have to come from the format itself:
//
//  - every aircraft gets a small per-connection index; metadata (callsign, type, route, ...) is
//    sent once per aircraft and afterwards only the fields that changed
//  - positions are bit-packed (~15 bytes instead of ~65 bytes of JSON), quantized to the precision
//    the JSON already had (1e-5 deg, 1 ft, 0.1 deg, 1 kt, 1 fpm, 10 ms)
//  - the first frame (snapshot of everything) is columnar, sorted by ICAO hex and gzipped once,
//    shared by every client that connects within a second (gunzipped with DecompressionStream)
//  - view-aware rates: the client reports its camera (coarse) and ids it must keep fresh. A pending
//    position update is sent once the client's copy is older than an interval that grows with the
//    distance from the camera (~1 s per 20 km), capped at 60 s inside the visible horizon (so no
//    icon turns "stale" (> 90 s) that would not otherwise) and 240 s behind the horizon, in a
//    hidden tab or during replay. The client extrapolates in between, as it always did.
//
// Server cost: one sync pass over the store per tick (shared), then per client one pass over the
// index arrays (typed-array compares) and bit-packing of only the records that client gets.
// Per-client state is a few typed arrays indexed by the server's aircraft index (~30 B / aircraft).
//
// Frame layout (little endian; the decoder is src/feed/wire.js - keep both in sync):
//   u8 0x52 'R', u8 version (2), u8 kind (1 snapshot = full state / reset, 2 update), f64 server now (ms)
//   varint n, n x string            source names appended to the connection's source table
// update (kind 2), all lists by ascending index, indices delta-coded (delta - 1):
//   varint n, n x varint            removals
//   varint n, n x def               metadata: varint dIdx, varint mask, fields (see F_* bits)
//   varint n, bitstream             positions, LSB-first bits, padded to a byte:
//     vbits(dIdx) delta:1 gnd:1, then absolute: lat:25 lon:26 [alt:17] trk:12 gs:11
//     or delta from the client's previous position of that aircraft (zigzag vbits; alt/trk/gs: 0 = same | 1 + vbits)
//     then [vs: 0 | 1+16] vbits(age)
//     src: 0 (same as previous record) | 1+4 (index) ; extra: 0 | 1 hasRoll:1 hasTr:1 [roll:16] [tr:16]
// snapshot (kind 1), columnar; row r is index r:
//   varint n; varint nHex, nHex x varint (hex id - previous hex id), (n - nHex) x string id
//   NUL-terminated string columns: cs, fl (or its prefix), u8 x n fl suffix length taken from cs,
//   type, reg, from, to, al ("\x01" = first 3 chars of cs), sq, cat
//   columns: u32 lat, u32 lon, u24 alt, u16 trk, u16 gs, u16 vs+32768, u24 age, u8 flags
//   (gnd | roll<<1 | tr<<2 | src<<3), then i16 roll / i16 tr of the rows that have them
// strings: varint byte length + UTF-8. dict strings (type/from/to/al/cat/flight prefix): varint x;
// x = 0: inline string follows (not stored); x odd: defines entry x>>1 (string follows); x even: entry x>>1.
// vbits(v): 5-bit bit length L, then the low L-1 bits (top bit implicit).
// lat q = (lat+90)*1e5, lon q = (lon+180)*1e5, alt = ft+2000, trk = deg*10, age = (now-t)/10ms + 1000,
// roll = deg*100 + 32768, tr = deg/s*1000 + 32768.
import zlib from "node:zlib";

const VERSION = 2, MAGIC = 0x52;
const KIND_SNAP = 1, KIND_UPD = 2;
// def mask bits
const F_FULL = 1, F_ID = 2, F_IDHEX = 4, F_CS = 8, F_FL = 16, F_FLDER = 32, F_TYPE = 64, F_REG = 128,
  F_FROM = 256, F_TO = 512, F_AL = 1024, F_ALDER = 2048, F_SQOCT = 4096, F_SQ = 8192, F_CAT = 16384;
// metadata fields tracked per aircraft (fr24Id is server-side only: the browser never uses it)
const MF = ["cs", "fl", "type", "reg", "from", "to", "al", "sq", "cat"];
const NMF = MF.length;
const MF_CS = 0, MF_FL = 1, MF_TYPE = 2, MF_REG = 3, MF_FROM = 4, MF_TO = 5, MF_AL = 6, MF_SQ = 7, MF_CAT = 8;

const D2R = Math.PI / 180;
const R_KM = 6371;
const FAR_MS = 240000; // behind the horizon / tab hidden / replay: refresh at least this often
const MID_MS = 60000; // anywhere in view: never let the client's fix age past this (stale = 90 s)
const MS_PER_KM = 50; // interval grows 1 s per 20 km of distance from the camera
const CAM_SLACK_KM = 16; // the camera position arrives rounded to 0.2 deg
const AC_HORIZON = Math.acos(R_KM / (R_KM + 12)); // an aircraft at FL390 is visible this far beyond the earth's limb
const MAX_SRC = 16;
const PACK = 2097152; // 2^21: (client index, server index) pairs packed into one number for sorting
const HEX6 = /^[0-9a-f]{6}$/;
const OCT4 = /^[0-7]{4}$/;

// ------------------------------------------------------------------ writer
class Writer {
  constructor(size) { this.b = Buffer.allocUnsafe(size); this.o = 0; this.acc = 0; this.n = 0; }
  reset() { this.o = 0; this.acc = 0; this.n = 0; return this; }
  room(k) {
    if (this.o + k <= this.b.length) return;
    const nb = Buffer.allocUnsafe(Math.max(this.b.length * 2, this.o + k + 4096));
    this.b.copy(nb, 0, 0, this.o);
    this.b = nb;
  }
  u8(v) { this.room(1); this.b[this.o++] = v; }
  u16(v) { this.room(2); this.b[this.o++] = v & 255; this.b[this.o++] = (v >>> 8) & 255; }
  u24(v) { this.room(3); this.b[this.o++] = v & 255; this.b[this.o++] = (v >>> 8) & 255; this.b[this.o++] = (v >>> 16) & 255; }
  u32(v) { this.room(4); this.b.writeUInt32LE(v >>> 0, this.o); this.o += 4; }
  f64(v) { this.room(8); this.b.writeDoubleLE(v, this.o); this.o += 8; }
  /** unsigned LEB128 */
  vu(v) {
    this.room(8);
    while (v >= 128) { this.b[this.o++] = (v % 128) | 128; v = Math.floor(v / 128); }
    this.b[this.o++] = v;
  }
  /** varint length + UTF-8 */
  str(s) {
    const len = Buffer.byteLength(s);
    this.vu(len);
    this.room(len);
    this.b.write(s, this.o, len, "utf8");
    this.o += len;
  }
  /** NUL-terminated UTF-8 (NULs inside are dropped) */
  cstr(s) {
    const n = s.length;
    let ascii = true;
    for (let k = 0; k < n; k++) if (s.charCodeAt(k) > 127) { ascii = false; break; }
    if (ascii) {
      this.room(n + 1);
      for (let k = 0; k < n; k++) { const c = s.charCodeAt(k); if (c) this.b[this.o++] = c; }
    } else {
      const t = s.replace(/\0/g, ""), len = Buffer.byteLength(t);
      this.room(len + 1);
      this.b.write(t, this.o, len, "utf8");
      this.o += len;
    }
    this.b[this.o++] = 0;
  }
  /** k <= 24 bits, LSB first */
  bits(v, k) {
    this.room(4);
    this.acc = (this.acc | (v << this.n)) >>> 0;
    this.n += k;
    while (this.n >= 8) { this.b[this.o++] = this.acc & 255; this.acc >>>= 8; this.n -= 8; }
  }
  /** variable length: 5-bit bit length L, then the low L-1 bits (v < 2^30) */
  vbits(v) {
    if (v <= 0) { this.bits(0, 5); return; }
    const L = 32 - Math.clz32(v);
    this.bits(L, 5);
    if (L > 1) {
      const r = v & ((1 << (L - 1)) - 1);
      if (L - 1 > 16) { this.bits(r & 0xffff, 16); this.bits(r >>> 16, L - 17); } else this.bits(r, L - 1);
    }
  }
  flushBits() {
    if (this.n > 0) { this.room(1); this.b[this.o++] = this.acc & 255; }
    this.acc = 0; this.n = 0;
  }
  copy() { return Buffer.from(this.b.subarray(0, this.o)); }
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
/** zigzag: signed -> unsigned (0, -1, 1, -2, ... -> 0, 1, 2, 3, ...) */
const zz = d => (d >= 0 ? d * 2 : -d * 2 - 1);
/** bits Writer.vbits() spends on v */
const vlen = v => (v > 1 ? 36 - Math.clz32(v) : 5);
/** length of the common suffix of two strings */
function commonSuffix(a, b) {
  let k = 0;
  const n = Math.min(a.length, b.length, 255);
  while (k < n && a.charCodeAt(a.length - 1 - k) === b.charCodeAt(b.length - 1 - k)) k++;
  return k;
}

// quantized position fields of a store record (shared by both layouts)
const qLat = a => clamp(Math.round((a.lat + 90) * 1e5), 0, 18000000);
function qLon(a) { let q = Math.round((a.lon + 180) * 1e5) % 36000000; if (q < 0) q += 36000000; return q; }
const qAlt = a => (a.gnd ? 0 : clamp(Math.round(a.alt || 0) + 2000, 0, 131071));
function qTrk(a) { let q = Math.round((a.trk || 0) * 10) % 3600; if (q < 0) q += 3600; return q || 0; }
const qGs = a => clamp(Math.round(a.gs || 0), 0, 2047) || 0;
const qVs = a => (a.gnd ? 0 : clamp(Math.round(a.vs || 0), -32767, 32767) || 0);
const qAge = (a, now, max) => (Number.isFinite(a.t) ? clamp(Math.round((now - a.t) / 10) + 1000, 0, max) : 1000);
const hasRoll = a => a.roll != null && Number.isFinite(a.roll);
const hasTr = a => a.tr != null && Number.isFinite(a.tr);
const qRoll = a => clamp(Math.round(a.roll * 100), -32767, 32767) + 32768;
const qTr = a => clamp(Math.round(a.tr * 1000), -32767, 32767) + 32768;

// ------------------------------------------------------------------ per-client state
class WireClient {
  constructor(ws, opts) {
    this.ws = ws;
    this.z = !!opts.z; // client can gunzip (DecompressionStream)
    this.ready = false;
    this.len = 0;
    // indexed by the server's aircraft index:
    this.kGen = new Uint32Array(0); // gen of what the client has there (odd = an aircraft)
    this.kPos = new Uint32Array(0); // position seq last sent
    this.kMeta = new Uint32Array(0); // metadata seq last sent
    this.kFixT = new Float64Array(0); // fix time (ms) of the position last sent
    this.dueAt = new Float64Array(0); // cached: a pending update is not due before this (0 = evaluate)
    this.cIdx = new Int32Array(0); // the client's index for it (-1 = none)
    // quantized lat / lon / alt / trk / gs of the position last sent: later positions are deltas from it
    this.bLat = new Int32Array(0); this.bLon = new Int32Array(0); this.bAlt = new Int32Array(0); this.bTrk = new Int32Array(0); this.bGs = new Int32Array(0);
    this.cFree = []; this.cNext = 0; // client indices
    this.dictK = new Uint8Array(1024); // dict entries this client knows
    this.srcK = 0; // source names this client knows (prefix of Wire.srcs)
    this.cam = null; // {sinLat, cosLat, lonR, hKm, cosHor}
    this.keepIds = [];
    this.keep = new Set();
    this.pts = []; // [{sinLat, cosLat, lonR, cosR}]
    this.bg = false;
    this.lastStatus = 0;
    this.statusSig = "";
  }

  grow(n) {
    if (n <= this.len) return;
    const m = Math.max(n, this.len * 2, 1024);
    const g = (A, old) => { const a = new A(m); a.set(old); return a; };
    this.kGen = g(Uint32Array, this.kGen); this.kPos = g(Uint32Array, this.kPos);
    this.kMeta = g(Uint32Array, this.kMeta); this.kFixT = g(Float64Array, this.kFixT); this.dueAt = g(Float64Array, this.dueAt);
    const c = new Int32Array(m).fill(-1); c.set(this.cIdx); this.cIdx = c;
    this.bLat = g(Int32Array, this.bLat); this.bLon = g(Int32Array, this.bLon); this.bAlt = g(Int32Array, this.bAlt);
    this.bTrk = g(Int32Array, this.bTrk); this.bGs = g(Int32Array, this.bGs);
    this.len = m;
  }

  /** view message: {cam:[lat, lon, hKm], keep:[ids], pts:[[lat, lon, rKm]], bg, hid} (all optional) */
  setView(msg) {
    const before = this.viewSig;
    const c = msg.cam;
    if (Array.isArray(c) && c.length >= 3 && c.every(Number.isFinite) && Math.abs(c[0]) <= 90 && c.join() !== this.camSig) {
      this.camSig = c.join();
      const h = clamp(c[2], 0, 1e5);
      // visible ground arc from the camera (+ an aircraft's own horizon), with margin for camera motion
      const arc = 1.3 * (Math.acos(R_KM / (R_KM + h)) + AC_HORIZON) + 300 / R_KM;
      this.cam = { sinLat: Math.sin(c[0] * D2R), cosLat: Math.cos(c[0] * D2R), lonR: c[1] * D2R, hKm: h, cosHor: arc >= Math.PI ? -2 : Math.cos(arc) };
    }
    if (Array.isArray(msg.keep)) this.keepIds = msg.keep.filter(s => typeof s === "string" && s.length <= 24).slice(0, 64);
    if (Array.isArray(msg.pts)) {
      this.pts = msg.pts.filter(p => Array.isArray(p) && p.length >= 3 && p.every(Number.isFinite) && Math.abs(p[0]) <= 90).slice(0, 8)
        .map(([la, lo, r]) => ({ sinLat: Math.sin(la * D2R), cosLat: Math.cos(la * D2R), lonR: lo * D2R, cosR: Math.cos(clamp(r, 1, 1000) / R_KM) }));
    }
    this.bg = !!(msg.bg || msg.hid);
    // anything that changes when updates are due drops the cached due times
    this.viewSig = `${this.camSig}|${this.bg}|${JSON.stringify(msg.pts ?? this.ptsSig ?? null)}`;
    if (Array.isArray(msg.pts)) this.ptsSig = msg.pts;
    if (this.viewSig !== before) this.dueAt.fill(0);
  }
}

// ------------------------------------------------------------------ shared state
export class Wire {
  constructor(store) {
    this.store = store;
    this.clients = new Set();
    this.cap = 0; this.hi = 0;
    this.recs = []; this.freeIdx = []; this.idOf = new Map();
    this.genN = 0; this.metaN = 0; this.syncN = 0;
    this.mv = []; // metadata strings per index (cap * NMF), as of the last sync
    this.dict = new Map(); this.dictList = [""]; // entry 0 unused
    this.srcs = []; this.srcOf = new Map();
    this.snap = null;
    this.w = new Writer(1 << 16);
    this.stats = { frames: 0, bytes: 0, snaps: 0, snapBytes: 0 };
    this.grow(16384);
  }

  grow(n) {
    const m = Math.max(n, this.cap * 2);
    const g = (A, old, len = m) => { const a = new A(len); if (old) a.set(old); return a; };
    this.gen = g(Uint32Array, this.gen); this.posSeq = g(Uint32Array, this.posSeq); this.metaSeq = g(Uint32Array, this.metaSeq);
    this.fseq = g(Uint32Array, this.fseq, m * NMF); // per index and metadata field: seq of its last change
    this.lastPosV = g(Float64Array, this.lastPosV); this.lastMetaV = g(Float64Array, this.lastMetaV);
    this.fixT = g(Float64Array, this.fixT); this.sinLat = g(Float64Array, this.sinLat); this.cosLat = g(Float64Array, this.cosLat);
    this.lonR = g(Float64Array, this.lonR); this.altKm = g(Float32Array, this.altKm); this.srcI = g(Uint8Array, this.srcI);
    this.cap = m;
  }

  // -------------------------------------------------------------- store -> index arrays
  alloc(a) {
    const i = this.freeIdx.length ? this.freeIdx.pop() : this.hi++;
    if (i >= this.cap) this.grow(i + 1);
    this.recs[i] = a; a._wi = i;
    this.idOf.set(a.id, i);
    this.gen[i] = (++this.genN * 2 + 1) >>> 0; // odd: allocated
    this.lastPosV[i] = -1; this.lastMetaV[i] = -1;
    for (let k = 0; k < NMF; k++) this.mv[i * NMF + k] = null;
    return i;
  }

  release(i) {
    const a = this.recs[i];
    this.recs[i] = null;
    if (this.idOf.get(a.id) === i) this.idOf.delete(a.id);
    if (a._wi === i) a._wi = undefined;
    this.gen[i] = (++this.genN * 2) >>> 0; // even: free
    this.freeIdx.push(i);
  }

  srcIndex(s) {
    let j = this.srcOf.get(s);
    if (j === undefined) {
      if (this.srcs.length >= MAX_SRC) return MAX_SRC - 1;
      j = this.srcs.length; this.srcs.push(s); this.srcOf.set(s, j);
    }
    return j;
  }

  dictId(s) {
    let j = this.dict.get(s);
    if (j === undefined) {
      if (this.dictList.length >= 65535 || s.length > 64) return 0;
      j = this.dictList.length; this.dictList.push(s); this.dict.set(s, j);
    }
    return j;
  }

  /** bring the index arrays up to date with the store (once per tick, shared by all clients) */
  sync() {
    const tick = ++this.syncN, mv = this.mv;
    for (const a of this.store.map.values()) {
      if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
      let i = a._wi;
      if (i === undefined || this.recs[i] !== a) i = this.alloc(a);
      a._wt = tick;
      if (a.posV !== this.lastPosV[i]) {
        this.lastPosV[i] = a.posV;
        this.posSeq[i] = (this.posSeq[i] + 1) >>> 0;
        const la = a.lat * D2R;
        this.sinLat[i] = Math.sin(la); this.cosLat[i] = Math.cos(la); this.lonR[i] = a.lon * D2R;
        this.altKm[i] = (a.alt || 0) * 0.0003048;
        this.fixT[i] = a.t;
        this.srcI[i] = this.srcIndex(a.src || "");
      }
      if (a.metaV !== this.lastMetaV[i]) {
        this.lastMetaV[i] = a.metaV;
        const b = i * NMF;
        let s = 0;
        for (let k = 0; k < NMF; k++) {
          const v = a[MF[k]] == null ? "" : String(a[MF[k]]);
          if (mv[b + k] !== v) { mv[b + k] = v; if (!s) s = ++this.metaN; this.fseq[b + k] = s; }
        }
        if (s) this.metaSeq[i] = s;
      }
    }
    for (let i = 0; i < this.hi; i++) { const a = this.recs[i]; if (a && a._wt !== tick) this.release(i); }
  }

  // -------------------------------------------------------------- update frames
  dictStr(w, s, cl) {
    const j = this.dictId(s);
    if (!j) { w.vu(0); w.str(s); return; }
    let known = cl.dictK;
    if (j >= known.length) { known = new Uint8Array(Math.max(j + 1, known.length * 2)); known.set(cl.dictK); cl.dictK = known; }
    if (known[j]) w.vu(j * 2);
    else { known[j] = 1; w.vu(j * 2 + 1); w.str(s); }
  }

  /** metadata of server index i: everything (since < 0) or the fields changed after metadata seq `since` */
  writeDef(w, cl, i, ci, prev, since) {
    const mv = this.mv, b = i * NMF, fs = this.fseq, full = since < 0;
    const want = k => (full ? mv[b + k] !== "" : fs[b + k] > since);
    const cs = mv[b + MF_CS], fl = mv[b + MF_FL], al = mv[b + MF_AL], sq = mv[b + MF_SQ];
    const id = this.recs[i].id;
    let mask = 0, flSuf = 0;
    if (full) mask |= F_FULL | (HEX6.test(id) ? F_IDHEX : F_ID);
    if (want(MF_CS)) mask |= F_CS;
    if (want(MF_FL)) { flSuf = commonSuffix(fl, cs); mask |= flSuf >= 2 ? F_FLDER : F_FL; }
    if (want(MF_TYPE)) mask |= F_TYPE;
    if (want(MF_REG)) mask |= F_REG;
    if (want(MF_FROM)) mask |= F_FROM;
    if (want(MF_TO)) mask |= F_TO;
    if (want(MF_AL)) mask |= al.length === 3 && cs.startsWith(al) ? F_ALDER : F_AL;
    if (want(MF_SQ)) mask |= OCT4.test(sq) ? F_SQOCT : F_SQ;
    if (want(MF_CAT)) mask |= F_CAT;
    w.vu(ci - prev - 1);
    w.vu(mask);
    if (mask & F_IDHEX) w.u24(parseInt(id, 16));
    if (mask & F_ID) w.str(id);
    if (mask & F_CS) w.str(cs);
    if (mask & F_FL) w.str(fl);
    if (mask & F_FLDER) { w.vu(flSuf); this.dictStr(w, fl.slice(0, fl.length - flSuf), cl); }
    if (mask & F_TYPE) this.dictStr(w, mv[b + MF_TYPE], cl);
    if (mask & F_REG) w.str(mv[b + MF_REG]);
    if (mask & F_FROM) this.dictStr(w, mv[b + MF_FROM], cl);
    if (mask & F_TO) this.dictStr(w, mv[b + MF_TO], cl);
    if (mask & F_AL) this.dictStr(w, al, cl);
    if (mask & F_SQOCT) w.u16(parseInt(sq, 8));
    if (mask & F_SQ) w.str(sq);
    if (mask & F_CAT) this.dictStr(w, mv[b + MF_CAT], cl);
  }

  /** position of server index i as client index ci; isNew: the client has no earlier position to delta from */
  writePos(w, cl, i, ci, prev, prevSrc, now, isNew) {
    const a = this.recs[i];
    w.vbits(ci - prev - 1);
    const lat = qLat(a), lon = qLon(a), alt = qAlt(a), trk = qTrk(a), gs = qGs(a);
    const gnd = a.gnd ? 1 : 0;
    let delta = false, dLat = 0, dLon = 0, dAlt = 0, dTrk = 0, dGs = 0;
    if (!isNew) {
      dLat = lat - cl.bLat[i];
      dLon = lon - cl.bLon[i];
      if (dLon > 18000000) dLon -= 36000000; else if (dLon < -18000000) dLon += 36000000;
      dAlt = alt - cl.bAlt[i];
      dTrk = trk - cl.bTrk[i];
      if (dTrk >= 1800) dTrk -= 3600; else if (dTrk < -1800) dTrk += 3600;
      dGs = gs - cl.bGs[i];
      const cost = vlen(zz(dLat)) + vlen(zz(dLon)) + (gnd ? 0 : dAlt ? 1 + vlen(zz(dAlt)) : 1) + (dTrk ? 1 + vlen(zz(dTrk)) : 1) + (dGs ? 1 + vlen(zz(dGs)) : 1);
      delta = cost < (gnd ? 74 : 91);
    }
    w.bits(delta ? 1 : 0, 1);
    w.bits(gnd, 1);
    if (delta) {
      w.vbits(zz(dLat)); w.vbits(zz(dLon));
      if (!gnd) { if (dAlt) { w.bits(1, 1); w.vbits(zz(dAlt)); } else w.bits(0, 1); }
      if (dTrk) { w.bits(1, 1); w.vbits(zz(dTrk)); } else w.bits(0, 1);
      if (dGs) { w.bits(1, 1); w.vbits(zz(dGs)); } else w.bits(0, 1);
    } else {
      w.bits(lat & 0xffff, 16); w.bits(lat >>> 16, 9);
      w.bits(lon & 0xffff, 16); w.bits(lon >>> 16, 10);
      if (!gnd) { w.bits(alt & 0xffff, 16); w.bits(alt >>> 16, 1); }
      w.bits(trk, 12);
      w.bits(gs, 11);
    }
    cl.bLat[i] = lat; cl.bLon[i] = lon; cl.bAlt[i] = alt; cl.bTrk[i] = trk; cl.bGs[i] = gs;
    if (!gnd) { const vs = qVs(a); if (vs === 0) w.bits(0, 1); else { w.bits(1, 1); w.bits(vs + 32768, 16); } }
    // fix age in 10 ms units, +1000 so timestamps up to 10 s ahead of the server clock survive
    w.vbits(qAge(a, now, 0x3fffffff));
    const s = this.srcI[i];
    if (s === prevSrc) w.bits(0, 1); else { w.bits(1, 1); w.bits(s, 4); }
    const hr = hasRoll(a), ht = hasTr(a);
    if (hr || ht) {
      w.bits(1, 1); w.bits(hr ? 1 : 0, 1); w.bits(ht ? 1 : 0, 1);
      if (hr) w.bits(qRoll(a), 16);
      if (ht) w.bits(qTr(a), 16);
    } else w.bits(0, 1);
    return s;
  }

  /** header + source-table additions */
  begin(kind, now, srcFrom) {
    const w = this.w.reset();
    w.u8(MAGIC); w.u8(VERSION); w.u8(kind); w.f64(now);
    w.vu(this.srcs.length - srcFrom);
    for (let j = srcFrom; j < this.srcs.length; j++) w.str(this.srcs[j]);
    return w;
  }

  /** the update frame client `cl` is due (null if nothing) */
  frame(cl, now) {
    const hi = this.hi;
    cl.grow(hi);
    const rem = [], def = [], pos = [];
    if (!this.sinceTmp || this.sinceTmp.length < this.cap) this.sinceTmp = new Float64Array(this.cap);
    const sinceA = this.sinceTmp; // per server index: metadata seq the client has (-1 = full def)
    if (!this.newTmp || this.newTmp.length < this.cap) this.newTmp = new Uint8Array(this.cap);
    const isNew = this.newTmp; // per server index: position goes out absolute (no base on the client)
    const gen = this.gen, posSeq = this.posSeq, metaSeq = this.metaSeq, fixT = this.fixT;
    const kGen = cl.kGen, kPos = cl.kPos, kMeta = cl.kMeta, kFixT = cl.kFixT, cIdx = cl.cIdx, dueAt = cl.dueAt;
    cl.keep.clear();
    for (const id of cl.keepIds) { const i = this.idOf.get(id); if (i !== undefined) cl.keep.add(i); }
    const cam = cl.cam, bg = cl.bg, pts = cl.pts, keep = cl.keep;
    const sinL = this.sinLat, cosL = this.cosLat, lonR = this.lonR, altKm = this.altKm;
    for (let i = 0; i < hi; i++) {
      const g = gen[i], k = kGen[i];
      if (g !== k) {
        kGen[i] = g;
        if (g & 1) {
          // new to this client (or its index was reused: a full def replaces what the client had there)
          let ci = cIdx[i];
          if (ci < 0) { ci = cl.cFree.length ? cl.cFree.pop() : cl.cNext++; cIdx[i] = ci; }
          sinceA[i] = -1; isNew[i] = 1; def.push(ci * PACK + i); pos.push(ci * PACK + i);
          kMeta[i] = metaSeq[i]; kPos[i] = posSeq[i]; kFixT[i] = fixT[i]; dueAt[i] = 0;
        } else if (k & 1) { const ci = cIdx[i]; rem.push(ci); cl.cFree.push(ci); cIdx[i] = -1; }
        continue;
      }
      if (!(g & 1)) continue;
      if (metaSeq[i] !== kMeta[i]) { sinceA[i] = kMeta[i]; def.push(cIdx[i] * PACK + i); kMeta[i] = metaSeq[i]; }
      if (posSeq[i] === kPos[i]) continue;
      // due? (the client extrapolates; it only needs a correction before its copy gets too old)
      if (now < dueAt[i] && !keep.has(i)) continue; // known not to be due yet
      const age = now - kFixT[i];
      let due = age >= FAR_MS || (!cam && !bg) || keep.has(i), wait = FAR_MS;
      if (!due && pts.length) {
        for (const p of pts) {
          if (p.sinLat * sinL[i] + p.cosLat * cosL[i] * Math.cos(lonR[i] - p.lonR) >= p.cosR) { due = true; break; }
        }
      }
      if (!due && !bg) {
        const cosC = cam.sinLat * sinL[i] + cam.cosLat * cosL[i] * Math.cos(lonR[i] - cam.lonR);
        if (cosC >= cam.cosHor) {
          if (age >= MID_MS) due = true;
          else {
            const dg = R_KM * Math.acos(cosC > 1 ? 1 : cosC), dh = cam.hKm - altKm[i];
            wait = Math.min(MID_MS, (Math.sqrt(dg * dg + dh * dh) - CAM_SLACK_KM) * MS_PER_KM);
            due = age >= wait;
          }
        }
      }
      if (due) { isNew[i] = 0; pos.push(cIdx[i] * PACK + i); kPos[i] = posSeq[i]; kFixT[i] = fixT[i]; dueAt[i] = 0; }
      else dueAt[i] = kFixT[i] + wait;
    }
    if (!rem.length && !def.length && !pos.length && cl.srcK === this.srcs.length) return null;
    const asc = (x, y) => x - y;
    rem.sort(asc); def.sort(asc); pos.sort(asc);
    const w = this.begin(KIND_UPD, now, cl.srcK);
    cl.srcK = this.srcs.length;
    w.vu(rem.length);
    let prev = -1;
    for (const ci of rem) { w.vu(ci - prev - 1); prev = ci; }
    w.vu(def.length);
    prev = -1;
    for (const x of def) { const ci = Math.floor(x / PACK), i = x - ci * PACK; this.writeDef(w, cl, i, ci, prev, sinceA[i]); prev = ci; }
    w.vu(pos.length);
    prev = -1;
    let src = -1;
    for (const x of pos) { const ci = Math.floor(x / PACK), i = x - ci * PACK; src = this.writePos(w, cl, i, ci, prev, src, now, isNew[i] === 1); prev = ci; }
    w.flushBits();
    return w.copy();
  }

  // -------------------------------------------------------------- snapshot (shared, columnar)
  /** full state, cached for >= 1 s (and while the store is unchanged, up to 30 s) */
  snapshot(now = Date.now()) {
    const c = this.snap;
    if (c && (now - c.t < 1000 || (c.ver === this.store.version && now - c.t < 30000))) return c;
    this.sync();
    const hi = this.hi, mv = this.mv;
    // rows sorted by ICAO hex (registration prefixes and the ids themselves compress far better)
    const rows = [], key = new Float64Array(hi);
    for (let i = 0; i < hi; i++) {
      if (!(this.gen[i] & 1)) continue;
      const id = this.recs[i].id;
      key[i] = HEX6.test(id) ? parseInt(id, 16) : 0x1000000;
      rows.push(i);
    }
    rows.sort((x, y) => key[x] - key[y] || (this.recs[x].id < this.recs[y].id ? -1 : 1));
    const n = rows.length;
    const w = this.begin(KIND_SNAP, now, 0);
    w.vu(n);
    let nHex = 0;
    while (nHex < n && key[rows[nHex]] < 0x1000000) nHex++;
    w.vu(nHex);
    let prev = 0;
    for (let r = 0; r < nHex; r++) { const v = key[rows[r]]; w.vu(v - prev); prev = v; }
    for (let r = nHex; r < n; r++) w.str(this.recs[rows[r]].id);
    const col = k => { for (const i of rows) w.cstr(mv[i * NMF + k]); };
    col(MF_CS);
    const suf = new Uint8Array(n);
    rows.forEach((i, r) => {
      const fl = mv[i * NMF + MF_FL], s = commonSuffix(fl, mv[i * NMF + MF_CS]);
      suf[r] = s >= 2 ? s : 0;
      w.cstr(suf[r] ? fl.slice(0, fl.length - s) : fl);
    });
    w.room(n); w.b.set(suf, w.o); w.o += n;
    col(MF_TYPE); col(MF_REG); col(MF_FROM); col(MF_TO);
    for (const i of rows) { const al = mv[i * NMF + MF_AL]; w.cstr(al.length === 3 && mv[i * NMF + MF_CS].startsWith(al) ? "\x01" : al); }
    col(MF_SQ); col(MF_CAT);
    const R = rows.map(i => this.recs[i]);
    const B = { lat: new Int32Array(hi), lon: new Int32Array(hi), alt: new Int32Array(hi), trk: new Int32Array(hi), gs: new Int32Array(hi) };
    rows.forEach((i, r) => { const a = R[r]; B.lat[i] = qLat(a); B.lon[i] = qLon(a); B.alt[i] = qAlt(a); B.trk[i] = qTrk(a); B.gs[i] = qGs(a); });
    for (const i of rows) w.u32(B.lat[i]);
    for (const i of rows) w.u32(B.lon[i]);
    for (const i of rows) w.u24(B.alt[i]);
    for (const i of rows) w.u16(B.trk[i]);
    for (const i of rows) w.u16(B.gs[i]);
    for (const a of R) w.u16(qVs(a) + 32768);
    for (const a of R) w.u24(qAge(a, now, 0xffffff));
    rows.forEach((i, r) => { const a = R[r]; w.u8((a.gnd ? 1 : 0) | (hasRoll(a) ? 2 : 0) | (hasTr(a) ? 4 : 0) | (this.srcI[i] << 3)); });
    for (const a of R) if (hasRoll(a)) w.u16(qRoll(a));
    for (const a of R) if (hasTr(a)) w.u16(qTr(a));
    const raw = w.copy();
    const g2c = new Int32Array(hi).fill(-1);
    rows.forEach((i, r) => { g2c[i] = r; });
    const snap = {
      t: now, ver: this.store.version, raw, n, srcN: this.srcs.length, g2c, B,
      gen: this.gen.slice(0, hi), posSeq: this.posSeq.slice(0, hi), metaSeq: this.metaSeq.slice(0, hi), fixT: this.fixT.slice(0, hi),
      _gz: null,
      gz() {
        if (!this._gz) {
          this._gz = new Promise((ok, fail) => zlib.gzip(raw, { level: 9 }, (e, b) => (e ? fail(e) : ok(b))));
          this._gz.catch(() => { this._gz = null; });
        }
        return this._gz;
      },
    };
    this.snap = snap;
    this.stats.snaps++;
    return snap;
  }

  // -------------------------------------------------------------- clients
  /** a v2 client connected: send it the (shared) snapshot, then it joins the per-tick updates */
  async add(ws, opts = {}, onReady) {
    const cl = new WireClient(ws, opts);
    ws.wire = cl;
    this.clients.add(cl);
    try {
      const snap = this.snapshot(opts.now ?? Date.now());
      const body = cl.z ? await snap.gz() : snap.raw;
      if (ws.readyState !== 1 || !this.clients.has(cl)) return;
      ws.send(body, { compress: !cl.z }); // already gzipped: no second deflate where permessage-deflate is on
      this.stats.snapBytes += body.length;
      cl.grow(Math.max(snap.gen.length, this.hi));
      cl.kGen.set(snap.gen); cl.kPos.set(snap.posSeq); cl.kMeta.set(snap.metaSeq); cl.kFixT.set(snap.fixT);
      cl.cIdx.set(snap.g2c);
      cl.bLat.set(snap.B.lat); cl.bLon.set(snap.B.lon); cl.bAlt.set(snap.B.alt); cl.bTrk.set(snap.B.trk); cl.bGs.set(snap.B.gs);
      cl.cNext = snap.n;
      cl.srcK = snap.srcN;
      cl.ready = true;
      onReady?.(cl);
    } catch (e) {
      console.warn("[wire] snapshot failed:", e.message);
      try { ws.close(1011, "snapshot failed"); } catch { /* ignore */ }
    }
  }

  remove(ws) { if (ws.wire) this.clients.delete(ws.wire); }

  /** one tick: sync once, then a frame per client with what it is due */
  tick(now = Date.now()) {
    if (this.snap && now - this.snap.t > 60000) this.snap = null; // let an old snapshot's buffers go
    if (!this.clients.size) return;
    this.sync();
    for (const cl of this.clients) {
      if (!cl.ready || cl.ws.readyState !== 1) continue;
      // a slow connection: skip this tick (its state is not advanced, the next frame catches up)
      if (cl.ws.bufferedAmount > 2e6) continue;
      const buf = this.frame(cl, now);
      if (buf) { cl.ws.send(buf); this.stats.frames++; this.stats.bytes += buf.length; }
    }
  }

  // -------------------------------------------------------------- status
  /**
   * Status for v2 clients: the browser only keeps status.sources (per-source health), so counts /
   * store stats / quota internals are left out and the message is only re-sent when something a
   * user could see changed (or every 60 s, so lastOk stays roughly current).
   */
  sendStatus(payload, now = Date.now(), only = null) {
    if (!this.clients.size) return;
    const KEEP = ["name", "ok", "health", "state", "mode", "lastErr", "enabled", "degraded", "alias", "kind", "id"];
    const sources = {}, lastOk = {};
    for (const [k, s] of Object.entries(payload.sources || {})) {
      if (!s || typeof s !== "object") continue;
      const o = {};
      for (const f of KEEP) if (s[f] !== undefined && s[f] !== "") o[f] = s[f];
      sources[k] = o;
      if (s.lastOk) lastOk[k] = s.lastOk;
    }
    // re-send on a change of state (not of the mode / error text, whose counters change constantly)
    const sig = JSON.stringify(Object.entries(sources).map(([k, o]) => [k, o.ok, o.health, o.state, o.enabled, o.degraded]));
    let json = null;
    for (const cl of only ? [only] : this.clients) {
      if (!cl.ready || cl.ws.readyState !== 1) continue;
      if (!only && cl.statusSig === sig && now - cl.lastStatus < 60000) continue;
      if (!json) {
        for (const k in lastOk) sources[k].lastOk = lastOk[k];
        json = JSON.stringify({ type: "status", now, sources });
      }
      cl.statusSig = sig; cl.lastStatus = now;
      cl.ws.send(json);
    }
  }
}
