// Shore / vegetation / fence placement (runs in the terrainfx worker).
// Input: the airport's OSM area JSON (server/area.js, schema v1 or v2) + the airport layout
// (runways, taxiways, aprons). Everything is projected into local metres around the airport
// reference point (x east, y north) and rasterised into a class map (land cover, water, pavement /
// runway strips, aerodrome boundary band, roads) on OffscreenCanvas tiles. Placement then walks the
// shorelines (riprap / seawall / breakwater / natural pebbles), jittered grids (shrubs, trees, reeds,
// marsh islets) and fences (posts + chain-link + barbed wire mesh, gates where roads cross).
// Output: per object type an instance buffer (32 bytes: x,y,z,yaw, sx,sy,sz, rgba) sorted into
// 1 km chunks, plus one merged static mesh (fences, walls) with per-chunk index ranges.
// All randomness is seeded from positions, so the same airport always gets the same rocks.

const D2R = Math.PI / 180;
const R_EARTH = 6371008.8;
const CHUNK = 1000;
const ZONE = 5600; // half size of the detailed zone around the airport (m)

export const CAPS = { rock: 40000, shrub: 30000, mound: 14000, tree: 12000, reed: 14000, post: 9000 };

// land cover codes in the class map (B channel = code * 16)
const LC = {
  grass: 1, meadow: 2, scrub: 3, wetland: 4, forest: 5, beach: 6, sand: 6, bare: 7, aerodrome: 9,
  residential: 10, industrial: 10, commercial: 10, retail: 10, railway: 10, construction: 10, parking: 10, military: 10, farmyard: 10,
  park: 11, golf: 11, pitch: 11, cemetery: 11, farmland: 12, orchard: 12, allotments: 12,
};
const MUD = 8;
const URBAN = 10;

// ------------------------------------------------------------------ small helpers
function hash2(i, j, s) {
  let h = (Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263) + Math.imul(s | 0, 1013904223)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, y, s) {
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = hash2(i, j, s), b = hash2(i + 1, j, s), c = hash2(i, j + 1, s), d = hash2(i + 1, j + 1, s);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
const fbm = (x, y, s) => 0.62 * vnoise(x, y, s) + 0.38 * vnoise(x * 2.13 + 5.2, y * 2.13 - 1.7, s + 7);
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const pal = list => list.map(hex);

const ROCK = pal(["#bdb6a8", "#c9c2b2", "#aaa396", "#d2c6ae", "#a0978a", "#c2b49c", "#dcd3c0", "#b3a998", "#cbbfa6", "#a69c8c", "#bba98f", "#d6cdb8"]);
const PEBBLE = pal(["#cbbd9e", "#bcae90", "#d4c7aa", "#ada18c", "#a19583", "#c6b9a0"]);
const SHRUB = pal(["#6b8a3c", "#7a9a44", "#5f7f35", "#86a24c", "#55732f", "#71913f", "#8aa653", "#64843a", "#4f6d30"]);
const MOUND = pal(["#6f8c3e", "#7d9846", "#627f37", "#8aa24f", "#748f40", "#5d7934"]);
const MUDC = pal(["#9b8f68", "#8d8462", "#a69a74"]);
const TREE = pal(["#557a3a", "#5f8540", "#4c6f34", "#678b45", "#52763a", "#48692f"]);
const REED = pal(["#93984f", "#a7a15e", "#7f8c45", "#b1a866", "#8a9a4c"]);
const C = { post: hex("#b3b8bb"), gatePost: hex("#8d9499"), chain: hex("#d3d7d9"), rail: hex("#bcc1c4"), wire: hex("#8a8f93"), wall: hex("#cdc7ba"), wallTop: hex("#dcd7cc"), gate: hex("#80878c") };

// ------------------------------------------------------------------ instance sets
class Inst {
  constructor(cap) { this.cap = cap; this.a = []; }
  add(x, y, z, yaw, sx, sy, sz, col, k = 1, pri = 0) {
    if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && sx > 0 && sy > 0 && sz > 0)) return;
    this.a.push({ x, y, z: z - (x * x + y * y) / (2 * R_EARTH), yaw, sx, sy, sz, r: clamp255(col[0] * k), g: clamp255(col[1] * k), b: clamp255(col[2] * k), pri });
  }
  /** keeps the `cap` highest-priority (lowest pri value) instances, sorted into chunks */
  pack() {
    let a = this.a;
    if (a.length > this.cap) { a.sort((p, q) => p.pri - q.pri); a = a.slice(0, this.cap); }
    for (const o of a) o.ck = chunkKey(o.x, o.y);
    a.sort((p, q) => p.ck - q.ck);
    const buf = new ArrayBuffer(a.length * 32);
    const f = new Float32Array(buf), u = new Uint8Array(buf);
    const chunks = [];
    let cur = null;
    a.forEach((o, i) => {
      const b = i * 8;
      f[b] = o.x; f[b + 1] = o.y; f[b + 2] = o.z; f[b + 3] = o.yaw; f[b + 4] = o.sx; f[b + 5] = o.sy; f[b + 6] = o.sz;
      u[b * 4 + 28] = o.r; u[b * 4 + 29] = o.g; u[b * 4 + 30] = o.b; u[b * 4 + 31] = 255;
      if (!cur || cur.ck !== o.ck) { cur = { ck: o.ck, start: i, count: 0, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, z1: -Infinity }; chunks.push(cur); }
      cur.count++;
      const r = Math.max(o.sx, o.sy, o.sz) * 1.5;
      cur.x0 = Math.min(cur.x0, o.x - r); cur.x1 = Math.max(cur.x1, o.x + r);
      cur.y0 = Math.min(cur.y0, o.y - r); cur.y1 = Math.max(cur.y1, o.y + r);
      cur.z1 = Math.max(cur.z1, o.z + o.sz * 2);
    });
    return { buf, count: a.length, chunks: chunks.map(chunkInfo) };
  }
}
const rockCol = (R, k) => R[Math.floor(k * R.length) % R.length];
const pri = (x, y) => Math.hypot(x, y);
const clamp255 = v => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
const chunkKey = (x, y) => (Math.floor(x / CHUNK) + 512) * 1024 + (Math.floor(y / CHUNK) + 512);
function chunkInfo(c) {
  const cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2;
  const cz = -(cx * cx + cy * cy) / (2 * R_EARTH);
  return { start: c.start, count: c.count, c: [cx, cy, cz], r: Math.hypot(c.x1 - c.x0, c.y1 - c.y0, Math.max(10, c.z1 - cz)) / 2 + 5 };
}

