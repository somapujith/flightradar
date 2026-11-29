// Livery UV unwrap + glb rewriting (no DOM / Cesium: also used by scripts/build-models.mjs).
//
// Every aircraft model gets a dedicated, non-overlapping "livery UV" set so a per-airline texture can
// be baked for it (see liveryBake.js). Triangles are grouped into charts by part (fuselage, fin,
// engines, wings, stabilisers, other) and side (left / right never share texels, so titles and logos
// are never mirrored), projected (fuselage + nacelles: cylindrical; fin, wings: planar; the rest: box
// projection by dominant normal) and shelf-packed into the unit square, weighted by importance
// (fuselage and fin get the most texels). The geometry is de-indexed so chart seams can split vertices.
//
// glTF frame: +Y up, nose +Z, left wing +X, metres.

export const REGION = { FUS: 0, FIN: 1, ENG: 2, WING: 3, STAB: 4, GLASS: 5, OTHER: 6 };
const IMPORTANCE = [1.0, 1.15, 0.7, 0.45, 0.5, 0.6, 0.3];

const COMP = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const NORM_DIV = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

// ------------------------------------------------------------------ glb io
export function parseGlb(buf) {
  const ab = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const dv = new DataView(ab);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("not a glb");
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 20, jsonLen)));
  const off = 20 + jsonLen;
  const bin = off + 8 <= ab.byteLength ? new Uint8Array(ab, off + 8, dv.getUint32(off, true)) : new Uint8Array(0);
  return { json, bin };
}

export function writeGlb(json, bin) {
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jpad = (4 - (enc.length % 4)) % 4, bpad = (4 - (bin.length % 4)) % 4;
  const total = 12 + 8 + enc.length + jpad + 8 + bin.length + bpad;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, enc.length + jpad, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20); out.fill(0x20, 20 + enc.length, 20 + enc.length + jpad);
  let o = 20 + enc.length + jpad;
  dv.setUint32(o, bin.length + bpad, true); dv.setUint32(o + 4, 0x004e4942, true);
  out.set(bin, o + 8);
  return out;
}

/** Accessor -> Float32Array (count * components), de-normalised; integer indices stay exact. */
export function readAccessor(json, bin, index) {
  const a = json.accessors[index];
  const n = NCOMP[a.type], count = a.count;
  const out = new Float32Array(count * n);
  if (a.bufferView === undefined) return out;
  const bv = json.bufferViews[a.bufferView];
  const T = COMP[a.componentType];
  const stride = bv.byteStride || n * T.BYTES_PER_ELEMENT;
  const base = bin.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0);
  const dv = new DataView(bin.buffer);
  const get = {
    5120: o => dv.getInt8(o), 5121: o => dv.getUint8(o), 5122: o => dv.getInt16(o, true),
    5123: o => dv.getUint16(o, true), 5125: o => dv.getUint32(o, true), 5126: o => dv.getFloat32(o, true),
  }[a.componentType];
  const div = a.normalized ? NORM_DIV[a.componentType] : 1;
  for (let i = 0; i < count; i++) {
    const o = base + i * stride;
    for (let k = 0; k < n; k++) out[i * n + k] = get(o + k * T.BYTES_PER_ELEMENT) / div;
  }
  return out;
}

// ------------------------------------------------------------------ classification
function engineIndex(mask, x, y, z) {
  let best = -1, bd = Infinity;
  (mask.eng || []).forEach((e, i) => {
    const d = Math.hypot(Math.abs(x) - e[0], y - e[1]);
    if (d < e[3] * 1.2 && Math.abs(z - e[2]) < e[4] * 1.1 && d < bd) { bd = d; best = i; }
  });
  return best;
}

/** Region of a model-space point (web models; procedural ones use their part ids). */
export function regionAt(mask, x, y, z) {
  const ax = Math.abs(x);
  if (engineIndex(mask, x, y, z) >= 0) return REGION.ENG;
  if (ax < mask.fin[6] && y > mask.fin[0] - 0.15 && z < mask.fin[2] + 0.5) return REGION.FIN;
  if (ax < mask.W * 1.12 && y > -mask.R * 1.1) return REGION.FUS;
  if (ax < mask.W * 1.12) return REGION.OTHER; // gear / belly fittings
  if (z < mask.fin[2] + 0.5) return REGION.STAB;
  return REGION.WING;
}

const PART_REGION = [REGION.FUS, REGION.FIN, REGION.WING, REGION.ENG, REGION.FUS, REGION.GLASS, REGION.OTHER, REGION.OTHER];

