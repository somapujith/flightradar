// Minimal Mapbox Vector Tile (v2) decoder: only what the city layer needs. Reads one named layer
// (default "building") straight from the protobuf bytes, without allocating the other layers.
// Polygons come back as rings of tile coordinates (0..extent, y down) grouped into polygons
// (outer ring first, then its holes), plus the feature's decoded properties.

/** decode a layer of an MVT tile -> { extent, features: [{ id, type, props, polys: [[ring, ...hole], ...] }] } | null */
export function decodeLayer(buf, name = "building") {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const r = { b, p: 0 };
  while (r.p < b.length) {
    const tag = varint(r), f = tag >>> 3, w = tag & 7;
    if (f === 3 && w === 2) {
      const len = varint(r), end = r.p + len;
      // peek the layer name (field 1) before decoding anything else
      const lname = layerName(b, r.p, end);
      if (lname === name) return readLayer(b, r.p, end);
      r.p = end;
    } else skip(r, w);
  }
  return null;
}

function layerName(b, p, end) {
  const r = { b, p };
  while (r.p < end) {
    const tag = varint(r), f = tag >>> 3, w = tag & 7;
    if (f === 1 && w === 2) { const len = varint(r); return utf8(b, r.p, r.p + len); }
    skip(r, w);
  }
  return null;
}

function readLayer(b, p, end) {
  const r = { b, p };
  const keys = [], values = [], feats = [];
  let extent = 4096;
  while (r.p < end) {
    const tag = varint(r), f = tag >>> 3, w = tag & 7;
    if (f === 2 && w === 2) { const len = varint(r); feats.push([r.p, r.p + len]); r.p += len; }
    else if (f === 3 && w === 2) { const len = varint(r); keys.push(utf8(b, r.p, r.p + len)); r.p += len; }
    else if (f === 4 && w === 2) { const len = varint(r); values.push(readValue(b, r.p, r.p + len)); r.p += len; }
    else if (f === 5 && w === 0) extent = varint(r);
    else skip(r, w);
  }
  const features = [];
  for (const [s, e] of feats) {
    const ft = readFeature(b, s, e, keys, values);
    if (ft) features.push(ft);
  }
  return { extent, features };
}

function readValue(b, p, end) {
  const r = { b, p };
  let v = null;
  while (r.p < end) {
    const tag = varint(r), f = tag >>> 3, w = tag & 7;
    if (f === 1) { const len = varint(r); v = utf8(b, r.p, r.p + len); r.p += len; }
    else if (f === 2) { v = new DataView(b.buffer, b.byteOffset + r.p, 4).getFloat32(0, true); r.p += 4; }
    else if (f === 3) { v = new DataView(b.buffer, b.byteOffset + r.p, 8).getFloat64(0, true); r.p += 8; }
    else if (f === 4 || f === 5) v = varint64(r);
    else if (f === 6) { const n = varint64(r); v = n % 2 ? -(n + 1) / 2 : n / 2; }
    else if (f === 7) v = varint(r) !== 0;
    else skip(r, w);
  }
  return v;
}

function readFeature(b, p, end, keys, values) {
  const r = { b, p };
  let id = 0, type = 0, tags = null, gs = 0, ge = 0;
  while (r.p < end) {
    const tag = varint(r), f = tag >>> 3, w = tag & 7;
    if (f === 1 && w === 0) id = varint64(r);
    else if (f === 2 && w === 2) { const len = varint(r), e2 = r.p + len; tags = []; while (r.p < e2) tags.push(varint(r)); }
    else if (f === 3 && w === 0) type = varint(r);
    else if (f === 4 && w === 2) { const len = varint(r); gs = r.p; ge = r.p + len; r.p = ge; }
    else skip(r, w);
  }
  if (type !== 3 || ge <= gs) return null; // polygons only
  const props = {};
  if (tags) for (let i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
  return { id, type, props, polys: polygons(b, gs, ge) };
}

/** geometry commands -> polygons [[outer, hole, ...], ...]; rings are flat [x0, y0, x1, y1, ...] */
function polygons(b, p, end) {
  const r = { b, p };
  const rings = [];
  let x = 0, y = 0, ring = null;
  while (r.p < end) {
    const c = varint(r), id = c & 7, n = c >>> 3;
    if (id === 1 || id === 2) {
      for (let k = 0; k < n; k++) {
        x += zz(varint(r)); y += zz(varint(r));
        if (id === 1) { if (ring && ring.length >= 6) rings.push(ring); ring = [x, y]; }
        else if (ring) ring.push(x, y);
      }
    } else if (id === 7) { if (ring && ring.length >= 6) rings.push(ring); ring = null; }
    else break;
  }
  if (ring && ring.length >= 6) rings.push(ring);
  // MVT v2: exterior rings have positive shoelace area (clockwise with y down), holes negative
  const polys = [];
  for (const rg of rings) {
    const a = area2(rg);
    if (a > 0 || !polys.length) polys.push([rg]);
    else if (a < 0) polys[polys.length - 1].push(rg);
  }
  return polys;
}

export function area2(rg) {
  let a = 0;
  const n = rg.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) a += rg[j] * rg[i + 1] - rg[i] * rg[j + 1];
  return a / 2;
}

// ------------------------------------------------------------------ protobuf primitives
function varint(r) {
  const b = r.b;
  let c = b[r.p++], v = c & 0x7f;
  if (c < 0x80) return v;
  c = b[r.p++]; v |= (c & 0x7f) << 7; if (c < 0x80) return v;
  c = b[r.p++]; v |= (c & 0x7f) << 14; if (c < 0x80) return v;
  c = b[r.p++]; v |= (c & 0x7f) << 21; if (c < 0x80) return v;
  c = b[r.p++]; v += (c & 0x7f) * 268435456;
  while (c >= 0x80 && r.p < b.length) c = b[r.p++]; // bits beyond 35 (64-bit varints) ignored
  return v;
}
function varint64(r) {
  const b = r.b;
  let v = 0, m = 1, c;
  do { c = b[r.p++]; v += (c & 0x7f) * m; m *= 128; } while (c & 0x80 && m < 2 ** 70);
  return v;
}
const zz = n => (n >>> 1) ^ -(n & 1);
function skip(r, w) {
  if (w === 0) { while (r.b[r.p++] & 0x80) { /* */ } }
  else if (w === 1) r.p += 8;
  else if (w === 2) { const len = varint(r); r.p += len; }
  else if (w === 5) r.p += 4;
  else throw new Error(`mvt: unsupported wire type ${w}`);
}
const dec = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
function utf8(b, s, e) {
  if (dec) return dec.decode(b.subarray(s, e));
  let out = "";
  for (let i = s; i < e; i++) out += String.fromCharCode(b[i]);
  return out;
}
