// Minimal Mapbox Vector Tile (protobuf) decoder: only what the night-lights painter needs (layer
// name/extent, feature type, a few string/number properties and the command-encoded geometry).
// Runs in the worker; no dependencies. Spec: https://github.com/mapbox/vector-tile-spec (v2).
//
// decodeTile(arrayBuffer, wanted) -> { [layerName]: { extent, features: [{ type, props, geom }] } }
//   type: 1 point, 2 line, 3 polygon; geom: array of rings, each a flat Int32Array [x0,y0,x1,y1..]
//   wanted: optional { layerName: [propKey, ...] } — other layers are skipped without decoding.

function Reader(buf) {
  this.b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  this.p = 0;
}
Reader.prototype.varint = function () {
  const b = this.b;
  let c = b[this.p++], v = c & 0x7f;
  if (c < 0x80) return v;
  c = b[this.p++]; v |= (c & 0x7f) << 7; if (c < 0x80) return v;
  c = b[this.p++]; v |= (c & 0x7f) << 14; if (c < 0x80) return v;
  c = b[this.p++]; v |= (c & 0x7f) << 21; if (c < 0x80) return v;
  let m = 268435456; // 2^28: continue in float maths (lengths / ids never get here in practice)
  do { c = b[this.p++]; v += (c & 0x7f) * m; m *= 128; } while (c & 0x80);
  return v;
};
Reader.prototype.skip = function (wt) {
  if (wt === 0) { while (this.b[this.p++] & 0x80); }
  else if (wt === 2) { const n = this.varint(); this.p += n; }
  else if (wt === 5) this.p += 4;
  else if (wt === 1) this.p += 8;
  else throw new Error("mvt: bad wire type " + wt);
};
const td = new TextDecoder();
Reader.prototype.string = function () { const n = this.varint(); const s = td.decode(this.b.subarray(this.p, this.p + n)); this.p += n; return s; };

function readValue(r, end) {
  let v = null;
  while (r.p < end) {
    const k = r.varint(), f = k >> 3, wt = k & 7;
    if (f === 1) v = r.string();
    else if (f === 2) { const dv = new DataView(r.b.buffer, r.b.byteOffset + r.p, 4); v = dv.getFloat32(0, true); r.p += 4; }
    else if (f === 3) { const dv = new DataView(r.b.buffer, r.b.byteOffset + r.p, 8); v = dv.getFloat64(0, true); r.p += 8; }
    else if (f === 4 || f === 5) v = r.varint();
    else if (f === 6) { const u = r.varint(); v = (u >>> 1) ^ -(u & 1); }
    else if (f === 7) v = !!r.varint();
    else r.skip(wt);
  }
  return v;
}

function decodeGeometry(r, end) {
  const rings = [];
  let x = 0, y = 0, cmd = 0, count = 0;
  let buf = [];
  while (r.p < end) {
    if (count === 0) {
      const c = r.varint();
      cmd = c & 7; count = c >> 3;
      if (cmd === 7) { // ClosePath
        if (buf.length >= 2) buf.push(buf[0], buf[1]);
        count = 0;
        continue;
      }
    }
    count--;
    const dx = r.varint(), dy = r.varint();
    x += (dx >>> 1) ^ -(dx & 1);
    y += (dy >>> 1) ^ -(dy & 1);
    if (cmd === 1) { // MoveTo starts a new ring / line / point
      if (buf.length) rings.push(Int32Array.from(buf));
      buf = [x, y];
    } else buf.push(x, y);
  }
  if (buf.length) rings.push(Int32Array.from(buf));
  return rings;
}

export function decodeTile(arrayBuffer, wanted) {
  const r = new Reader(arrayBuffer);
  const out = {};
  while (r.p < r.b.length) {
    const k = r.varint(), f = k >> 3, wt = k & 7;
    if (f !== 3 || wt !== 2) { r.skip(wt); continue; }
    const len = r.varint(), end = r.p + len;
    // first pass: name / extent / keys / values (features reference them by index)
    let name = "", extent = 4096;
    const keys = [], vals = [], feats = [];
    while (r.p < end) {
      const k2 = r.varint(), f2 = k2 >> 3, w2 = k2 & 7;
      if (f2 === 1) name = r.string();
      else if (f2 === 5) extent = r.varint();
      else if (f2 === 3) keys.push(r.string());
      else if (f2 === 4) { const l = r.varint(); vals.push(readValue(r, r.p + l)); }
      else if (f2 === 2) { const l = r.varint(); feats.push(r.p, r.p + l); r.p += l; }
      else r.skip(w2);
    }
    const want = wanted ? wanted[name] : null;
    if (wanted && !want) { r.p = end; continue; }
    const wantIdx = want ? new Set(want.map(w => keys.indexOf(w)).filter(i => i >= 0)) : null;
    const features = [];
    for (let i = 0; i < feats.length; i += 2) {
      r.p = feats[i];
      const fe = feats[i + 1];
      let type = 0, tagS = 0, tagE = 0, geS = 0, geE = 0;
      while (r.p < fe) {
        const k3 = r.varint(), f3 = k3 >> 3, w3 = k3 & 7;
        if (f3 === 2) { const l = r.varint(); tagS = r.p; tagE = r.p + l; r.p += l; }
        else if (f3 === 3) type = r.varint();
        else if (f3 === 4) { const l = r.varint(); geS = r.p; geE = r.p + l; r.p += l; }
        else r.skip(w3);
      }
      const props = {};
      if (tagE > tagS) {
        r.p = tagS;
        while (r.p < tagE) {
          const ki = r.varint(), vi = r.varint();
          if (!wantIdx || wantIdx.has(ki)) props[keys[ki]] = vals[vi];
        }
      }
      r.p = geS;
      const geom = decodeGeometry(r, geE);
      features.push({ type, props, geom });
    }
    out[name] = { extent, features };
    r.p = end;
  }
  return out;
}