// ------------------------------------------------------------------ unwrap
/**
 * tris: { p: [9 floats], region } list. Returns Float32Array(tris*6) of livery UVs (3 per triangle).
 * size: target texture size (for gutter padding).
 */
export function unwrap(tris, mask, size = 2048) {
  const charts = new Map();
  const tmp = [];
  for (let t = 0; t < tris.length; t++) {
    const P = tris[t].p;
    const cx = (P[0] + P[3] + P[6]) / 3, cy = (P[1] + P[4] + P[7]) / 3, cz = (P[2] + P[5] + P[8]) / 3;
    const ux = P[3] - P[0], uy = P[4] - P[1], uz = P[5] - P[2], vx = P[6] - P[0], vy = P[7] - P[1], vz = P[8] - P[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
    const region = tris[t].region;
    const side = cx >= 0 ? 1 : -1;
    let key, proj, planar = false;
    const box = () => {
      const a = [Math.abs(nx), Math.abs(ny), Math.abs(nz)];
      const ax = a[0] >= a[1] && a[0] >= a[2] ? 0 : a[1] >= a[2] ? 1 : 2;
      const sg = [nx, ny, nz][ax] >= 0 ? 1 : -1;
      key = `${region}|${side}|b${ax}${sg}`;
      proj = ax === 0 ? (x, y, z) => [z, y] : ax === 1 ? (x, y, z) => [x, z] : (x, y, z) => [x, y];
    };
    if (region === REGION.FUS || region === REGION.GLASS) {
      const rl = Math.hypot(cx, cy) || 1;
      if (Math.abs((cx * nx + cy * ny) / rl) > 0.3) {
        key = `F|${side}`;
        const R = mask.R;
        proj = (x, y, z) => [z, Math.atan2(y, x * side) * R];
      } else box();
    } else if (region === REGION.ENG) {
      const ei = Math.max(0, engineIndex(mask, cx, cy, cz));
      const e = (mask.eng || [])[ei];
      if (e) {
        const ex = e[0] * side, ey = e[1];
        const rx = cx - ex, ry = cy - ey, rl = Math.hypot(rx, ry) || 1;
        if (Math.abs((rx * nx + ry * ny) / rl) > 0.3) {
          const a0 = Math.atan2(ry, rx);
          key = `E${ei}|${side}`;
          proj = (x, y, z) => {
            let a = Math.atan2(y - ey, x - ex);
            if (a - a0 > Math.PI) a -= 2 * Math.PI; else if (a0 - a > Math.PI) a += 2 * Math.PI;
            return [z, (a + Math.PI) * e[3]];
          };
        } else box();
      } else box();
    } else if (region === REGION.FIN) {
      if (Math.abs(nx) > 0.3) { key = `T|${nx >= 0 ? 1 : -1}`; proj = (x, y, z) => [y, z]; planar = true; } else box();
    } else if (region === REGION.WING || region === REGION.STAB) {
      if (Math.abs(ny) > 0.3) { key = `${region}|${side}|${ny >= 0 ? 1 : -1}`; proj = (x, y, z) => [x, z]; planar = true; } else box();
    } else box();
    const uv = [proj(P[0], P[1], P[2]), proj(P[3], P[4], P[5]), proj(P[6], P[7], P[8])];
    // engine cylinders are unwrapped per triangle relative to its own angle: keep the whole triangle
    // on one side of the seam
    let c = charts.get(key);
    if (!c) { c = { key, planar, imp: IMPORTANCE[region] ?? 0.4, minU: Infinity, minV: Infinity, maxU: -Infinity, maxV: -Infinity, tris: [] }; charts.set(key, c); }
    for (const [u, v] of uv) { c.minU = Math.min(c.minU, u); c.minV = Math.min(c.minV, v); c.maxU = Math.max(c.maxU, u); c.maxV = Math.max(c.maxV, v); }
    c.tris.push(t);
    tmp[t] = uv;
  }
  // swept planar charts (wings, stabilisers, fin): shear the sweep out so their bounding boxes are
  // nearly full (v -= slope * u, slope from a least-squares fit of v on u)
  for (const c of charts.values()) {
    if (!(c.planar && c.tris.length > 3)) continue;
    let su = 0, sv = 0, suu = 0, suv = 0, n = 0;
    for (const t of c.tris) for (const [u, v] of tmp[t]) { su += u; sv += v; suu += u * u; suv += u * v; n++; }
    const den = n * suu - su * su;
    if (Math.abs(den) < 1e-9) continue;
    const slope = (n * suv - su * sv) / den;
    if (Math.abs(slope) < 0.05) continue;
    c.minV = Infinity; c.maxV = -Infinity;
    for (const t of c.tris) for (const q of tmp[t]) { q[1] -= slope * q[0]; c.minV = Math.min(c.minV, q[1]); c.maxV = Math.max(c.maxV, q[1]); }
  }
  // charts lie with their long side horizontal
  for (const c of charts.values()) {
    if (c.maxV - c.minV <= c.maxU - c.minU) continue;
    for (const t of c.tris) for (const q of tmp[t]) { const u = q[0]; q[0] = q[1]; q[1] = u; }
    [c.minU, c.minV, c.maxU, c.maxV] = [c.minV, c.minU, c.maxV, c.maxU];
  }
  // long charts (fuselage halves) are split into strips so the shelf packer can fill a square, unless
  // their triangles are long slivers (the strips' boxes would overlap and waste space)
  const list = [];
  for (const c of charts.values()) {
    const w = c.maxU - c.minU, h = c.maxV - c.minV;
    let parts = null;
    if (w > h * 3.2 && c.tris.length > 8) {
      const n = Math.min(4, Math.round(w / (h * 2.2)));
      const cut = [];
      for (let i = 1; i < n; i++) cut.push(c.minU + (w * i) / n);
      parts = Array.from({ length: n }, (_, i) => ({ key: `${c.key}#${i}`, imp: c.imp, minU: Infinity, minV: Infinity, maxU: -Infinity, maxV: -Infinity, tris: [] }));
      for (const t of c.tris) {
        const cu = (tmp[t][0][0] + tmp[t][1][0] + tmp[t][2][0]) / 3;
        let i = 0;
        while (i < cut.length && cu > cut[i]) i++;
        const q = parts[i];
        q.tris.push(t);
        for (const [u, v] of tmp[t]) { q.minU = Math.min(q.minU, u); q.minV = Math.min(q.minV, v); q.maxU = Math.max(q.maxU, u); q.maxV = Math.max(q.maxV, v); }
      }
      parts = parts.filter(q => q.tris.length);
      const sum = parts.reduce((acc, q) => acc + (q.maxU - q.minU) * (q.maxV - q.minV), 0);
      if (sum > w * h * 1.25) parts = null;
    }
    if (parts) list.push(...parts); else list.push(c);
  }
  // shelf packing into an [0, aspect] x [0, 1] rectangle; the aspect (1, 2 or 4) giving the most texels
  // per metre for the same pixel budget wins (long fuselages prefer wide textures)
  let area = 0;
  for (const c of list) area += (c.maxU - c.minU) * (c.maxV - c.minV) * c.imp * c.imp;
  list.sort((a, b) => (b.maxV - b.minV) * b.imp - (a.maxV - a.minV) * a.imp);
  const fits = (s, asp, pad) => {
    let x = pad, y = pad, rowH = 0;
    for (const c of list) {
      const w = (c.maxU - c.minU) * s * c.imp, h = (c.maxV - c.minV) * s * c.imp;
      if (x + w + pad > asp) { x = pad; y += rowH + pad; rowH = 0; }
      if (w + 2 * pad > asp || y + h + pad > 1) return false;
      c.x = x; c.y = y;
      x += w + pad; rowH = Math.max(rowH, h);
    }
    return true;
  };
  let best = null;
  for (const asp of [1, 2, 4]) {
    const H = size / Math.sqrt(asp), pad = 6 / H;
    let lo = 0, hi = Math.sqrt(asp / Math.max(area, 1e-6)) * 1.05;
    for (let iter = 0; iter < 22; iter++) { const mid = (lo + hi) / 2; if (fits(mid, asp, pad)) lo = mid; else hi = mid; }
    const tpm = lo * H;
    if (!best || tpm > best.tpm * 1.04) best = { asp, s: lo, pad, tpm };
  }
  const { asp, s } = best;
  fits(s, asp, best.pad);
  const out = new Float32Array(tris.length * 6);
  for (const c of list) {
    const k = s * c.imp;
    for (const t of c.tris) for (let v = 0; v < 3; v++) {
      out[t * 6 + v * 2] = (c.x + (tmp[t][v][0] - c.minU) * k) / asp;
      out[t * 6 + v * 2 + 1] = c.y + (tmp[t][v][1] - c.minV) * k;
    }
  }
  out.aspect = asp;
  out.texelsPerMetre = best.tpm;
  return out;
}

// ------------------------------------------------------------------ model preparation
function nodeList(json) {
  const out = [];
  const walk = (i, t) => {
    const n = json.nodes[i];
    const tt = [t[0] + (n.translation?.[0] || 0), t[1] + (n.translation?.[1] || 0), t[2] + (n.translation?.[2] || 0)];
    if (n.mesh !== undefined) out.push({ node: i, mesh: n.mesh, t: tt });
    for (const c of n.children || []) walk(c, tt);
  };
  for (const r of json.scenes?.[json.scene || 0]?.nodes || []) walk(r, [0, 0, 0]);
  return out;
}

const srgb = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/**
 * Prepares a model for baked liveries.
 * @param buf glb bytes
 * @param mask paint-mask geometry (fleet.json "paint" / liveryModels.js)
 * @param opts { procedural, uvName (existing livery UV attribute, e.g. "TEXCOORD_2"), size, rewrite }
 * @returns { glb (Uint8Array|null), uvSet (attribute index), groups: bake draw groups, images: [{bytes, mime}] }
 */
export function prepareModel(buf, mask, opts = {}) {
  const { json, bin } = parseGlb(buf);
  const size = opts.size || 2048;
  const animated = new Set((json.animations || []).flatMap(a => a.channels.map(c => c.target.node)));
  const prims = [];
  const tris = [];
  for (const { node, mesh, t } of nodeList(json)) {
    for (const prim of json.meshes[mesh].primitives) {
      if (prim.mode !== undefined && prim.mode !== 4) continue;
      const A = prim.attributes;
      const pos = readAccessor(json, bin, A.POSITION);
      const idx = prim.indices !== undefined ? readAccessor(json, bin, prim.indices) : Float32Array.from({ length: pos.length / 3 }, (_, i) => i);
      const uv0 = A.TEXCOORD_0 !== undefined ? readAccessor(json, bin, A.TEXCOORD_0) : null;
      const col = A.COLOR_0 !== undefined ? readAccessor(json, bin, A.COLOR_0) : null;
      const colN = col ? NCOMP[json.accessors[A.COLOR_0].type] : 0;
      const luv = opts.uvName && A[opts.uvName] !== undefined ? readAccessor(json, bin, A[opts.uvName]) : null;
      const rec = { prim, pos, idx, uv0, col, colN, luv, first: tris.length, t, still: !animated.has(node) };
      prims.push(rec);
      for (let i = 0; i + 2 < idx.length; i += 3) {
        const p = new Array(9);
        for (let v = 0; v < 3; v++) for (let k = 0; k < 3; k++) p[v * 3 + k] = pos[idx[i + v] * 3 + k] + t[k];
        let region;
        if (!rec.still) region = REGION.OTHER;
        else if (opts.procedural && uv0) {
          const part = Math.round(uv0[idx[i] * 2]);
          region = PART_REGION[part] ?? REGION.OTHER;
          if (region === REGION.FIN && Math.abs((p[0] + p[3] + p[6]) / 3) > mask.fin[6]) region = REGION.STAB;
        } else region = regionAt(mask, (p[0] + p[3] + p[6]) / 3, (p[1] + p[4] + p[7]) / 3, (p[2] + p[5] + p[8]) / 3);
        tris.push({ p, region, rec, i });
      }
    }
  }
  const haveUv = prims.length && prims.every(r => r.luv);
  const luvAll = haveUv ? null : unwrap(tris, mask, size);
  // bake draw groups: one per primitive (material colour / texture)
  const images = (json.images || []).map(im => {
    if (im.bufferView === undefined) return null;
    const bv = json.bufferViews[im.bufferView];
    return { bytes: new Uint8Array(bin.buffer, bin.byteOffset + (bv.byteOffset || 0), bv.byteLength), mime: im.mimeType || "image/png" };
  });
  const groups = [];
  const STRIDE = 12; // uvL(2) pos(3) uv0(2) region(1) col(3) still(1)
  for (const r of prims) {
    const mat = json.materials?.[r.prim.material] || {};
    const pbr = mat.pbrMetallicRoughness || {};
    const tex = pbr.baseColorTexture ? json.textures?.[pbr.baseColorTexture.index] : null;
    const texImage = tex ? (tex.extensions?.EXT_texture_webp?.source ?? tex.source ?? -1) : -1;
    const bc = pbr.baseColorFactor || [1, 1, 1, 1];
    const ntri = r.idx.length / 3 | 0;
    const v = new Float32Array(ntri * 3 * STRIDE);
    // bake draw order: hidden / minor parts first, outer fuselage skin last (it wins any overlap)
    const ORDER = [5, 6, 3, 2, 2, 4, 0];
    const rank = q => {
      const tr = tris[r.first + q];
      if (tr.region !== REGION.FUS) return ORDER[tr.region] ?? 0;
      const P = tr.p;
      return 6 + Math.hypot((P[0] + P[3] + P[6]) / 3 / mask.W, (P[1] + P[4] + P[7]) / 3 / mask.R);
    };
    const order = Array.from({ length: ntri }, (_, q) => q).sort((x, y) => rank(x) - rank(y));
    for (let qq = 0; qq < ntri; qq++) {
      const q = order[qq];
      const tr = tris[r.first + q];
      for (let k = 0; k < 3; k++) {
        const vi = r.idx[q * 3 + k], o = (qq * 3 + k) * STRIDE;
        if (r.luv) { v[o] = r.luv[vi * 2]; v[o + 1] = r.luv[vi * 2 + 1]; } else { v[o] = luvAll[(r.first + q) * 6 + k * 2]; v[o + 1] = luvAll[(r.first + q) * 6 + k * 2 + 1]; }
        v[o + 2] = tr.p[k * 3]; v[o + 3] = tr.p[k * 3 + 1]; v[o + 4] = tr.p[k * 3 + 2];
        if (r.uv0) { v[o + 5] = r.uv0[vi * 2]; v[o + 6] = r.uv0[vi * 2 + 1]; }
        v[o + 7] = opts.procedural ? tr.region : (tr.region === REGION.OTHER ? REGION.OTHER : -1);
        const c = r.col ? [r.col[vi * r.colN], r.col[vi * r.colN + 1], r.col[vi * r.colN + 2]] : [1, 1, 1];
        v[o + 8] = srgb(c[0] * bc[0]); v[o + 9] = srgb(c[1] * bc[1]); v[o + 10] = srgb(c[2] * bc[2]);
        v[o + 11] = r.still ? 1 : 0;
      }
    }
    groups.push({ verts: v, count: ntri * 3, texImage, rough: pbr.roughnessFactor ?? 1 });
  }
  if (haveUv || opts.rewrite === false) return { glb: null, uvSet: haveUv ? +opts.uvName.slice(9) : 1, groups, images, tris: tris.length, texelsPerMetre: luvAll?.texelsPerMetre, aspect: luvAll?.aspect || opts.aspect || 1 };

  // ---- rewrite: de-index every primitive, add TEXCOORD_1 (livery UV) and a TEXCOORD_0 if missing
  const chunks = [bin];
  let binLen = bin.length;
  const addView = (arr, n, type) => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = (4 - (binLen % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); binLen += pad; }
    json.bufferViews.push({ buffer: 0, byteOffset: binLen, byteLength: bytes.length, target: 34962 });
    chunks.push(bytes); binLen += bytes.length;
    const acc = { bufferView: json.bufferViews.length - 1, componentType: 5126, count: arr.length / n, type };
    if (type === "VEC3" && n === 3) {
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < arr.length; i++) { mn[i % 3] = Math.min(mn[i % 3], arr[i]); mx[i % 3] = Math.max(mx[i % 3], arr[i]); }
      acc.min = mn; acc.max = mx;
    }
    json.accessors.push(acc);
    return json.accessors.length - 1;
  };
  const done = new Map();
  for (const r of prims) {
    if (done.has(r.prim)) continue; // primitive instanced by several nodes: first instance wins
    done.set(r.prim, true);
    const ntri = r.idx.length / 3 | 0, nv = ntri * 3;
    const A = r.prim.attributes, NA = {};
    for (const [name, ai] of Object.entries(A)) {
      const n = NCOMP[json.accessors[ai].type];
      const src = name === "POSITION" ? r.pos : readAccessor(json, bin, ai);
      const dst = new Float32Array(nv * n);
      for (let i = 0; i < nv; i++) for (let k = 0; k < n; k++) dst[i * n + k] = src[r.idx[i] * n + k];
      NA[name] = addView(dst, n, json.accessors[ai].type);
    }
    if (NA.TEXCOORD_0 === undefined) NA.TEXCOORD_0 = addView(new Float32Array(nv * 2), 2, "VEC2");
    const uvL = new Float32Array(nv * 2);
    for (let q = 0; q < ntri; q++) for (let k = 0; k < 6; k++) uvL[q * 6 + k] = luvAll[(r.first + q) * 6 + k];
    NA.TEXCOORD_1 = addView(uvL, 2, "VEC2");
    r.prim.attributes = NA;
    delete r.prim.indices;
    delete r.prim.targets;
  }
  json.buffers = [{ byteLength: binLen }];
  const nb = new Uint8Array(binLen);
  let o = 0;
  for (const c of chunks) { nb.set(c, o); o += c.length; }
  return { glb: writeGlb(json, nb), uvSet: 1, groups, images, tris: tris.length, texelsPerMetre: luvAll.texelsPerMetre, aspect: luvAll.aspect };
}
