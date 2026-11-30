// Decoder for the compact binary live feed ("wire v2"; server/wire.js has the encoder and the
// format description - keep both in sync). One WireDecoder per WebSocket connection: it holds the
// connection's string dictionary, source table and the current callsign per aircraft index (flight
// number / airline are sent as "derived from the callsign" when they share it).
//
// decode() calls into a sink:
//   begin(kind, now)                 kind 1 = snapshot (full state, reset), 2 = update; now = server ms
//   remove(idx)
//   def(idx, full, id, vals, has)    vals = [cs, fl, type, reg, from, to, al, sq, cat] (scratch array);
//                                    full: id set, absent fields are ""; partial: bit k of `has` = vals[k] changed
//   pos(idx, p, src)                 p = [, lat, lon, altFt, trk, gsKt, vsFpm, gnd, tMs, roll, trackRate]
//                                    (scratch array, the layout of the JSON protocol's positions; p[0] is left to the sink)
//   end(kind)
// Indices are per connection (a snapshot numbers its rows 0..n-1; later aircraft get free ones).

export const WIRE_VERSION = 2;
export const KIND_SNAP = 1, KIND_UPD = 2;
const MAGIC = 0x52;
const F_FULL = 1, F_ID = 2, F_IDHEX = 4, F_CS = 8, F_FL = 16, F_FLDER = 32, F_TYPE = 64, F_REG = 128,
  F_FROM = 256, F_TO = 512, F_AL = 1024, F_ALDER = 2048, F_SQOCT = 4096, F_SQ = 8192, F_CAT = 16384;
const CS = 0, FL = 1, TYPE = 2, REG = 3, FROM = 4, TO = 5, AL = 6, SQ = 7, CAT = 8;
const ALL = 511;
const unzz = v => (v % 2 ? -(v + 1) / 2 : v / 2);

const utf8 = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

/** true for a gzip member (the snapshot frame is gzipped when the client asked for it) */
export const isGzip = u => u.length > 2 && u[0] === 0x1f && u[1] === 0x8b;

/** the browser can gunzip (DecompressionStream) */
export const canGunzip = () => typeof DecompressionStream === "function" && typeof Blob === "function" && typeof Response === "function";
export function gunzip(u) {
  return new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer().then(b => new Uint8Array(b));
}

export class WireDecoder {
  constructor() {
    this.reset();
    this.vals = ["", "", "", "", "", "", "", "", ""];
    this.p = [null, 0, 0, 0, 0, 0, 0, 0, 0, null, null];
  }

  reset() {
    this.dict = [""]; this.srcs = []; this.cs = [];
    // quantized position last received per index: update records may be deltas from it
    this.bLat = []; this.bLon = []; this.bAlt = []; this.bTrk = []; this.bGs = [];
  }

  // ---- byte reader
  vu() {
    const u = this.u;
    let v = 0, m = 1, b;
    do { b = u[this.o++]; v += (b & 127) * m; m *= 128; } while (b & 128);
    return v;
  }
  str() {
    const n = this.vu(), u = this.u, o = this.o;
    this.o += n;
    let s = "";
    for (let i = 0; i < n; i++) {
      const c = u[o + i];
      if (c > 127) return utf8 ? utf8.decode(u.subarray(o, o + n)) : s;
      s += String.fromCharCode(c);
    }
    return s;
  }
  /** n NUL-terminated strings (snapshot columns) */
  cstrs(n) {
    const u = this.u, len = u.length, out = new Array(n);
    let o = this.o;
    for (let r = 0; r < n; r++) {
      let e = o, ascii = true;
      while (e < len && u[e] !== 0) { if (u[e] > 127) ascii = false; e++; }
      if (e === o) out[r] = "";
      else if (ascii) out[r] = e - o === 1 ? String.fromCharCode(u[o]) : String.fromCharCode.apply(null, u.subarray(o, e));
      else out[r] = utf8 ? utf8.decode(u.subarray(o, e)) : "";
      o = e + 1;
    }
    this.o = o;
    return out;
  }
  dictStr() {
    const x = this.vu();
    if (x === 0) return this.str();
    const j = Math.floor(x / 2);
    if (x & 1) { const s = this.str(); this.dict[j] = s; return s; }
    return this.dict[j] ?? "";
  }

