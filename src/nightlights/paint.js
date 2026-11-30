// Night-lights tile painter (runs in the workers, CPU-rasterised). Paints one Web-Mercator imagery
// tile of "a city at night seen from above" from an OpenMapTiles vector tile, with NASA Black Marble
// used only as a smooth radiance field (B-spline resampled, never shown as pixels):
//   built-up   soft light carpet + round sparkle (unresolved lamps / windows) over residential /
//              commercial / industrial land, density x Black Marble radiance (also lights up towns
//              OSM maps poorly)
//   roads      lit lines whose width follows the real lit footprint; sub-pixel roads keep their
//              light flux (thinner, not dimmer per metre); strings of lamp pools + lamp heads once
//              lamps are a few pixels apart; x radiance (bright cores, dim rural roads)
//   areas      parking-lot / yard masts, floodlit sports grounds
//   buildings  lit windows along footprints + facade spill, storefront POIs
//   airports   apron floods + masts, runway edge / centre lights, green taxiway centre lines
// Radiance budget: every term is level-independent (a tile and its four children emit the same
// light over the same ground; what the data of a level lacks - minor streets below z12, buildings
// below z13 - is painted into the carpet instead), so tiles of different levels side by side never
// show seams. All light lives in alpha (colours stay "full"), which keeps that true under the HDR
// pipeline too (imagery colour is linearised there, alpha is not).
// Everything is composited additively ("lighter") on a transparent canvas, so the tile overlays the
// dimmed satellite ground. Glows live on a quarter-resolution canvas that is blurred; the tile is
// painted with a margin (inside the vector tile's 64-unit buffer) so nothing ends at tile edges.

/** vector tile zoom for imagery level L: one level up (OpenMapTiles is designed for 512 px tiles,
 *  one vector tile feeds 2x2 imagery tiles), except L12 which reads z12 itself - the first zoom
 *  with minor streets, so the fine street web appears one level (= one ring of distance) earlier
 *  instead of a smooth light carpet; L13 shares those z12 tiles. Deeper levels over-zoom z14. */
export const vzFor = L => (L === 12 ? 12 : Math.min(14, Math.max(0, L - 1)));

export const WANTED = {
  water: [],
  transportation: ["class", "brunnel"],
  building: [],
  landuse: ["class"],
  aeroway: ["class"],
  poi: ["class"],
};

const EARTH_C = 40075016.686;
const D2R = Math.PI / 180;