/** merged static mesh (fences, walls): per-chunk triangle lists */
class Mesh {
  constructor() { this.chunks = new Map(); this.nv = 0; }
  chunk(x, y) {
    const k = chunkKey(x, y);
    let c = this.chunks.get(k);
    if (!c) { c = { pos: [], col: [], uvm: [], idx: [], n: 0, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; this.chunks.set(k, c); }
    return c;
  }
  /** quad a-b-c-d (each [x,y,z]); uv per corner; mode 1 = chain-link */
  quad(a, b, c2, d, col, uv, mode) {
    for (const p of [a, b, c2, d]) if (!Number.isFinite(p[0] + p[1] + p[2])) return;
    const c = this.chunk((a[0] + c2[0]) / 2, (a[1] + c2[1]) / 2);
    const base = c.n;
    for (const [i, p] of [a, b, c2, d].entries()) {
      c.pos.push(p[0], p[1], p[2] - (p[0] * p[0] + p[1] * p[1]) / (2 * R_EARTH));
      c.col.push(col[0], col[1], col[2], 0);
      c.uvm.push(uv[i * 2], uv[i * 2 + 1], mode);
      c.x0 = Math.min(c.x0, p[0]); c.x1 = Math.max(c.x1, p[0]); c.y0 = Math.min(c.y0, p[1]); c.y1 = Math.max(c.y1, p[1]);
    }
    c.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    c.n += 4;
  }
  /** vertical ribbon + horizontal ribbon between two points (wires / rails), width w */
  wire(p, q, z, w, col) {
    if (!Array.isArray(p)) p = [p.x, p.y];
    if (!Array.isArray(q)) q = [q.x, q.y];
    const dx = q[0] - p[0], dy = q[1] - p[1], L = Math.hypot(dx, dy) || 1;
    const nx = (-dy / L) * w / 2, ny = (dx / L) * w / 2;
    const uv = [0, 0, L, 0, L, 0, 0, 0];
    this.quad([p[0], p[1], z - w / 2], [q[0], q[1], z - w / 2], [q[0], q[1], z + w / 2], [p[0], p[1], z + w / 2], col, uv, 0);
    this.quad([p[0] - nx, p[1] - ny, z], [q[0] - nx, q[1] - ny, z], [q[0] + nx, q[1] + ny, z], [p[0] + nx, p[1] + ny, z], col, uv, 0);
  }
  pack() {
    const list = [...this.chunks.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
    let nv = 0, ni = 0;
    for (const c of list) { nv += c.n; ni += c.idx.length; }
    const pos = new Float32Array(nv * 3), col = new Uint8Array(nv * 4), uvm = new Float32Array(nv * 3), idx = new Uint32Array(ni);
    const chunks = [];
    let v = 0, i = 0;
    for (const c of list) {
      pos.set(c.pos, v * 3); col.set(c.col, v * 4); uvm.set(c.uvm, v * 3);
      for (let k = 0; k < c.idx.length; k++) idx[i + k] = c.idx[k] + v;
      chunks.push(chunkInfo({ start: i, count: c.idx.length, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, z1: 4 }));
      v += c.n; i += c.idx.length;
    }
    return { pos: pos.buffer, col: col.buffer, uvm: uvm.buffer, idx: idx.buffer, nv, ni, chunks };
  }
}

// ------------------------------------------------------------------ main entry
/**
 * @param raw   area JSON
 * @param job   {ap:{lat,lon}, runways:[{a:[x,y], b:[x,y], w}], twys:[{pts:[[x,y]], w}], aprons:[[[x,y]]]} (airport-local metres)
 */
export function placeAll(raw, job) {
  const t0 = performance.now();
  const lat0 = job.ap.lat, lon0 = job.ap.lon;
  const kx = D2R * R_EARTH * Math.cos(lat0 * D2R), ky = D2R * R_EARTH;
  const X = lon => (lon - lon0) * kx, Y = lat => (lat - lat0) * ky;
  const flat = pts => { const a = new Float64Array(pts.length * 2); for (let i = 0; i < pts.length; i++) { a[i * 2] = X(pts[i][1]); a[i * 2 + 1] = Y(pts[i][0]); } return a; };
  const bbOf = (rings, pad = 0) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) { const x = r[i], y = r[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
  };

  // ---- domain: the airport zone inside the area box
  const bx = raw.bbox ? [X(raw.bbox[1]), Y(raw.bbox[0]), X(raw.bbox[3]), Y(raw.bbox[2])] : [-ZONE, -ZONE, ZONE, ZONE];
  const D = { x0: Math.max(bx[0], -ZONE), y0: Math.max(bx[1], -ZONE), x1: Math.min(bx[2], ZONE), y1: Math.min(bx[3], ZONE) };
  const res = Math.max(2.4, Math.max(D.x1 - D.x0, D.y1 - D.y0) / 4096);
  const NX = Math.ceil((D.x1 - D.x0) / res), NY = Math.ceil((D.y1 - D.y0) / res);
  const inD = (x, y, pad = 0) => x > D.x0 + pad && x < D.x1 - pad && y > D.y0 + pad && y < D.y1 - pad;

  // ---- features in metres
  const landuse = (raw.landuse || []).map(f => ({ kind: f.kind, sub: f.sub || "", rings: [flat(f.pts), ...(f.holes || []).map(flat)] }));
  for (const f of landuse) f.bb = bbOf(f.rings);
  const water = (raw.water || []).map(f => ({ kind: f.kind, rings: [flat(f.pts), ...(f.holes || []).map(flat)] }));
  for (const f of water) f.bb = bbOf(f.rings);
  const wlines = (raw.lines || []).map(l => ({ kind: l.kind, w: l.w || 4, tunnel: !!l.tunnel, r: flat(l.pts) }));
  for (const l of wlines) l.bb = bbOf([l.r], l.w);
  const roads = (raw.roads || []).filter(r => !r.tunnel).map(r => ({ w: roadW(r), bridge: !!r.bridge, r: flat(r.pts) }));
  for (const r of roads) r.bb = bbOf([r.r], r.w);
  const rails = (raw.rails || []).filter(r => !r.tunnel).map(r => ({ r: flat(r.pts) }));
  for (const r of rails) r.bb = bbOf([r.r], 4);
  const blds = (raw.buildings || []).map(b => ({ r: flat(b.pts) }));
  for (const b of blds) b.bb = bbOf([b.r], 3);
  // aerodrome of this airport: containing the reference point, else the nearest big one
  const aeros = landuse.filter(l => l.kind === "aerodrome");
  let aero = aeros.filter(a => inRing(0, 0, a.rings[0]));
  if (!aero.length && aeros.length) {
    const near = aeros.map(a => ({ a, d: Math.hypot((a.bb[0] + a.bb[2]) / 2, (a.bb[1] + a.bb[3]) / 2) })).sort((p, q) => p.d - q.d);
    if (near[0].d < 3500) aero = [near[0].a];
  }
  // pavement from the airport layout (airport-local metres == our frame: same origin)
  const rwys = (job.runways || []).filter(r => r.a && r.b);
  const twys = (job.twys || []).filter(t => t.pts && t.pts.length >= 2);
  const aprons = (job.aprons || []).filter(a => a && a.length >= 3);

  // ---- class map
  const blk = new Uint8Array(NX * NY); // R: 255 hard (pavement, roads, buildings), ~110 soft (runway strip)
  const lc = new Uint8Array(NX * NY); // code | 16 water | 32 aerodrome band | 64 road
  rasterise();
  const dw = chamfer(); // distance to water in half-pixels (cap 255)
  const tRaster = performance.now() - t0;

  const cell = (x, y) => {
    const i = Math.floor((x - D.x0) / res), j = Math.floor((D.y1 - y) / res);
    return i < 0 || j < 0 || i >= NX || j >= NY ? -1 : j * NX + i;
  };
  const codeAt = k => Math.round((lc[k] & 15)); // land cover code
  const isWater = k => k >= 0 && (lc[k] & 16) !== 0;
  const dWater = (x, y) => { const k = cell(x, y); return k < 0 ? 999 : (dw[k] / 2) * res; };

  const out = {
    rock: new Inst(CAPS.rock), shrub: new Inst(CAPS.shrub), mound: new Inst(CAPS.mound), tree: new Inst(CAPS.tree),
    reed: new Inst(CAPS.reed), post: new Inst(CAPS.post),
  };
  const mesh = new Mesh();

  shores();
  vegetation();
  fences();

  const types = {};
  for (const [k, v] of Object.entries(out)) types[k] = v.pack();
  const m = mesh.pack();
  return {
    types, mesh: m,
    stats: {
      raster: [NX, NY, +res.toFixed(2)], ms: Math.round(performance.now() - t0), rasterMs: Math.round(tRaster),
      counts: Object.fromEntries(Object.entries(types).map(([k, v]) => [k, v.count])), meshTris: m.ni / 3, shoreline: (raw.shoreline || []).length, v: raw.v || 1,
    },
  };

  // ================================================================== rasterisation
  function rasterise() {
    const T = 1024;
    const cvs = new OffscreenCanvas(T, T);
    const g = cvs.getContext("2d", { willReadFrequently: true });
    const path = (rings, close) => {
      const p = new Path2D();
      for (const r of rings) {
        if (!r || r.length < 4) continue;
        p.moveTo(r[0], r[1]);
        for (let i = 2; i < r.length; i += 2) p.lineTo(r[i], r[i + 1]);
        if (close) p.closePath();
      }
      return p;
    };
    for (const f of landuse) f.path = path(f.rings, true);
    for (const f of water) f.path = path(f.rings, true);
    for (const l of wlines) l.path = path([l.r], false);
    for (const r of roads) r.path = path([r.r], false);
    for (const r of rails) r.path = path([r.r], false);
    for (const b of blds) b.path = path([b.r], true);
    const rw = rwys.map(r => {
      const dx = r.b[0] - r.a[0], dy = r.b[1] - r.a[1], L = Math.hypot(dx, dy) || 1, ux = dx / L, uy = dy / L;
      const rect = (ext, hw) => { const p = new Path2D(); const vx = -uy * hw, vy = ux * hw; const ax = r.a[0] - ux * ext, ay = r.a[1] - uy * ext, bx2 = r.b[0] + ux * ext, by2 = r.b[1] + uy * ext; p.moveTo(ax + vx, ay + vy); p.lineTo(bx2 + vx, by2 + vy); p.lineTo(bx2 - vx, by2 - vy); p.lineTo(ax - vx, ay - vy); p.closePath(); return p; };
      return { pave: rect(8, (r.w || 45) / 2 + 8), strip: rect(90, Math.max(75, (r.w || 45) / 2 + 60)), bb: bbOf([[r.a[0], r.a[1], r.b[0], r.b[1]]], 200) };
    });
    const tw = twys.map(t => { const r = new Float64Array(t.pts.flat()); return { w: t.w || 20, path: path([r], false), bb: bbOf([r], 60) }; });
    const ap = aprons.map(a => { const r = new Float64Array(a.flat()); return { path: path([r], true), bb: bbOf([r], 30) }; });
    const aeroP = aero.map(a => ({ path: path([a.rings[0]], true), bb: bbOf([a.rings[0]], 320) }));
    const fill = (rgb, p, rule) => { g.fillStyle = rgb; g.fill(p, rule); };
    const stroke = (rgb, p, w) => { g.strokeStyle = rgb; g.lineWidth = w; g.stroke(p); };
    for (let ty = 0; ty * T < NY; ty++) for (let tx = 0; tx * T < NX; tx++) {
      const x0 = D.x0 + tx * T * res, y1 = D.y1 - ty * T * res;
      const TB = { x0, y0: y1 - T * res, x1: x0 + T * res, y1 };
      const vis = bb => bb[0] < TB.x1 && bb[2] > TB.x0 && bb[1] < TB.y1 && bb[3] > TB.y0;
      // pass 1: land cover (B) + water (G) + blocked (R)
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalCompositeOperation = "source-over";
      g.fillStyle = "#000"; g.fillRect(0, 0, T, T);
      g.setTransform(1 / res, 0, 0, -1 / res, -x0 / res, y1 / res);
      g.lineCap = "round"; g.lineJoin = "round";
      for (const f of landuse) {
        const code = LC[f.kind] || (f.kind === "wetland" && /^(mud|tidalflat)$/.test(f.sub) ? MUD : 0);
        if (!code || !vis(f.bb)) continue;
        fill(`rgb(0,0,${(f.kind === "wetland" && /^(mud|tidalflat)$/.test(f.sub) ? MUD : code) * 16})`, f.path, "evenodd");
      }
      g.globalCompositeOperation = "lighter";
      for (const f of water) if (vis(f.bb)) fill("rgb(0,255,0)", f.path, "evenodd");
      for (const l of wlines) {
        if (l.tunnel || !vis(l.bb)) continue;
        if (l.kind === "pier" || l.kind === "breakwater" || l.kind === "groyne") continue;
        stroke("rgb(0,255,0)", l.path, l.w);
      }
      for (const f of landuse) if (f.kind === "pier" && vis(f.bb)) fill("rgb(255,0,0)", f.path, "evenodd");
      for (const l of wlines) if (l.kind === "pier" && vis(l.bb)) stroke("rgb(255,0,0)", l.path, l.w + 1);
      for (const r of rw) if (vis(r.bb)) { fill("rgb(110,0,0)", r.strip); fill("rgb(255,0,0)", r.pave); }
      for (const t of tw) if (vis(t.bb)) { stroke("rgb(110,0,0)", t.path, t.w + 44); stroke("rgb(255,0,0)", t.path, t.w + 8); }
      for (const a of ap) if (vis(a.bb)) { stroke("rgb(110,0,0)", a.path, 24); fill("rgb(255,0,0)", a.path); }
      for (const r of roads) if (vis(r.bb)) stroke("rgb(255,0,0)", r.path, r.w + 1.5);
      for (const r of rails) if (vis(r.bb)) stroke("rgb(255,0,0)", r.path, 5);
      for (const b of blds) if (vis(b.bb)) { fill("rgb(255,0,0)", b.path); stroke("rgb(255,0,0)", b.path, 3); }
      const w = Math.min(T, NX - tx * T), h = Math.min(T, NY - ty * T);
      let d = g.getImageData(0, 0, w, h).data;
      for (let j = 0; j < h; j++) {
        let o = ((ty * T + j) * NX + tx * T);
        for (let i = 0, q = j * w * 4; i < w; i++, q += 4, o++) {
          blk[o] = d[q];
          lc[o] = Math.min(15, Math.round(d[q + 2] / 16)) | (d[q + 1] > 127 ? 16 : 0);
        }
      }
      // pass 2: aerodrome band (R) + roads (G)
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalCompositeOperation = "source-over";
      g.fillStyle = "#000"; g.fillRect(0, 0, T, T);
      g.setTransform(1 / res, 0, 0, -1 / res, -x0 / res, y1 / res);
      g.globalCompositeOperation = "lighter";
      for (const a of aeroP) if (vis(a.bb)) stroke("rgb(255,0,0)", a.path, 600);
      for (const r of roads) if (!r.bridge && vis(r.bb)) stroke("rgb(0,255,0)", r.path, r.w + 2);
      d = g.getImageData(0, 0, w, h).data;
      for (let j = 0; j < h; j++) {
        let o = ((ty * T + j) * NX + tx * T);
        for (let i = 0, q = j * w * 4; i < w; i++, q += 4, o++) lc[o] |= (d[q] > 127 ? 32 : 0) | (d[q + 1] > 127 ? 64 : 0);
      }
    }
  }

  /** two-pass chamfer distance to water (2/3 weights -> half-pixel units, capped at 255) */
  function chamfer() {
    const d = new Uint8Array(NX * NY);
    for (let k = 0; k < d.length; k++) d[k] = lc[k] & 16 ? 0 : 255;
    for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
      const k = j * NX + i;
      let v = d[k];
      if (!v) continue;
      if (i > 0) v = Math.min(v, d[k - 1] + 2);
      if (j > 0) { v = Math.min(v, d[k - NX] + 2); if (i > 0) v = Math.min(v, d[k - NX - 1] + 3); if (i < NX - 1) v = Math.min(v, d[k - NX + 1] + 3); }
      d[k] = v > 255 ? 255 : v;
    }
    for (let j = NY - 1; j >= 0; j--) for (let i = NX - 1; i >= 0; i--) {
      const k = j * NX + i;
      let v = d[k];
      if (!v) continue;
      if (i < NX - 1) v = Math.min(v, d[k + 1] + 2);
      if (j < NY - 1) { v = Math.min(v, d[k + NX] + 2); if (i < NX - 1) v = Math.min(v, d[k + NX + 1] + 3); if (i > 0) v = Math.min(v, d[k + NX - 1] + 3); }
      d[k] = v > 255 ? 255 : v;
    }
    return d;
  }

  // ================================================================== shorelines -> rocks, walls
  function shoreLines() {
    const list = [];
    if (Array.isArray(raw.shoreline) && raw.shoreline.length) {
      for (const s of raw.shoreline) if (s.pts && s.pts.length >= 2) list.push({ kind: s.kind || "natural", w: s.w || 0, r: flat(s.pts), given: true });
    } else {
      // schema v1: water polygon outlines (sea + larger lakes), minus the clip-box border
      const B = raw.bbox ? [X(raw.bbox[1]), Y(raw.bbox[0]), X(raw.bbox[3]), Y(raw.bbox[2])] : null;
      const onBorder = (x, y) => B && (Math.abs(x - B[0]) < 260 || Math.abs(x - B[2]) < 260 || Math.abs(y - B[1]) < 260 || Math.abs(y - B[3]) < 260);
      for (const w of water) {
        if (w.kind === "river") continue;
        const area = Math.abs(ringArea(w.rings[0]));
        if (w.kind !== "sea" && area < 30000) continue;
        for (const r of w.rings) {
          let cur = [];
          const flush = () => { if (cur.length >= 4) list.push({ kind: "", w: 0, r: new Float64Array(cur) }); cur = []; };
          for (let i = 0; i <= r.length; i += 2) {
            const x = r[i % r.length], y = r[(i + 1) % r.length];
            if (onBorder(x, y)) { flush(); continue; }
            cur.push(x, y);
          }
          flush();
        }
      }
      for (const l of wlines) if (l.kind === "breakwater" || l.kind === "groyne") list.push({ kind: "breakwater", w: l.w, r: l.r });
    }
    return list;
  }

  function shores() {
    const lines = shoreLines();
    // orient (land on the left) and classify from the class map
    const segs = [];
    for (const s of lines) {
      const r = densifyM(s.r, 4);
      if (r.length < 4) continue;
      let L = 0, inZone = false;
      for (let i = 2; i < r.length; i += 2) { L += Math.hypot(r[i] - r[i - 2], r[i + 1] - r[i - 1]); if (inD(r[i], r[i + 1], 30)) inZone = true; }
      if (!inZone) continue;
      if (s.kind !== "breakwater") {
        let lw = 0, rwv = 0;
        for (let i = 2; i < r.length; i += 8) {
          const dx = r[i] - r[i - 2], dy = r[i + 1] - r[i - 1], l = Math.hypot(dx, dy) || 1;
          const nx = -dy / l, ny = dx / l;
          if (isWater(cell(r[i] + nx * 7, r[i + 1] + ny * 7))) lw++;
          if (isWater(cell(r[i] - nx * 7, r[i + 1] - ny * 7))) rwv++;
        }
        if (s.kind === "seawall" && lw === 0 && rwv === 0) { segs.push({ kind: "wallonly", r, L }); continue; }
        if (lw > rwv) reverseXY(r);
      }
      segs.push({ kind: s.kind, w: s.w, r, L, given: s.given });
    }
    // classify per 40 m piece (v1 has no kinds; v2 "natural" may still be an urban / airfield edge)
    const pieces = [];
    for (const s of segs) {
      if (s.kind === "breakwater" || s.kind === "seawall" || s.kind === "wallonly" || s.kind === "riprap" || s.kind === "beach") { pieces.push(s); continue; }
      const r = s.r;
      let cur = [r[0], r[1]], curK = null, acc = 0;
      const kindAt = i => {
        const dx = r[Math.min(i + 2, r.length - 2)] - r[Math.max(i - 2, 0)], dy = r[Math.min(i + 3, r.length - 1)] - r[Math.max(i - 1, 1)], l = Math.hypot(dx, dy) || 1;
        const px = r[i] - (dy / l) * 16, py = r[i + 1] + (dx / l) * 16; // 16 m inland
        const k = cell(px, py);
        if (k < 0) return "natural";
        const code = codeAt(k);
        if ((lc[k] & 32) || code === 9 || code === URBAN || blk[k] > 200) return "riprap";
        if (code === 6) return "beach";
        return "natural";
      };
      for (let i = 2; i < r.length; i += 2) {
        acc += Math.hypot(r[i] - r[i - 2], r[i + 1] - r[i - 1]);
        cur.push(r[i], r[i + 1]);
        if (acc >= 40 || i === r.length - 2) {
          const k = kindAt(i - Math.min(i, Math.floor(cur.length / 2) & ~1));
          if (curK === null) curK = k;
          if (k !== curK) {
            pieces.push({ kind: curK, r: new Float64Array(cur.slice(0, -2 * 0)), L: 0 });
            cur = cur.slice(-2 * Math.max(1, Math.floor(cur.length / 4))); curK = k;
          }
          acc = 0;
        }
      }
      if (cur.length >= 4) pieces.push({ kind: curK || "natural", r: new Float64Array(cur), L: 0 });
    }
    for (const p of pieces) { let L = 0; for (let i = 2; i < p.r.length; i += 2) L += Math.hypot(p.r[i] - p.r[i - 2], p.r[i + 1] - p.r[i - 1]); p.L = L; }
    // riprap density: spread the rock budget over all riprap in the zone
    let est = 0;
    for (const p of pieces) if (p.kind === "riprap") est += p.L * 9.5 / (1.15 * 1.15) * 0.86;
    for (const p of pieces) if (p.kind === "breakwater") est += p.L * ((p.w || 8) + 3) / 1.3;
    const f = Math.min(1.7, Math.max(1, Math.sqrt(est / (CAPS.rock * 0.8))));
    for (const p of pieces) {
      try {
        if (p.kind === "riprap") riprap(p.r, f);
        else if (p.kind === "breakwater") breakwater(p.r, p.w || 8, f);
        else if (p.kind === "seawall") { seawall(p.r); toeRocks(p.r); }
        else if (p.kind === "wallonly") seawall(p.r);
        else pebbles(p.r, p.kind === "beach");
      } catch { /* bad piece: skip */ }
    }
  }

  /** walks a polyline every `step` m: cb(x, y, ux, uy, s) with unit tangent; land is left (-uy, ux) */
  function walk(r, step, cb) {
    let s = 0, carry = 0;
    for (let i = 2; i < r.length; i += 2) {
      const ax = r[i - 2], ay = r[i - 1], dx = r[i] - ax, dy = r[i + 1] - ay, L = Math.hypot(dx, dy);
      if (L < 1e-6) continue;
      const ux = dx / L, uy = dy / L;
      let t = carry;
      for (; t < L; t += step) cb(ax + ux * t, ay + uy * t, ux, uy, s + t);
      carry = t - L; s += L;
    }
  }

  function riprap(r, f) {
    const g = 1.15 * f;
    walk(r, g, (x, y, ux, uy, s) => {
      const vx = -uy, vy = ux;
      const W = 4 + 6 * vnoise(s / 90, x * 0.001 + y * 0.0007, 11);
      for (let t = -1.4; t < W; t += g) {
        const R = rng(hash2(Math.round(x * 4), Math.round(y * 4), Math.round(t * 10) + 77) * 4294967296);
        if (R() < 0.13) continue;
        const js = (R() - 0.5) * g * 0.8, jt = (R() - 0.5) * g * 0.8;
        const px = x + ux * js + vx * (t + jt), py = y + uy * js + vy * (t + jt);
        if (!inD(px, py)) continue;
        const k = cell(px, py);
        if (k < 0 || blk[k] > 200) continue;
        if (t > 2 && (lc[k] & 16)) continue; // wrong side / narrow spit
        const q = Math.min(1, Math.max(0, (t + 1.4) / (W + 1.4)));
        let d = (2.0 - 1.1 * q) * (0.62 + 0.75 * R()) * Math.sqrt(f);
        d = Math.min(2.5, Math.max(0.6, d));
        const sz = d * 0.5 * (0.5 + 0.28 * R());
        const z = -0.32 + 0.5 * q - sz * 0.3 + (R() - 0.5) * 0.15;
        const wet = t < 0.4 ? 0.72 : 1;
        out.rock.add(px, py, z, R() * 6.283, d * 0.5 * (0.85 + 0.3 * R()), d * 0.5 * (0.75 + 0.3 * R()), sz, rockCol(ROCK, R()), wet * (0.9 + 0.2 * R()), pri(px, py));
      }
    });
  }
  function breakwater(r, w, f) {
    const g = 1.3 * f, hw = w / 2 + 1.2;
    walk(r, g, (x, y, ux, uy) => {
      const vx = -uy, vy = ux;
      for (let t = -hw; t <= hw; t += g) {
        const R = rng(hash2(Math.round(x * 4), Math.round(y * 4), Math.round(t * 10) + 91) * 4294967296);
        if (R() < 0.08) continue;
        const px = x + vx * t + (R() - 0.5) * g * 0.7, py = y + vy * t + (R() - 0.5) * g * 0.7;
        if (!inD(px, py)) continue;
        const e = Math.abs(t) / hw;
        const d = Math.min(2.5, Math.max(0.7, (1.3 + 1.0 * R()) * Math.sqrt(f)));
        const sz = d * 0.5 * (0.55 + 0.25 * R());
        out.rock.add(px, py, 0.9 * (1 - e * e) - 0.35 - sz * 0.25, R() * 6.283, d * 0.5, d * 0.5 * (0.8 + 0.3 * R()), sz, rockCol(ROCK, R()), (e > 0.85 ? 0.75 : 1) * (0.9 + 0.2 * R()), pri(px, py) - 500);
      }
    });
  }
  function toeRocks(r) {
    walk(r, 1.4, (x, y, ux, uy) => {
      const vx = -uy, vy = ux;
      for (let t = -3.2; t < -0.6; t += 1.3) {
        const R = rng(hash2(Math.round(x * 4), Math.round(y * 4), Math.round(t * 10) + 13) * 4294967296);
        if (R() < 0.35) continue;
        const px = x + vx * t + (R() - 0.5) * 0.8, py = y + vy * t + (R() - 0.5) * 0.8;
        if (!inD(px, py)) continue;
        const d = 0.7 + 0.9 * R();
        out.rock.add(px, py, -0.25 - d * 0.1, R() * 6.283, d * 0.5, d * 0.45, d * 0.3, rockCol(ROCK, R()), 0.75, pri(px, py));
      }
    });
  }
  function pebbles(r, beach) {
    walk(r, 1.6, (x, y, ux, uy, s) => {
      const vx = -uy, vy = ux;
      for (let t = -1; t < 3; t += 1.5) {
        const R = rng(hash2(Math.round(x * 4), Math.round(y * 4), Math.round(t * 10) + 5) * 4294967296);
        const big = R() < (beach ? 0.015 : 0.05);
        if (!big && (beach || R() > 0.4)) continue;
        const px = x + vx * t + (R() - 0.5) * 1.2, py = y + vy * t + (R() - 0.5) * 1.2;
        if (!inD(px, py)) continue;
        const k = cell(px, py);
        if (k < 0 || blk[k] > 200) continue;
        const d = big ? 0.8 + 0.8 * R() : 0.3 + 0.4 * R();
        out.rock.add(px, py, -0.12 - d * 0.12, R() * 6.283, d * 0.5, d * 0.42, d * 0.3, rockCol(big ? ROCK : PEBBLE, R()), t < 0 ? 0.8 : 1, pri(px, py) + 3000);
      }
    });
  }
  function seawall(r) {
    const h = 1.25, th = 0.6;
    for (let i = 2; i < r.length; i += 2) {
      const a = [r[i - 2], r[i - 1]], b = [r[i], r[i + 1]];
      const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
      if (L < 0.2 || !inD(a[0], a[1])) continue;
      const nx = (-dy / L) * th / 2, ny = (dx / L) * th / 2;
      const uv = [0, 0, L, 0, L, h, 0, h];
      mesh.quad([a[0] - nx, a[1] - ny, -0.4], [b[0] - nx, b[1] - ny, -0.4], [b[0] - nx, b[1] - ny, h], [a[0] - nx, a[1] - ny, h], C.wall, uv, 0);
      mesh.quad([a[0] + nx, a[1] + ny, -0.4], [b[0] + nx, b[1] + ny, -0.4], [b[0] + nx, b[1] + ny, h], [a[0] + nx, a[1] + ny, h], C.wall, uv, 0);
      mesh.quad([a[0] - nx, a[1] - ny, h], [b[0] - nx, b[1] - ny, h], [b[0] + nx, b[1] + ny, h], [a[0] + nx, a[1] + ny, h], C.wallTop, uv, 0);
    }
  }

  // ================================================================== vegetation
  function vegetation() {
    const step = 4;
    const ix0 = Math.ceil(D.x0 / step), ix1 = Math.floor(D.x1 / step), iy0 = Math.ceil(D.y0 / step), iy1 = Math.floor(D.y1 / step);
    for (let gy = iy0; gy <= iy1; gy++) for (let gx = ix0; gx <= ix1; gx++) {
      const cx = gx * step, cy = gy * step;
      const k = cell(cx, cy);
      if (k < 0) continue;
      const v = lc[k], code = v & 15, water = (v & 16) !== 0, band = (v & 32) !== 0;
      const hard = blk[k];
      if (water) {
        if (code !== 4 && code !== MUD) continue;
        const h = hash2(gx, gy, 31);
        const p = code === 4 ? 0.85 : 0.12;
        if (h > p) continue;
        const R = rng(h * 4294967296 + 1);
        const x = cx + (R() - 0.5) * step, y = cy + (R() - 0.5) * step;
        const r = code === 4 ? 1.7 + 1.6 * R() : 1.0 + 1.0 * R();
        const col = code === 4 ? MOUND[Math.floor(R() * MOUND.length)] : MUDC[Math.floor(R() * MUDC.length)];
        out.mound.add(x, y, -0.15, R() * 6.283, r, r * (0.8 + 0.3 * R()), code === 4 ? 0.45 + 0.4 * R() : 0.25, col, 0.9 + 0.2 * R(), pri(x, y));
        if (code === 4 && R() < 0.3) reeds(x + (R() - 0.5) * 2, y + (R() - 0.5) * 2, R, 0.2);
        continue;
      }
      if (hard > 60) continue;
      const dW = (dw[k] / 2) * res;
      const near = 1 - smooth(60, 260, dW);
      let p = 0, tree = 0;
      switch (code) {
        case 3: p = 0.42; break; // scrub
        case 4: p = 0.22; break; // wetland on land
        case 1: case 2: p = 0.04 + 0.26 * near; break;
        case 0: p = 0.025 + 0.24 * near; break;
        case 9: p = band ? 0.03 + 0.2 * near : 0.12 * near * near; break;
        case 11: p = 0.015 + 0.05 * near; break;
        case 6: p = 0.015; break;
        case 7: p = 0.03; break;
        case MUD: p = 0.02; break;
        case 5: p = 0.1; tree = 1; break;
        default: p = 0;
      }
      if (dW < (code === 4 ? 3 : 11)) p = 0;
      if (p > 0) {
        // clumpy: patches of scrub with bare grass in between
        const n = fbm(cx / 75, cy / 75, 3);
        p *= 2.1 * smooth(0.36, 0.72, n);
        const h = hash2(gx, gy, 17);
        if (h < p) {
          const R = rng(h * 4294967296 + 7);
          const x0 = cx + (R() - 0.5) * step, y0 = cy + (R() - 0.5) * step;
          const nb = 1 + Math.floor(R() * (code === 3 ? 4.5 : 3.2));
          const base = SHRUB[Math.floor(R() * SHRUB.length)];
          for (let b = 0; b < nb; b++) {
            const x = x0 + (R() - 0.5) * 2.6, y = y0 + (R() - 0.5) * 2.6;
            const kk = cell(x, y);
            if (kk < 0 || blk[kk] > 60 || (lc[kk] & 16)) continue;
            const r = (code === 3 ? 0.6 : 0.45) + R() * (code === 3 ? 1.0 : 0.8);
            const sz = r * (0.6 + 0.35 * R());
            out.shrub.add(x, y, sz * 0.45, R() * 6.283, r, r * (0.8 + 0.3 * R()), sz, base, 0.86 + 0.28 * R(), pri(x, y) + dW * 3);
          }
        }
      }
      // reeds along wet edges
      if (code === 4 && dW < 60) {
        const h = hash2(gx, gy, 23);
        if (h < 0.55) reeds(cx + (h - 0.25) * step, cy + (hash2(gx, gy, 29) - 0.5) * step, rng(h * 4294967296 + 3), 0);
      }
      // trees: woods on an 8 m lattice, never on runway strips
      if (tree && (gx & 1) === 0 && (gy & 1) === 0 && Math.hypot(cx, cy) < 4800 && dW > 6) {
        const h = hash2(gx, gy, 41);
        if (h < 0.62) addTree(cx + (hash2(gx, gy, 43) - 0.5) * 6, cy + (hash2(gx, gy, 47) - 0.5) * 6, rng(h * 4294967296 + 9), 0);
      }
    }
    // mapped single trees and tree rows
    for (const v of raw.vegetation || []) {
      try {
        if (v.kind === "tree" && v.p) { const x = X(v.p[1]), y = Y(v.p[0]); addTree(x, y, rng(hash2(Math.round(x), Math.round(y), 5) * 4294967296), -2000); }
        else if (v.kind === "tree_row" && v.pts) walk(densifyM(flat(v.pts), 4), 7.5, (x, y) => addTree(x, y, rng(hash2(Math.round(x), Math.round(y), 6) * 4294967296), -1500));
      } catch { /* skip */ }
    }
  }
  function addTree(x, y, R, priBias) {
    if (!inD(x, y)) return;
    const k = cell(x, y);
    if (k < 0 || blk[k] > 60 || (lc[k] & 16)) return;
    const H = 6 + 7 * R(), cr = 1.8 + 1.8 * R();
    out.tree.add(x, y, 0, R() * 6.283, cr / 0.38, cr / 0.38 * (0.85 + 0.3 * R()), H, TREE[Math.floor(R() * TREE.length)], 0.88 + 0.24 * R(), pri(x, y) + priBias);
  }
  function reeds(x, y, R, priBias) {
    if (!inD(x, y)) return;
    const n = 1 + Math.floor(R() * 3);
    for (let i = 0; i < n; i++) {
      const px = x + (R() - 0.5) * 2.2, py = y + (R() - 0.5) * 2.2;
      const h = 0.9 + 0.9 * R();
      out.reed.add(px, py, -0.1, R() * 6.283, 0.5 + 0.4 * R(), 0.5 + 0.4 * R(), h, REED[Math.floor(R() * REED.length)], 0.9 + 0.2 * R(), pri(px, py) + priBias);
    }
  }

  // ================================================================== fences
  function fences() {
    const list = [];
    if (Array.isArray(raw.fences)) {
      for (const f of raw.fences) if (f.pts && f.pts.length >= 2) list.push({ r: flat(f.pts), syn: !!f.syn });
    } else {
      for (const a of aero) list.push({ r: closeRing(a.rings[0]), syn: true });
    }
    let posts = 0;
    for (const f of list) {
      if (posts > CAPS.post) break;
      try { posts += fence(f); } catch { /* skip */ }
    }
  }
  function fence(f) {
    const r = densifyM(f.r, 3);
    const n = r.length / 2;
    if (n < 2) return 0;
    // sample every 3 m
    const P = [];
    walk(r, 3, (x, y, ux, uy) => P.push({ x, y, ux, uy }));
    P.push({ x: r[r.length - 2], y: r[r.length - 1], ux: P.length ? P[P.length - 1].ux : 1, uy: P.length ? P[P.length - 1].uy : 0 });
    // synthesised fences: keep them off the waterline (inland of the riprap band)
    if (f.syn) {
      const off = new Float64Array(P.length);
      for (let i = 0; i < P.length; i++) {
        const p = P[i];
        if (dWater(p.x, p.y) >= 13) continue;
        const nx = -p.uy, ny = p.ux;
        const sgn = dWater(p.x + nx * 6, p.y + ny * 6) >= dWater(p.x - nx * 6, p.y - ny * 6) ? 1 : -1;
        let m = 0;
        while (m < 32 && dWater(p.x + nx * sgn * m, p.y + ny * sgn * m) < 13) m += 2;
        off[i] = m < 32 ? m * sgn : NaN;
      }
      for (let i = 0; i < P.length; i++) {
        if (!Number.isFinite(off[i])) { P[i].bad = true; continue; }
        let s = 0, c = 0;
        for (let k = -2; k <= 2; k++) { const o = off[i + k]; if (Number.isFinite(o)) { s += o; c++; } }
        const o = c ? s / c : 0;
        P[i].x += -P[i].uy * o; P[i].y += P[i].ux * o;
      }
    }
    // classify samples: ok / road (gate) / blocked
    for (const p of P) {
      const k = cell(p.x, p.y);
      if (p.bad || k < 0 || !inD(p.x, p.y)) { p.s = 2; continue; }
      if (lc[k] & 16) p.s = 2;
      else if (lc[k] & 64) p.s = 1;
      else if (blk[k] > 200) p.s = 2;
      else p.s = 0;
    }
    let posts = 0;
    let u = 0;
    const H = 2.4;
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (i > 0) u += Math.hypot(p.x - P[i - 1].x, p.y - P[i - 1].y);
      if (p.s !== 0) continue;
      out.post.add(p.x, p.y, 0, Math.atan2(p.uy, p.ux), 0.07, 0.07, 2.75, C.post, 1, pri(p.x, p.y));
      posts++;
      const q = P[i + 1];
      if (q && q.s === 0 && Math.hypot(q.x - p.x, q.y - p.y) < 6) {
        const L = Math.hypot(q.x - p.x, q.y - p.y);
        mesh.quad([p.x, p.y, 0.04], [q.x, q.y, 0.04], [q.x, q.y, H], [p.x, p.y, H], C.chain, [u, 0.04, u + L, 0.04, u + L, H, u, H], 1);
        mesh.wire(p, q, H, 0.05, C.rail);
        // barbed wire on a slight outrigger (outside = right of travel for aerodrome rings: either is fine)
        const nx = p.uy * 0.12, ny = -p.ux * 0.12;
        for (let w = 1; w <= 3; w++) mesh.wire([p.x + nx * w, p.y + ny * w], [q.x + nx * w, q.y + ny * w], H + 0.13 * w, 0.022, C.wire);
      }
      // gate: a road gap of up to 16 m right after this post
      if (q && q.s === 1) {
        let j = i + 1;
        while (j < P.length && P[j].s === 1) j++;
        const e = P[j];
        if (e && e.s === 0) {
          const L = Math.hypot(e.x - p.x, e.y - p.y);
          if (L < 16) {
            out.post.add(p.x, p.y, 0, 0, 0.2, 0.2, 2.6, C.gatePost, 1, pri(p.x, p.y) - 100);
            out.post.add(e.x, e.y, 0, 0, 0.2, 0.2, 2.6, C.gatePost, 1, pri(e.x, e.y) - 100);
            mesh.quad([p.x, p.y, 0.1], [e.x, e.y, 0.1], [e.x, e.y, 2.2], [p.x, p.y, 2.2], C.chain, [0, 0.1, L, 0.1, L, 2.2, 0, 2.2], 1);
            mesh.wire(p, e, 2.2, 0.07, C.gate);
            mesh.wire(p, e, 0.12, 0.07, C.gate);
            mesh.wire(p, e, 1.15, 0.05, C.gate);
          }
        }
      }
    }
    return posts;
  }