  // ---- bit reader (LSB first, k <= 16)
  bits(k) {
    while (this.n < k) { this.acc = (this.acc | (this.u[this.o++] << this.n)) >>> 0; this.n += 8; }
    const v = this.acc & ((1 << k) - 1);
    this.acc >>>= k;
    this.n -= k;
    return v;
  }
  vbits() {
    const L = this.bits(5);
    if (L <= 1) return L;
    const k = L - 1;
    const r = k > 16 ? this.bits(16) + this.bits(k - 16) * 65536 : this.bits(k);
    return 2 ** k + r;
  }

  /** decode one frame (Uint8Array) into `sink`; returns the frame kind */
  decode(u, sink) {
    if (u[0] !== MAGIC || u[1] !== WIRE_VERSION) throw new Error(`wire: unknown frame ${u[0]}/${u[1]}`);
    const kind = u[2];
    if (kind !== KIND_SNAP && kind !== KIND_UPD) throw new Error(`wire: unknown frame kind ${kind}`);
    const now = new DataView(u.buffer, u.byteOffset + 3, 8).getFloat64(0, true);
    this.u = u; this.o = 11; this.acc = 0; this.n = 0;
    if (kind === KIND_SNAP) this.reset();
    sink.begin(kind, now);
    for (let n = this.vu(); n > 0; n--) this.srcs.push(this.str());
    if (kind === KIND_SNAP) this.snapshot(sink, now);
    else this.update(sink, now);
    this.u = null;
    sink.end(kind);
    return kind;
  }

  update(sink, now) {
    const u = this.u;
    let prev = -1;
    for (let n = this.vu(); n > 0; n--) {
      const idx = prev + 1 + this.vu();
      prev = idx;
      this.cs[idx] = undefined;
      sink.remove(idx);
    }
    prev = -1;
    const vals = this.vals;
    for (let n = this.vu(); n > 0; n--) {
      const idx = prev + 1 + this.vu();
      prev = idx;
      const mask = this.vu();
      const full = (mask & F_FULL) !== 0;
      let id = null;
      if (mask & F_IDHEX) { id = (u[this.o] | (u[this.o + 1] << 8) | (u[this.o + 2] << 16)).toString(16).padStart(6, "0"); this.o += 3; }
      if (mask & F_ID) id = this.str();
      let has = full ? ALL : 0;
      if (full) for (let k = 0; k < 9; k++) vals[k] = "";
      let cs = full ? "" : (this.cs[idx] ?? "");
      if (mask & F_CS) { cs = this.str(); vals[CS] = cs; has |= 1 << CS; }
      if (mask & F_FL) { vals[FL] = this.str(); has |= 1 << FL; }
      if (mask & F_FLDER) { const suf = this.vu(); vals[FL] = this.dictStr() + (suf ? cs.slice(Math.max(0, cs.length - suf)) : ""); has |= 1 << FL; }
      if (mask & F_TYPE) { vals[TYPE] = this.dictStr(); has |= 1 << TYPE; }
      if (mask & F_REG) { vals[REG] = this.str(); has |= 1 << REG; }
      if (mask & F_FROM) { vals[FROM] = this.dictStr(); has |= 1 << FROM; }
      if (mask & F_TO) { vals[TO] = this.dictStr(); has |= 1 << TO; }
      if (mask & F_AL) { vals[AL] = this.dictStr(); has |= 1 << AL; }
      if (mask & F_ALDER) { vals[AL] = cs.slice(0, 3); has |= 1 << AL; }
      if (mask & F_SQOCT) { vals[SQ] = (u[this.o] | (u[this.o + 1] << 8)).toString(8).padStart(4, "0"); this.o += 2; has |= 1 << SQ; }
      if (mask & F_SQ) { vals[SQ] = this.str(); has |= 1 << SQ; }
      if (mask & F_CAT) { vals[CAT] = this.dictStr(); has |= 1 << CAT; }
      this.cs[idx] = cs;
      sink.def(idx, full, id, vals, has);
    }
    const nPos = this.vu();
    prev = -1;
    let src = "";
    const p = this.p;
    for (let n = nPos; n > 0; n--) {
      const idx = prev + 1 + this.vbits();
      prev = idx;
      const delta = this.bits(1), gnd = this.bits(1);
      let lat, lon, alt, trk, gs;
      if (delta) {
        lat = this.bLat[idx] + unzz(this.vbits());
        lon = this.bLon[idx] + unzz(this.vbits());
        if (lon < 0) lon += 36000000; else if (lon >= 36000000) lon -= 36000000;
        alt = gnd ? 0 : this.bits(1) ? this.bAlt[idx] + unzz(this.vbits()) : this.bAlt[idx];
        trk = this.bits(1) ? (this.bTrk[idx] + unzz(this.vbits()) + 3600) % 3600 : this.bTrk[idx];
        gs = this.bits(1) ? this.bGs[idx] + unzz(this.vbits()) : this.bGs[idx];
      } else {
        lat = this.bits(16) + this.bits(9) * 65536;
        lon = this.bits(16) + this.bits(10) * 65536;
        alt = gnd ? 0 : this.bits(16) + this.bits(1) * 65536;
        trk = this.bits(12);
        gs = this.bits(11);
      }
      this.bLat[idx] = lat; this.bLon[idx] = lon; this.bAlt[idx] = alt; this.bTrk[idx] = trk; this.bGs[idx] = gs;
      p[1] = lat / 1e5 - 90;
      p[2] = lon / 1e5 - 180;
      p[7] = gnd;
      p[3] = gnd ? 0 : alt - 2000;
      p[4] = trk / 10;
      p[5] = gs;
      p[6] = gnd ? 0 : this.bits(1) ? this.bits(16) - 32768 : 0;
      p[8] = now - (this.vbits() - 1000) * 10;
      if (this.bits(1)) src = this.srcs[this.bits(4)] ?? "";
      if (this.bits(1)) {
        const hr = this.bits(1), ht = this.bits(1);
        p[9] = hr ? (this.bits(16) - 32768) / 100 : null;
        p[10] = ht ? (this.bits(16) - 32768) / 1000 : null;
      } else { p[9] = null; p[10] = null; }
      sink.pos(idx, p, src);
    }
  }