// ------------------------------------------------------------------------------------ palette
const COL = {
  sodium: [255, 128, 26],
  sodiumWarm: [255, 158, 58],
  warm: [255, 186, 112],
  ledN: [250, 240, 220],
  ledC: [222, 232, 255],
  metal: [204, 224, 255],
  flood: [255, 214, 158],
  white: [255, 250, 238],
  green: [70, 255, 150],
  window: [255, 196, 128],
  windowCool: [205, 222, 255],
};
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.max(0, Math.min(1, a)).toFixed(4)})`;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// lit width (m), flux intensity, lamp spacing (m), tone: 0 highway, 1 arterial, 2 street
const ROAD = {
  motorway: { w: 30, I: 0.95, lamp: 44, tone: 0 },
  trunk: { w: 26, I: 0.9, lamp: 40, tone: 0 },
  primary: { w: 21, I: 0.8, lamp: 34, tone: 1 },
  secondary: { w: 18, I: 0.62, lamp: 32, tone: 1 },
  tertiary: { w: 15, I: 0.4, lamp: 30, tone: 2 },
  busway: { w: 12, I: 0.4, lamp: 30, tone: 1 },
  minor: { w: 11, I: 0.24, lamp: 27, tone: 2 },
  service: { w: 7, I: 0.14, lamp: 25, tone: 2 },
};
const ROAD_ORDER = ["service", "minor", "busway", "tertiary", "secondary", "primary", "trunk", "motorway"];

// landuse classes -> light group
const AREA = {
  residential: "res", commercial: "com", retail: "com", industrial: "ind", railway: "rail",
  university: "inst", college: "inst", school: "inst", hospital: "inst",
  stadium: "stadium", pitch: "pitch", garages: "ind", bus_station: "com",
};
const POI_SKIP = new Set(["park", "cemetery", "playground", "garden", "pitch", "golf", "campsite", "drinking_water", "toilets", "bench", "information", "waste_basket", "monument", "castle", "memorial", "railway", "bus", "entrance", "swimming", "zoo", "aerialway"]);

// ------------------------------------------------------------------------------------ prepare
/** decoded MVT -> compact, paint-ready structure (bboxes for culling, Path2D caches) */
export function prepare(dec, z, x, y) {
  const ext = dec.transportation?.extent || dec.landuse?.extent || dec.building?.extent || 4096;
  const P = { z, x, y, ext, roads: {}, areas: {}, water: [], buildings: [], pois: [], aprons: [], runways: [], taxiways: [], cache: new Map(), n: 0 };
  const box = g => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (let i = 0; i < g.length; i += 2) { const a = g[i], b = g[i + 1]; if (a < x0) x0 = a; if (a > x1) x1 = a; if (b < y0) y0 = b; if (b > y1) y1 = b; } return [x0, y0, x1, y1]; };
  const boxAll = rings => { const r = [1e9, 1e9, -1e9, -1e9]; for (const g of rings) { const b = box(g); r[0] = Math.min(r[0], b[0]); r[1] = Math.min(r[1], b[1]); r[2] = Math.max(r[2], b[2]); r[3] = Math.max(r[3], b[3]); } return r; };
  const zn = 1 << z;
  for (const f of dec.transportation?.features || []) {
    if (f.type !== 2) continue;
    const c = f.props.class;
    if (!ROAD[c] || f.props.brunnel === "tunnel") continue;
    const list = (P.roads[c] ||= []);
    for (const g of f.geom) {
      // neighbourhood-scale (~1 km) noise at the street's first vertex: whole districts share one
      // lamp technology (sodium / LED), like real re-lamping programmes
      const lon = ((x + g[0] / ext) / zn) * 360 - 180;
      const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + g[1] / ext)) / zn))) / D2R;
      list.push({ g, b: box(g), n: vnoise(lon, lat, 0.012) });
    }
    P.n++;
  }
  for (const f of dec.water?.features || []) if (f.type === 3) P.water.push({ rings: f.geom, b: boxAll(f.geom) });
  for (const f of dec.landuse?.features || []) {
    if (f.type !== 3) continue;
    const grp = AREA[f.props.class];
    if (!grp) continue;
    const b = boxAll(f.geom);
    // sports pitches: only some are floodlit tonight (stable per pitch)
    if (grp === "pitch" && hash2(b[0] + x * 7919, b[1] + y * 104729) > 0.3) continue;
    (P.areas[grp] ||= []).push({ rings: f.geom, b });
    P.n++;
  }
  for (const f of dec.building?.features || []) {
    if (f.type !== 3) continue;
    for (const g of f.geom) {
      if (g.length < 8) continue;
      P.buildings.push({ g, b: box(g), seed: hash2(g[0] + x * 4096, g[1] + y * 4096) });
    }
    P.n++;
  }
  for (const f of dec.poi?.features || []) {
    if (f.type !== 1 || POI_SKIP.has(f.props.class)) continue;
    const g = f.geom[0];
    if (g) P.pois.push(g[0], g[1]);
  }
  for (const f of dec.aeroway?.features || []) {
    const c = f.props.class;
    if (f.type === 3 && c === "apron") { P.aprons.push({ rings: f.geom, b: boxAll(f.geom) }); P.n++; }
    else if (f.type === 2 && c === "runway") { for (const g of f.geom) P.runways.push({ g, b: box(g) }); P.n++; }
    else if (f.type === 2 && c === "taxiway") { for (const g of f.geom) P.taxiways.push({ g, b: box(g) }); P.n++; }
  }
  P.n += P.pois.length / 2;
  return P;
}

// ------------------------------------------------------------------------------------ noise
function hash2(x, y) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
/** smooth value noise on a lon/lat grid (cell = deg), 0..1 */
function vnoise(lon, lat, deg) {
  const fx = lon / deg, fy = lat / deg, ix = Math.floor(fx), iy = Math.floor(fy);
  const tx = fx - ix, ty = fy - iy, sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
  const a = hash2(ix, iy), b = hash2(ix + 1, iy), c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

// ------------------------------------------------------------------------------------ sprites
const sprites = new Map();
/** soft radial glow sprite (hard = bright point core + halo), cached */
function sprite(col, hard = 0) {
  const key = col.join(",") + "|" + hard;
  let s = sprites.get(key);
  if (s) return s;
  const N = 64;
  s = new OffscreenCanvas(N, N); // CPU-backed: drawn onto CPU canvases (a GPU one would read back per draw)
  const g = s.getContext("2d", { willReadFrequently: true });
  const gr = g.createRadialGradient(N / 2, N / 2, 0, N / 2, N / 2, N / 2);
  if (hard) {
    gr.addColorStop(0, rgba(mix(col, [255, 255, 255], 0.55), 1));
    gr.addColorStop(0.12, rgba(col, 0.85));
    gr.addColorStop(0.3, rgba(col, 0.24));
    gr.addColorStop(0.6, rgba(col, 0.06));
  } else {
    gr.addColorStop(0, rgba(col, 1));
    gr.addColorStop(0.25, rgba(col, 0.55));
    gr.addColorStop(0.55, rgba(col, 0.16));
    gr.addColorStop(0.8, rgba(col, 0.04));
  }
  gr.addColorStop(1, rgba(col, 0));
  g.fillStyle = gr;
  g.fillRect(0, 0, N, N);
  sprites.set(key, s);
  return s;
}

/** the sprite pre-scaled to a diameter (px, rounded to 0.5): drawn unscaled at integer positions,
 *  which is several times cheaper on a CPU canvas than scaling per draw */
const sized = new Map();
function spriteAt(col, hard, D) {
  const Dq = Math.max(1, Math.round(D * 2) / 2);
  const key = col.join(",") + "|" + hard + "|" + Dq;
  let s = sized.get(key);
  if (s) return s;
  const N = Math.ceil(Dq);
  s = new OffscreenCanvas(N, N);
  const g = s.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
  g.drawImage(sprite(col, hard), (N - Dq) / 2, (N - Dq) / 2, Dq, Dq);
  s.half = N / 2;
  if (sized.size > 400) sized.clear();
  sized.set(key, s);
  return s;
}

/** sparkle tile: unresolved lamps / windows, warm and cool, varied brightness; .mean = its mean
 *  emitted radiance (luminance x alpha per texel) so the budget can be met exactly */
const grainTiles = new Map();
function grain(d) {
  let t = grainTiles.get(d);
  if (t) return t;
  const N = 128 * d;
  t = new OffscreenCanvas(N, N);
  const g = t.getContext("2d", { willReadFrequently: true });
  let s = 1234567 + d;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  // round, soft-edged lamps (never squares: a tile seen magnified while its children load shows
  // soft dots, not blocks)
  for (let i = 0; i < 1100; i++) {
    const c = rnd() < 0.86 ? mix(COL.warm, COL.sodiumWarm, rnd()) : mix(COL.ledN, COL.warm, rnd() * 0.5);
    const a = 0.35 + 0.65 * rnd() * rnd();
    const r = (rnd() < 0.8 ? 0.75 : 1.1) * d;
    const X0 = rnd() * N, Y0 = rnd() * N, R = r * 1.6;
    for (const X of [X0 - N, X0, X0 + N]) for (const Y of [Y0 - N, Y0, Y0 + N]) {
      if (X + R < 0 || Y + R < 0 || X - R > N || Y - R > N) continue; // wrap: the pattern tiles seamlessly
      const gr = g.createRadialGradient(X, Y, 0, X, Y, R);
      gr.addColorStop(0, rgba(c, a));
      gr.addColorStop(0.45, rgba(c, a * 0.6));
      gr.addColorStop(1, rgba(c, 0));
      g.fillStyle = gr;
      g.fillRect(X - R, Y - R, 2 * R, 2 * R);
    }
  }
  const px = g.getImageData(0, 0, N, N).data;
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += ((0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255) * (px[i + 3] / 255);
  t.mean = sum / (N * N);
  grainTiles.set(d, t);
  return t;
}

// ------------------------------------------------------------------------------------ paths
/** Path2D (vector tile units) of a list of rings; cached on the prepared tile unless culled */
function pathOf(P, key, items, closed, cull, tol = 0) {
  const keep = !cull || cull.keep;
  if (keep) { const c = P.cache.get(key); if (c !== undefined) return c; }
  const p = new Path2D();
  const t2 = tol * tol;
  let n = 0;
  for (const it of items) {
    if (cull && (it.b[2] < cull[0] || it.b[0] > cull[2] || it.b[3] < cull[1] || it.b[1] > cull[3])) continue;
    const rings = it.rings || [it.g];
    for (const g of rings) {
      const N = g.length;
      if (N < 4) continue;
      let lx = g[0], ly = g[1];
      p.moveTo(lx, ly);
      // radial-distance simplification: drop vertices closer than `tol` to the last kept one
      // (vector tiles carry far more vertices than the painted texels can show)
      for (let i = 2; i < N; i += 2) {
        const X = g[i], Y = g[i + 1];
        if (i < N - 2 && (X - lx) * (X - lx) + (Y - ly) * (Y - ly) < t2) continue;
        p.lineTo(X, Y); lx = X; ly = Y;
      }
      if (closed) p.closePath();
      n++;
    }
  }
  const out = n ? p : null;
  if (keep) P.cache.set(key, out);
  return out;
}

// ------------------------------------------------------------------------------------ canvases
// CPU-rasterised canvases (willReadFrequently): a GPU-accelerated worker canvas shares Chrome's GPU
// process with the WebGL globe, and tile rasterisation there stalls the 3D frame rate.
const CV = {};
function cv(name, w) {
  let c = CV[name];
  if (!c || c.width !== w) { c = CV[name] = new OffscreenCanvas(w, w); c.ctx = c.getContext("2d", { willReadFrequently: true }); }
  const x = c.ctx;
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.globalCompositeOperation = "source-over"; x.globalAlpha = 1; x.filter = "none";
  x.clearRect(0, 0, w, w);
  x.globalCompositeOperation = "lighter";
  x.lineJoin = "round"; x.lineCap = "round";
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = "low"; // bilinear (fast on the CPU)
  return x;
}

/** Black Marble radiance (n x n field, 0..1) as alpha masks at glow resolution: r = radiance,
 *  f = 0.28 + 0.72 r (roads: dim in the dark countryside, full in lit cities) */
function masks(field, n) {
  const mk = (name, fn) => {
    const x = cv(name, n);
    const img = x.createImageData(n, n), dd = img.data;
    for (let i = 0, j = 0; j < dd.length; i++, j += 4) {
      dd[j] = 255; dd[j + 1] = 255; dd[j + 2] = 255;
      dd[j + 3] = 255 * fn(field ? field[i] : 0.45);
    }
    x.putImageData(img, 0, 0);
    return x.canvas;
  };
  // r with a little extra contrast: faint rural glow stays dark, lit cities carry the light
  return { r: mk("mr", v => v * Math.sqrt(v)), f: mk("mf", v => 0.28 + 0.72 * v) };
}

// vector zoom at which each road class appears in OpenMapTiles, and the mean radiance it adds per
// unit of lit built-up land (calibrated on London / Delhi so tiles of neighbouring levels match):
// while a class is missing from the data its share is painted into the built-up carpet instead.
const CLASS_Z = { motorway: 4, trunk: 5, primary: 7, secondary: 9, tertiary: 11, minor: 12, service: 13 };
const CLASS_EQ = { motorway: 0, trunk: 0, primary: 0.004, secondary: 0.006, tertiary: 0.008, minor: 0.055, service: 0.006 };
const CARPET = 0.012;
const BLD_EQ = 0.012; // lit windows' share while buildings are missing from the data (< z13) // built-up radiance always present (porch / window / yard lights, ground bounce)

// ------------------------------------------------------------------------------------ paint
/**
 * Paints imagery tile (x, y, L) of S x S texels from prepared vector tile P (zoom P.z <= L).
 * opts.field: Black Marble radiance (Float32Array (W/4)^2, see worker) or null.
 * Returns { data: Uint8ClampedArray (straight alpha) | null when nothing is lit }.
 *
 * Radiance budget: every area-filling term is level-independent (a tile and its children carry the
 * same mean light over the same ground), only the structure gets finer - so tiles of different
 * levels side by side never show seams.
 */
export function paintTile(P, x, y, L, S, opts = {}) {
  const k = L - P.z;
  const n = 1 << k;
  const sx = x - P.x * n, sy = y - P.y * n; // sub-tile inside the vector tile
  const M = S / 32; // painted margin (px) = the vector tile's 64-unit buffer at k = 1
  const W = S + 2 * M, Q = W / 4;
  const scale = (S * n) / P.ext; // px per tile unit
  const ox = M - sx * S, oy = M - sy * S;
  const yc = (y + 0.5) / (1 << L);
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * yc))) / D2R;
  const lon = ((x + 0.5) / (1 << L)) * 360 - 180;
  const m = (EARTH_C * Math.cos(lat * D2R)) / ((1 << L) * S); // ground metres per texel
  const mu = 1 / scale; // tile units per px
  const px = meters => meters / m;
  const U = v => v * mu; // px -> tile units (widths / dashes under the tile transform)
  // only geometry near this sub-tile is turned into paths (strokes off-canvas still cost on the
  // CPU); paths are cached per sub-tile while a vector tile feeds few imagery tiles (k <= 1)
  const cull = [(-ox - 2 * M) / scale, (-oy - 2 * M) / scale, (W - ox + 2 * M) / scale, (W - oy + 2 * M) / scale];
  cull.keep = k <= 1;
  const ck = `|${k}:${sx},${sy}`;
  const T = { scale, ox, oy, m, W, gx: x * S - M, gy: y * S - M };
  const d = S / 256; // texel density (1 = 256 px tiles)
  const Lf = L + Math.log2(d); // effective level (texel size) for structure decisions
  const vz = P.z;
  const q = opts.q ?? 2;
  const skip = opts.skip || "";
  const hasField = !!opts.field;

  const c = cv("C", W), g = cv("G", Q);
  const setT = cx => cx.setTransform(scale, 0, 0, scale, ox, oy);
  const setQ = cx => cx.setTransform(scale / 4, 0, 0, scale / 4, ox / 4, oy / 4);
  const MK = masks(opts.field, Q);
  let drew = false;

  // regional light technology mix: sodium orange vs white LED, varying smoothly (~150 km)
  const led = 0.05 + 0.6 * vnoise(lon, lat, 1.4); // mostly warm: sodium still dominates the look
  const tones = [ // [sodium, LED] per tone class
    [COL.sodium, COL.ledC],
    [COL.sodiumWarm, COL.ledN],
    [mix(COL.warm, COL.sodiumWarm, 0.5), mix(COL.ledN, COL.warm, 0.25)],
  ];

  // ---- 1. built-up light: smooth carpet + sparkle, x land weight, x Black Marble radiance.
  // Land weight (quarter res, blurred): mapped residential / commercial / industrial land 1, the
  // rest 0.3 (villages and towns OSM has no land use for still glow where Black Marble says so).
  let extra = 0;
  for (const cls in CLASS_Z) if (vz < CLASS_Z[cls]) extra += CLASS_EQ[cls];
  // lit windows / storefronts (close zooms) take their share out of the carpet they resolve
  // lit windows: drawn (flux-conserving) wherever the data has buildings (z13+); below that their
  // light is part of the carpet, like a missing road class
  const wK = P.buildings.length && q >= 1 ? 1 : 0;
  if (vz < 13) extra += BLD_EQ;
  const poiK = P.pois.length ? smooth(2.5 * d, 5 * d, px(10)) : 0;
  const budget = Math.max(0.006, CARPET + extra - 0.003 * poiK); // mean radiance at radiance 1 on built-up land
  if (!skip.includes("a")) {
    const bu = cv("BU", Q);
    bu.globalCompositeOperation = "source-over";
    bu.fillStyle = rgba(mix(COL.warm, COL.sodiumWarm, 0.4), 0.15);
    bu.fillRect(0, 0, Q, Q);
    setQ(bu);
    for (const [grp, col] of [["res", mix(COL.warm, COL.sodiumWarm, 0.45 * (1 - led))], ["ind", COL.metal], ["com", mix(COL.ledN, COL.warm, 0.4)]]) {
      if (!P.areas[grp]) continue;
      const path = pathOf(P, "a:" + grp + ck, P.areas[grp], true, cull);
      if (path) { bu.fillStyle = rgba(col, 1); bu.fill(path, "nonzero"); }
    }
    // no carpet over water (Black Marble's 500 m glow spills over rivers and coasts)
    if (P.water.length) {
      const wp = pathOf(P, "water" + ck, P.water, true, cull);
      if (wp) { bu.globalCompositeOperation = "destination-out"; bu.fillStyle = "#fff"; bu.fill(wp, "nonzero"); bu.globalCompositeOperation = "source-over"; }
    }
    // soften the land edges (blur at quarter res = cheap)
    const bl = cv("BL", Q);
    bl.globalCompositeOperation = "source-over";
    bl.filter = "blur(1.5px)";
    bl.drawImage(bu.canvas, 0, 0);
    bl.filter = "none";
    const spark = hasField && q >= 1 ? 0.5 * (1 - smooth(13, 15, Lf)) : 0;
    const a = cv("A", W);
    if (spark > 0) {
      // sparkle: discrete lamps carrying their share of the budget, on built-up land only
      const gr = grain(d);
      const pat = a.createPattern(gr, "repeat");
      const per = 128 * d;
      pat.setTransform(new DOMMatrix([1, 0, 0, 1, -(((T.gx % per) + per) % per), -(((T.gy % per) + per) % per)]));
      a.fillStyle = pat;
      a.globalAlpha = Math.min(1, (spark * budget) / gr.mean);
      a.fillRect(0, 0, W, W);
      a.globalAlpha = 1;
      a.globalCompositeOperation = "destination-in";
      a.drawImage(bl.canvas, 0, 0, W, W);
      a.globalCompositeOperation = "lighter";
    }
    // smooth carpet: the rest of the budget (colour from the land use; ~0.75 = palette luminance)
    a.globalAlpha = Math.min(1, ((1 - spark) * budget) / 0.75);
    a.drawImage(bl.canvas, 0, 0, W, W);
    a.globalAlpha = 1;
    a.globalCompositeOperation = "destination-in";
    a.drawImage(MK.r, 0, 0, W, W);
    c.drawImage(a.canvas, 0, 0);
    drew = true;
  }

  // ---- 2. roads: crisp, flux-conserving (sub-pixel roads keep their light), radiance-modulated
  const roadPaths = [];
  for (const cls of skip.includes("r") ? [] : ROAD_ORDER) {
    const items = P.roads[cls];
    if (!items) continue;
    for (const isLed of [0, 1]) {
      const key = `r:${cls}:${isLed}:${led.toFixed(2)}${ck}`;
      let path = cull.keep ? P.cache.get(key) : undefined;
      if (path === undefined) path = pathOf(P, key, items.filter(it => (it.n < led) === !!isLed), false, cull, 0.7 * mu);
      if (path) roadPaths.push([cls, path, isLed]);
    }
  }
  if (roadPaths.length) {
    const a = cv("A", W);
    setT(a); setQ(g);
    const minW = 0.85 * d; // thinnest line (texels) ~ one screen pixel
    for (const [cls, path, isLed] of roadPaths) {
      const R = ROAD[cls];
      const tone = tones[R.tone][isLed];
      const wpx = px(R.w), lampPx = px(R.lamp);
      const lamps = q >= 1 && !skip.includes("l") ? smooth(6 * d, 11 * d, lampPx) : 0;
      // white LEDs look brighter than sodium at the same alpha: match their luminous flux
      const coreA = R.I * Math.min(1, wpx / minW) * (1 - 0.3 * lamps) * (isLed ? 0.72 : 1);
      if (wpx > 3 * d) {
        // wide road: lit carriageway, brighter along the middle
        a.strokeStyle = rgba(tone, coreA * 0.55); a.lineWidth = U(wpx); a.stroke(path);
        a.strokeStyle = rgba(mix(tone, COL.white, 0.12), coreA * 0.45); a.lineWidth = U(wpx * 0.5); a.stroke(path);
      } else {
        a.strokeStyle = rgba(tone, coreA);
        a.lineWidth = U(Math.max(wpx, minW));
        a.lineJoin = "bevel"; a.lineCap = "butt"; // thin: joins are invisible, round ones cost
        a.stroke(path);
        a.lineJoin = "round"; a.lineCap = "round";
      }
      if (lamps > 0) {
        // lamp pools on the road and the bright lamp heads, one every R.lamp metres
        a.setLineDash([U(0.01), U(lampPx)]);
        a.strokeStyle = rgba(tone, 0.42 * R.I * lamps);
        a.lineWidth = U(Math.min(Math.max(wpx * 1.1, 3 * d), px(20)));
        a.stroke(path);
        a.strokeStyle = rgba(mix(tone, COL.white, 0.4), 0.9 * lamps);
        a.lineWidth = U(Math.max(1.3 * d, px(2.2)));
        a.stroke(path);
        a.setLineDash([]);
      }
      // bloom: a soft halo carrying a fixed share of the road's light (level-independent)
      const gw = Math.max(wpx * 2.4, 3 * d);
      g.strokeStyle = rgba(tone, R.I * 0.07 * Math.min(1, wpx / minW) * Math.min(1, (wpx / gw) * 2.4));
      g.lineWidth = U(gw);
      g.lineJoin = "bevel"; g.lineCap = "butt"; // blurred afterwards anyway
      g.stroke(path);
    }
    a.setTransform(1, 0, 0, 1, 0, 0);
    a.globalCompositeOperation = "destination-in";
    a.drawImage(MK.f, 0, 0, W, W);
    c.drawImage(a.canvas, 0, 0);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = "destination-in";
    g.drawImage(MK.f, 0, 0);
    g.globalCompositeOperation = "lighter";
    drew = true;
  }

  // ---- 3. unmodulated lights: floodlit grounds, airports, buildings, storefronts
  setT(c); setQ(g);
  for (const grp of ["stadium", "pitch"]) {
    if (!P.areas[grp]) continue;
    const path = pathOf(P, "a:" + grp + ck, P.areas[grp], true, cull);
    if (!path) continue;
    const col = grp === "stadium" ? COL.white : COL.ledC;
    c.fillStyle = rgba(col, grp === "stadium" ? 0.2 : 0.24); c.fill(path);
    g.fillStyle = rgba(col, 0.06); g.fill(path);
    drew = true;
  }
  const mastPx = px(46);
  if (mastPx >= 9 * d && q >= 1 && !skip.includes("m")) {
    for (const [grp, col, I] of [["com", COL.flood, 0.3], ["ind", COL.metal, 0.34]]) {
      if (!P.areas[grp]) continue;
      const path = pathOf(P, "a:" + grp + ck, P.areas[grp], true, cull);
      if (path) { masts(c, path, col, I * smooth(9 * d, 24 * d, mastPx), 46, T, d); drew = true; }
    }
  }
  if (P.aprons.length) {
    const path = pathOf(P, "apron" + ck, P.aprons, true, cull);
    if (path) {
      c.fillStyle = rgba(COL.flood, 0.3); c.fill(path);
      g.fillStyle = rgba(COL.flood, 0.12); g.fill(path);
      if (px(80) >= 8 * d) masts(c, path, COL.flood, 0.8 * smooth(8 * d, 14 * d, px(80)), 80, T, d);
      drew = true;
    }
  }
  if (P.runways.length) {
    const path = pathOf(P, "rwy" + ck, P.runways, false, cull);
    if (path) {
      const edge = smooth(5 * d, 9 * d, px(60)); // edge lights resolvable
      const wr = px(45);
      c.strokeStyle = rgba(COL.white, (0.16 * (1 - edge) + 0.03) * Math.min(1, wr / d));
      c.lineWidth = U(Math.max(wr, d));
      c.lineCap = "butt"; c.stroke(path); c.lineCap = "round";
      if (edge > 0) runwayLights(c, P.runways, cull, T, edge, d);
      drew = true;
    }
  }
  if (P.taxiways.length) {
    const path = pathOf(P, "twy" + ck, P.taxiways, false, cull);
    if (path) {
      const dots = smooth(5 * d, 9 * d, px(30));
      const wt = px(6);
      c.strokeStyle = rgba(COL.green, (0.12 * (1 - dots) + 0.03) * Math.min(1, wt / (0.85 * d)));
      c.lineWidth = U(Math.max(wt, 0.85 * d));
      c.stroke(path);
      if (dots > 0) {
        c.setLineDash([U(0.01), U(px(30))]);
        c.strokeStyle = rgba(COL.green, 0.9 * dots);
        c.lineWidth = U(Math.max(1.3 * d, px(2.2)));
        c.stroke(path);
        c.setLineDash([]);
      }
      drew = true;
    }
  }
  if (P.buildings.length && !skip.includes("b") && q >= 1) {
    if (wK > 0) {
      const bpath = pathOf(P, "bld" + ck, P.buildings, true, cull);
      windows(P, c, cull, ck, mu, px, wK, d);
      if (bpath) {
        const sw = Math.max(1.5 * d, px(4)); // facade light spill around the footprints
        c.strokeStyle = rgba(COL.warm, 0.05 * wK * Math.min(1, px(4) / sw));
        c.lineWidth = U(sw);
        c.stroke(bpath);
      }
      drew = true;
    }
  }
  if (poiK > 0 && !skip.includes("p")) {
    const k2 = poiK;
    const r = Math.max(2.5 * d, px(9));
    const spr = spriteAt(COL.flood, 1, 2 * r), h = spr.half;
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 0.4 * k2;
    const a = P.pois;
    for (let i = 0; i < a.length; i += 2) {
      const X = a[i] * scale + ox, Y = a[i + 1] * scale + oy;
      if (X < -r || Y < -r || X > W + r || Y > W + r) continue;
      c.drawImage(spr, Math.round(X - h), Math.round(Y - h));
    }
    c.restore(); setT(c);
    drew = true;
  }

  if (!drew) return { data: null };

  // ---- 4. glow: blur at quarter res (cheap on the CPU), upscale smoothly (stays inside the margin)
  const gb = cv("GB", Q);
  gb.globalCompositeOperation = "source-over";
  gb.filter = "blur(1.2px)";
  gb.drawImage(g.canvas, 0, 0);
  gb.filter = "none";
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.drawImage(gb.canvas, 0, 0, W, W);
  c.restore();
  return { data: c.getImageData(M, M, S, S).data };
}

/** light masts on a world-anchored grid (spacing in metres), clipped to `path` (tile units, drawn
 *  under the current tile transform) */
function masts(c, path, col, I, spacingM, T, d) {
  const sp = spacingM / T.m;
  if (sp < 4 * d || I <= 0) return;
  c.save();
  c.clip(path, "nonzero");
  c.setTransform(1, 0, 0, 1, 0, 0);
  const r = Math.max(2.2 * d, sp * 0.3);
  const spr = spriteAt(col, 1, 2 * r), h = spr.half;
  // grid anchored to global level-pixel coordinates (continues across tiles)
  const x0 = -(((T.gx % sp) + sp) % sp), y0 = -(((T.gy % sp) + sp) % sp);
  c.globalAlpha = I;
  for (let Y = y0 - sp; Y < T.W + sp; Y += sp) {
    const ky = Math.round((T.gy + Y) / sp);
    for (let X = x0 - sp; X < T.W + sp; X += sp) {
      const kx = Math.round((T.gx + X) / sp);
      const h = hash2(kx, ky + 77);
      if (h < 0.3) continue;
      const jx = (hash2(kx + 5, ky) - 0.5) * sp * 0.35, jy = (h - 0.5) * sp * 0.35;
      c.drawImage(spr, Math.round(X + jx - h), Math.round(Y + jy - h));
    }
  }
  c.restore();
}

/** runway edge lights (white, 60 m) and centre-line lights (15 m) from runway centre lines */
function runwayLights(c, rwys, cull, T, k, d) {
  const { scale, ox, oy, m, W } = T;
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  const half = 22.5 / m;
  const edgeSp = 60 / m, clSp = 15 / m;
  const rDot = Math.max(1.3 * d, 2.2 / m);
  const spr = sprite(COL.white, 1);
  const s4 = spriteAt(COL.white, 1, rDot * 4), s3 = spriteAt(COL.white, 1, rDot * 3);
  void spr;
  for (const r of rwys) {
    if (cull && (r.b[2] < cull[0] || r.b[0] > cull[2] || r.b[3] < cull[1] || r.b[1] > cull[3])) continue;
    const g = r.g;
    for (let i = 0; i + 3 < g.length; i += 2) {
      const x0 = g[i] * scale + ox, y0 = g[i + 1] * scale + oy, x1 = g[i + 2] * scale + ox, y1 = g[i + 3] * scale + oy;
      const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
      if (len < 1) continue;
      if (Math.max(x0, x1) + half < 0 || Math.min(x0, x1) - half > W || Math.max(y0, y1) + half < 0 || Math.min(y0, y1) - half > W) continue;
      const ux = dx / len, uy = dy / len, nx = -uy * half, ny = ux * half;
      c.globalAlpha = 0.95 * k;
      for (let s = 0; s <= len; s += edgeSp) {
        const X = x0 + ux * s, Y = y0 + uy * s;
        c.drawImage(s4, Math.round(X + nx - s4.half), Math.round(Y + ny - s4.half));
        c.drawImage(s4, Math.round(X - nx - s4.half), Math.round(Y - ny - s4.half));
      }
      if (clSp >= 6 * d) {
        c.globalAlpha = 0.6 * k;
        for (let s = 0; s <= len; s += clSp) {
          const X = x0 + ux * s, Y = y0 + uy * s;
          c.drawImage(s3, Math.round(X - s3.half), Math.round(Y - s3.half));
        }
      }
    }
  }
  c.restore();
}

// lit-window dash patterns (metres): window, gap, window, gap... irregular = some rooms dark
const WIN = [
  [1.3, 2.6, 1.3, 6.5, 1.3, 2.6, 1.3, 11],
  [1.3, 3.8, 1.3, 3.8, 1.3, 14],
  [1.3, 2.4, 1.3, 2.4, 1.3, 2.4, 1.3, 9, 1.3, 18],
  [1.3, 5.5, 1.3, 7.5, 1.3, 4.5],
  [1.3, 2.8, 1.3, 16, 1.3, 2.8, 1.3, 2.8],
  [1.3, 9, 1.3, 3.2, 1.3, 23],
];
function windows(P, c, cull, ck, mu, px, k, d) {
  // buildings grouped by (pattern, colour): the whole tile is ~12 strokes
  const key = "win" + ck;
  let groups = P.cache.get(key);
  if (!groups) {
    const lists = Array.from({ length: WIN.length * 2 }, () => []);
    for (const b of P.buildings) {
      if (cull && (b.b[2] < cull[0] || b.b[0] > cull[2] || b.b[3] < cull[1] || b.b[1] > cull[3])) continue;
      const s = b.seed;
      if (s < 0.12) continue; // dark building
      const pi = Math.floor(s * 997) % WIN.length;
      const cool = (s * 7919) % 1 < 0.12 ? 1 : 0;
      lists[pi * 2 + cool].push(b);
    }
    // (items are already culled; keep the paths only while the vector tile feeds few tiles)
    const all = [-1e9, -1e9, 1e9, 1e9];
    all.keep = cull.keep;
    groups = lists.map((l, i) => (l.length ? { path: pathOf(P, `${key}:${i}`, l, true, all), pi: i >> 1, cool: i & 1 } : null)).filter(Boolean);
    if (cull.keep) P.cache.set(key, groups);
  }
  // flux-conserving: windows drawn larger than life (min ~1 texel) get proportionally dimmer, and
  // the pattern keeps its physical period, so a facade emits the same light at every level
  const win = px(1.3), dw = Math.max(0.9 * d, win);
  const lwP = px(1.5), lw = Math.max(1.1 * d, lwP);
  const A = 0.5 * k * (win / dw) * (lwP / lw);
  for (const gr of groups) {
    if (!gr.path) continue;
    c.setLineDash(WIN[gr.pi].map(v => (v === 1.3 ? dw : Math.max(0.3 * d, px(v) - (dw - win))) * mu));
    c.lineDashOffset = gr.pi * 3.7 * mu;
    c.lineWidth = lw * mu;
    c.lineCap = "butt";
    c.strokeStyle = rgba(gr.cool ? COL.windowCool : COL.window, A);
    c.stroke(gr.path);
  }
  c.setLineDash([]);
  c.lineDashOffset = 0;
  c.lineCap = "round";
}