  // ================================================================== geometry utils
  function densifyM(r, step) {
    const o = [r[0], r[1]];
    for (let i = 2; i < r.length; i += 2) {
      const ax = r[i - 2], ay = r[i - 1], bx2 = r[i], by2 = r[i + 1];
      const L = Math.hypot(bx2 - ax, by2 - ay);
      if (!Number.isFinite(L)) continue;
      const k = Math.max(1, Math.ceil(L / step));
      for (let s = 1; s <= k; s++) o.push(ax + (bx2 - ax) * s / k, ay + (by2 - ay) * s / k);
    }
    return new Float64Array(o);
  }
}

function closeRing(r) {
  const o = new Float64Array(r.length + 2);
  o.set(r); o[r.length] = r[0]; o[r.length + 1] = r[1];
  return o;
}
function reverseXY(r) {
  for (let i = 0, j = r.length - 2; i < j; i += 2, j -= 2) {
    const x = r[i], y = r[i + 1];
    r[i] = r[j]; r[i + 1] = r[j + 1]; r[j] = x; r[j + 1] = y;
  }
}
function ringArea(r) {
  let a = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += r[j] * r[i + 1] - r[i] * r[j + 1];
  return a / 2;
}
function inRing(x, y, r) {
  let c = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const ax = r[i], ay = r[i + 1], bx = r[j], by = r[j + 1];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) c = !c;
  }
  return c;
}
function roadW(rd) {
  const lanes = Math.min(8, Math.max(1, rd.lanes || 2));
  let w = lanes * 3.3 + (/^(motorway|trunk)$/.test(rd.cls) ? 2.2 : 0.8);
  if (rd.cls === "service") w = Math.min(w, 6);
  if (rd.cls === "pedestrian") w = 4;
  return w;
}