  snapshot(sink, now) {
    const u = this.u;
    const n = this.vu(), nHex = this.vu();
    const ids = new Array(n);
    let v = 0;
    for (let r = 0; r < nHex; r++) { v += this.vu(); ids[r] = v.toString(16).padStart(6, "0"); }
    for (let r = nHex; r < n; r++) ids[r] = this.str();
    const cs = this.cstrs(n), flp = this.cstrs(n);
    const suf = this.o; this.o += n;
    const type = this.cstrs(n), reg = this.cstrs(n), from = this.cstrs(n), to = this.cstrs(n), al = this.cstrs(n), sq = this.cstrs(n), cat = this.cstrs(n);
    const o = this.o;
    const LAT = o, LON = o + 4 * n, ALT = o + 8 * n, TRK = o + 11 * n, GS = o + 13 * n, VS = o + 15 * n, AGE = o + 17 * n, FLG = o + 20 * n;
    let x = o + 21 * n; // roll / tr values of the rows that have them, in row order
    let roll = x;
    for (let r = 0; r < n; r++) if (u[FLG + r] & 2) x += 2;
    let tr = x;
    const u16 = k => u[k] | (u[k + 1] << 8), u24 = k => u[k] | (u[k + 1] << 8) | (u[k + 2] << 16);
    const u32 = k => u24(k) + u[k + 3] * 16777216;
    const vals = this.vals, p = this.p;
    for (let r = 0; r < n; r++) {
      const c = cs[r], s = u[suf + r], a = al[r];
      vals[CS] = c;
      vals[FL] = s ? flp[r] + c.slice(Math.max(0, c.length - s)) : flp[r];
      vals[TYPE] = type[r]; vals[REG] = reg[r]; vals[FROM] = from[r]; vals[TO] = to[r];
      vals[AL] = a === "\x01" ? c.slice(0, 3) : a;
      vals[SQ] = sq[r]; vals[CAT] = cat[r];
      this.cs[r] = c;
      sink.def(r, true, ids[r], vals, ALL);
      const f = u[FLG + r];
      const lat = u32(LAT + 4 * r), lon = u32(LON + 4 * r), alt = u24(ALT + 3 * r), trk = u16(TRK + 2 * r), gs = u16(GS + 2 * r);
      this.bLat[r] = lat; this.bLon[r] = lon; this.bAlt[r] = alt; this.bTrk[r] = trk; this.bGs[r] = gs;
      p[1] = lat / 1e5 - 90;
      p[2] = lon / 1e5 - 180;
      p[7] = f & 1;
      p[3] = f & 1 ? 0 : alt - 2000;
      p[4] = trk / 10;
      p[5] = gs;
      p[6] = u16(VS + 2 * r) - 32768;
      p[8] = now - (u24(AGE + 3 * r) - 1000) * 10;
      if (f & 2) { p[9] = (u16(roll) - 32768) / 100; roll += 2; } else p[9] = null;
      if (f & 4) { p[10] = (u16(tr) - 32768) / 1000; tr += 2; } else p[10] = null;
      sink.pos(r, p, this.srcs[f >> 3] ?? "");
    }
  }
}
