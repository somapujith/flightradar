// Area context around an airport for the "diorama" look (and city life): land use, water (incl.
// sea built from coastlines), buildings with heights, roads and railways from OpenStreetMap.
// Queried from Overpass once per airport, processed into a compact schema and cached on disk:
//
//   { icao, fetched, bbox:[s,w,n,e], center:[lat,lon],
//     landuse:  [{kind, pts:[[lat,lon],...], holes?:[[[lat,lon],...]]}],   (big first, draw in order)
//     water:    [{pts, holes?, kind?:"sea"|"lake"|"river"|"basin"}],
//     lines:    [{kind:"river"|"canal"|"stream"|"drain"|"pier"|"breakwater"|"groyne", w, pts}],
//     buildings:[{pts, h, kind}],
//     roads:    [{cls, lanes, oneway, bridge, tunnel, layer, pts}],
//     rails:    [{kind, pts, bridge, tunnel}],
//   v2 (shore detailing, all optional for older readers):
//     shoreline:[{kind:"riprap"|"beach"|"natural"|"seawall"|"breakwater", pts}]  (coastline: land on the left)
//     fences:   [{kind:"fence"|"wall", pts, syn?:1}]   (syn = synthesised along the aerodrome outline)
//     vegetation:[{kind:"tree", p:[lat,lon]} | {kind:"tree_row", pts}]
//     landuse[].sub: wetland / natural subtype ("tidalflat", "saltmarsh", "reedbed", "mud", "shingle", ...) }
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { RawJson, ByteLru } from "./httpcache.js";

const CACHE_DIR = path.resolve("data/cache/area");
fs.mkdirSync(CACHE_DIR, { recursive: true });
const inflight = new Map();
const failedAt = new Map();
const VERSION = 2;
// cache file -> { mtimeMs, v, bbox, body: RawJson of the file text }. Area files are several MB:
// they used to be read + parsed synchronously on every request and re-stringified + gzipped by
// the route. Now the text is served as is (gzipped once); entries are validated by mtime.
const memo = new ByteLru(96 * 1048576, 24);

const LIMITS = { buildings: 9000, roads: 9000, landuse: 5000, water: 1500, rails: 1500, lines: 2500, buildingRadius: 4200, trees: 6000, treeRadius: 3200, fences: 1500, shoreline: 3000 };
const D2R = Math.PI / 180;
const r5 = v => Math.round(v * 1e5) / 1e5;
const r6 = v => Math.round(v * 1e6) / 1e6;

// ------------------------------------------------------------------ tag classification
const LANDUSE = {
  grass: "grass", village_green: "grass", greenfield: "grass", recreation_ground: "park", meadow: "meadow",
  farmland: "farmland", farmyard: "farmyard", orchard: "orchard", vineyard: "orchard", allotments: "allotments", plant_nursery: "allotments",
  forest: "forest", residential: "residential", industrial: "industrial", commercial: "commercial", retail: "retail",
  cemetery: "cemetery", construction: "construction", brownfield: "construction", landfill: "construction", quarry: "construction",
  railway: "railway", military: "military", garages: "parking", religious: "residential", education: "commercial",
  basin: "@water", reservoir: "@water", salt_pond: "@water",
};
const NATURAL = {
  wood: "forest", scrub: "scrub", heath: "scrub", grassland: "grass", sand: "sand", beach: "beach", dune: "sand",
  wetland: "wetland", bare_rock: "bare", shingle: "bare", mud: "wetland", tidalflat: "wetland", scree: "bare", water: "@water",
};
const LEISURE = {
  park: "park", garden: "park", golf_course: "golf", pitch: "pitch", playground: "park", nature_reserve: "@skip",
  common: "grass", recreation_ground: "park", stadium: "pitch", track: "pitch", sports_centre: "commercial", dog_park: "park",
};
const ROAD = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "service", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link", "pedestrian", "road", "busway"]);
const RAIL = new Set(["rail", "subway", "light_rail", "monorail", "tram", "narrow_gauge", "funicular"]);
const WATERWAY_W = { river: 24, canal: 14, stream: 4, drain: 3, ditch: 2 };

function landKind(t) {
  if (t.aeroway === "aerodrome") return "aerodrome";
  if (t.waterway === "riverbank" || t.waterway === "dock" || t.leisure === "marina") return "@water";
  if (t.natural && NATURAL[t.natural]) return NATURAL[t.natural];
  if (t.landuse && LANDUSE[t.landuse]) return LANDUSE[t.landuse];
  if (t.leisure && LEISURE[t.leisure]) return LEISURE[t.leisure];
  if (t.amenity === "parking") return "parking";
  if (t.man_made === "pier" || t.man_made === "breakwater" || t.man_made === "groyne") return "pier";
  return null;
}
function waterKind(t) {
  if (t.waterway === "riverbank" || t.water === "river" || t.water === "canal") return "river";
  if (t.landuse === "basin" || t.landuse === "reservoir" || t.water === "reservoir" || t.water === "basin") return "basin";
  return "lake";
}

const LEVEL_H = 3.2;
const DEFAULT_H = {
  house: 6.5, detached: 6.5, semidetached_house: 7, bungalow: 4.5, terrace: 8, residential: 10, apartments: 16, dormitory: 14,
  commercial: 12, retail: 7, supermarket: 8, office: 20, hotel: 28, industrial: 10, warehouse: 11, manufacture: 11,
  hangar: 18, terminal: 20, transportation: 14, train_station: 14, garage: 3.5, garages: 3.5, carport: 3, shed: 3, hut: 3, roof: 5,
  parking: 11, church: 16, cathedral: 30, mosque: 16, temple: 12, school: 10, university: 16, college: 14, hospital: 22,
  public: 12, civic: 12, government: 14, fire_station: 9, stadium: 22, sports_hall: 12, greenhouse: 4, farm: 6, barn: 7,
  farm_auxiliary: 5, service: 4, kiosk: 3, container: 3, control_tower: 40, tower: 30,
};
function buildingHeight(t, kind, areaM2) {
  const h = parseFloat(String(t.height || "").replace(",", "."));
  if (Number.isFinite(h) && h > 1.5 && h < 700) return Math.round(h * 10) / 10;
  const lv = parseFloat(t["building:levels"]);
  const roofLv = parseFloat(t["roof:levels"]) || 0;
  if (Number.isFinite(lv) && lv > 0 && lv < 200) return Math.round(((lv + roofLv * 0.5) * LEVEL_H + 1) * 10) / 10;
  const d = DEFAULT_H[kind];
  if (d) return d;
  // untagged "yes": bigger footprints are usually taller (sheds .. halls .. blocks)
  return areaM2 < 60 ? 3.5 : areaM2 < 250 ? 7 : areaM2 < 1500 ? 9 : areaM2 < 6000 ? 12 : 16;
}
function buildingKind(t) {
  const b = t.building === "yes" || !t.building ? (t.aeroway || t.amenity || t.shop ? "commercial" : "yes") : t.building;
  if (t.aeroway === "terminal") return "terminal";
  if (t.aeroway === "hangar") return "hangar";
  return String(b).slice(0, 24);
}
function lanesOf(t, cls) {
  const l = parseInt(t.lanes, 10);
  if (Number.isFinite(l) && l > 0 && l < 16) return l;
  if (/^(motorway|trunk)$/.test(cls)) return t.oneway === "no" ? 4 : 2;
  if (/_link$/.test(cls)) return 1;
  if (cls === "primary" || cls === "secondary") return 2;
  if (cls === "service" || cls === "pedestrian" || cls === "living_street") return 1;
  return 2;
}

// ------------------------------------------------------------------ geometry helpers
/** local metre projection around a reference latitude */
const proj = lat0 => {
  const kx = 111320 * Math.cos(lat0 * D2R), ky = 110540;
  return { x: lon => lon * kx, y: lat => lat * ky, kx, ky };
};

/** Douglas-Peucker on [lat,lon] points with tolerance in metres */
function simplify(pts, tolM, P) {
  if (pts.length <= 2 || tolM <= 0) return pts;
  const xs = pts.map(p => P.x(p[1])), ys = pts.map(p => P.y(p[0]));
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const tol2 = tolM * tolM;
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = xs[a], ay = ys[a], dx = xs[b] - ax, dy = ys[b] - ay, L2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      let t = L2 ? ((xs[i] - ax) * dx + (ys[i] - ay) * dy) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ax + dx * t - xs[i], ey = ay + dy * t - ys[i], d2 = ex * ex + ey * ey;
      if (d2 > best) { best = d2; bi = i; }
    }
    if (best > tol2) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

function ringAreaM2(pts, P) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (P.x(pts[j][1]) * P.y(pts[i][0]) - P.x(pts[i][1]) * P.y(pts[j][0]));
  return a / 2; // >0 = counter-clockwise (x = east, y = north)
}

/** Sutherland-Hodgman clip of a ring ([lat,lon]) to bbox [s,w,n,e] */
function clipRing(pts, [s, w, n, e]) {
  let out = pts;
  const edges = [
    [p => p[1] >= w, (a, b) => { const t = (w - a[1]) / (b[1] - a[1]); return [a[0] + (b[0] - a[0]) * t, w]; }],
    [p => p[1] <= e, (a, b) => { const t = (e - a[1]) / (b[1] - a[1]); return [a[0] + (b[0] - a[0]) * t, e]; }],
    [p => p[0] >= s, (a, b) => { const t = (s - a[0]) / (b[0] - a[0]); return [s, a[1] + (b[1] - a[1]) * t]; }],
    [p => p[0] <= n, (a, b) => { const t = (n - a[0]) / (b[0] - a[0]); return [n, a[1] + (b[1] - a[1]) * t]; }],
  ];
  for (const [inside, cut] of edges) {
    if (!out.length) break;
    const inp = out; out = [];
    for (let i = 0; i < inp.length; i++) {
      const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      const ci = inside(cur), pi = inside(prev);
      if (ci) { if (!pi) out.push(cut(prev, cur)); out.push(cur); }
      else if (pi) out.push(cut(prev, cur));
    }
  }
  return out;
}

/** Liang-Barsky clip of a polyline to bbox; returns inside pieces */
function clipLine(pts, [s, w, n, e]) {
  const pieces = [];
  let cur = null;
  const inside = p => p[0] >= s && p[0] <= n && p[1] >= w && p[1] <= e;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    let t0 = 0, t1 = 1;
    const dx = b[1] - a[1], dy = b[0] - a[0];
    const pq = [[-dx, a[1] - w], [dx, e - a[1]], [-dy, a[0] - s], [dy, n - a[0]]];
    let ok = true;
    for (const [p, q] of pq) {
      if (p === 0) { if (q < 0) { ok = false; break; } }
      else {
        const r = q / p;
        if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; }
        else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
      }
    }
    if (!ok) { if (cur) { pieces.push(cur); cur = null; } continue; }
    const pa = t0 > 0 ? [a[0] + dy * t0, a[1] + dx * t0] : a;
    const pb = t1 < 1 ? [a[0] + dy * t1, a[1] + dx * t1] : b;
    if (!cur) cur = [pa];
    cur.push(pb);
    if (t1 < 1 || !inside(b)) { pieces.push(cur); cur = null; }
  }
  if (cur) pieces.push(cur);
  return pieces.filter(p => p.length >= 2);
}

const keyOf = p => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;

/** joins open way geometries into closed rings (multipolygon assembly) */
function assembleRings(ways) {
  const rings = [];
  const open = [];
  for (const w of ways) {
    if (w.length < 2) continue;
    if (w.length > 3 && keyOf(w[0]) === keyOf(w.at(-1))) rings.push(w);
    else open.push(w.slice());
  }
  while (open.length) {
    let chain = open.pop();
    let grew = true;
    while (keyOf(chain[0]) !== keyOf(chain.at(-1)) && grew) {
      grew = false;
      const endK = keyOf(chain.at(-1)), startK = keyOf(chain[0]);
      for (let i = 0; i < open.length; i++) {
        const w = open[i], a = keyOf(w[0]), b = keyOf(w.at(-1));
        if (a === endK) chain = chain.concat(w.slice(1));
        else if (b === endK) chain = chain.concat(w.slice(0, -1).reverse());
        else if (b === startK) chain = w.slice(0, -1).concat(chain);
        else if (a === startK) chain = w.slice(1).reverse().concat(chain);
        else continue;
        open.splice(i, 1); grew = true; break;
      }
    }
    if (chain.length > 3) rings.push(chain); // unclosed leftovers are closed implicitly
  }
  return rings;
}

function pointInRing(p, ring) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[0] > p[0]) !== (b[0] > p[0]) && p[1] < ((b[1] - a[1]) * (p[0] - a[0])) / (b[0] - a[0]) + a[1]) c = !c;
  }
  return c;
}

/** element -> [{outer, holes}] polygons (closed way or multipolygon relation) */
function polygonsOf(el) {
  if (el.type === "way") {
    if (!el.geometry || el.geometry.length < 4) return [];
    const pts = el.geometry.map(g => [g.lat, g.lon]);
    if (keyOf(pts[0]) !== keyOf(pts.at(-1))) return [];
    return [{ outer: pts, holes: [] }];
  }
  if (el.type !== "relation" || !el.members) return [];
  const outers = [], inners = [];
  for (const m of el.members) {
    if (m.type !== "way" || !m.geometry) continue;
    const g = m.geometry.filter(Boolean).map(q => [q.lat, q.lon]);
    (m.role === "inner" ? inners : outers).push(g);
  }
  const polys = assembleRings(outers).map(outer => ({ outer, holes: [] }));
  for (const inner of assembleRings(inners)) {
    const host = polys.find(p => pointInRing(inner[0], p.outer));
    if (host) host.holes.push(inner);
  }
  return polys;
}

// ------------------------------------------------------------------ coastline -> sea polygons
function seaFromCoastline(ways, bbox, P) {
  const [s, w, n, e] = bbox;
  // 1. merge coastline ways into chains by shared end nodes
  const byStart = new Map();
  let chains = ways.map(x => ({ ids: x.ids, pts: x.pts }));
  for (let changed = true; changed;) {
    changed = false;
    byStart.clear();
    for (const c of chains) byStart.set(c.ids[0], c);
    for (const c of chains) {
      if (c.dead) continue;
      const last = c.ids.at(-1);
      if (last === c.ids[0]) continue;
      const nx = byStart.get(last);
      if (nx && nx !== c && !nx.dead) {
        c.ids = c.ids.concat(nx.ids.slice(1)); c.pts = c.pts.concat(nx.pts.slice(1));
        nx.dead = true; changed = true;
        byStart.set(c.ids[0], c);
      }
    }
    chains = chains.filter(c => !c.dead);
  }
  const inside = p => p[0] > s && p[0] < n && p[1] > w && p[1] < e;
  const perim = p => { // clockwise boundary parameter (north up): top W->E, right N->S, bottom E->W, left S->N
    const dx = e - w, dy = n - s;
    const dT = Math.abs(p[0] - n), dR = Math.abs(p[1] - e), dB = Math.abs(p[0] - s), dL = Math.abs(p[1] - w);
    const m = Math.min(dT, dR, dB, dL);
    if (m === dT) return (p[1] - w) / dx;
    if (m === dR) return 1 + (n - p[0]) / dy;
    if (m === dB) return 2 + (e - p[1]) / dx;
    return 3 + (p[0] - s) / dy;
  };
  const snap = p => { // project an interior dangling end onto the nearest edge
    const d = [[Math.abs(p[0] - n), [n, p[1]]], [Math.abs(p[1] - e), [p[0], e]], [Math.abs(p[0] - s), [s, p[1]]], [Math.abs(p[1] - w), [p[0], w]]];
    d.sort((a, b) => a[0] - b[0]);
    return d[0][1];
  };
  const corner = k => [[n, e], [s, e], [s, w], [n, w]][k]; // corner reached at perim = 1,2,3,4(0)
  const pieces = [], closedInside = [];
  for (const c of chains) {
    let pts = c.pts;
    const closed = c.ids.length > 3 && c.ids[0] === c.ids.at(-1);
    if (closed && pts.every(inside)) { closedInside.push(pts); continue; }
    if (closed) { // rotate so the ring starts outside the box
      const k = pts.findIndex(p => !inside(p));
      if (k > 0) pts = pts.slice(k, -1).concat(pts.slice(0, k + 1));
    }
    for (const piece of clipLine(pts, bbox)) {
      const a = inside(piece[0]) ? snap(piece[0]) : piece[0];
      const b = inside(piece.at(-1)) ? snap(piece.at(-1)) : piece.at(-1);
      if (inside(piece[0])) piece.unshift(a);
      if (inside(piece.at(-1))) piece.push(b);
      pieces.push({ pts: piece, sIn: perim(a), sOut: perim(b), used: false });
    }
  }
  const seas = [];
  if (pieces.length) {
    for (const start of pieces) {
      if (start.used) continue;
      const ring = [];
      let cur = start, guard = 0;
      while (cur && !cur.used && guard++ < 500) {
        cur.used = true;
        ring.push(...cur.pts);
        // walk clockwise from the exit to the next entry
        let best = null, bestD = Infinity;
        for (const p of pieces) {
          if (p.used && p !== start) continue;
          let d = p.sIn - cur.sOut; if (d < 0) d += 4;
          if (d < bestD) { bestD = d; best = p; }
        }
        if (!best) break;
        // corners passed on the way
        let sPos = cur.sOut;
        const sEnd = cur.sOut + bestD;
        let k = Math.floor(sPos) + 1;
        while (k <= sEnd) { ring.push(corner((k - 1) % 4)); k++; }
        if (best === start) break;
        cur = best;
      }
      if (ring.length >= 3) seas.push({ outer: ring, holes: [] });
    }
  }
  // closed rings fully inside the box: CCW = island (land), CW = enclosed sea
  const islands = [];
  for (const r of closedInside) {
    if (ringAreaM2(r, P) > 0) islands.push(r);
    else seas.push({ outer: r, holes: [] });
  }
  if (!pieces.length && islands.length) seas.push({ outer: [[n, w], [n, e], [s, e], [s, w]], holes: [] });
  for (const isl of islands) {
    const host = seas.find(p => pointInRing(isl[0], p.outer));
    if (host) host.holes.push(isl);
  }
  return seas;
}

// ------------------------------------------------------------------ overpass
function buildQuery([s, w, n, e], c, rb) {
  const bb = `${s},${w},${n},${e}`;
  const around = `around:${Math.round(rb)},${c[0].toFixed(5)},${c[1].toFixed(5)}`;
  const trees = `around:${LIMITS.treeRadius},${c[0].toFixed(5)},${c[1].toFixed(5)}`;
  return `[out:json][timeout:170][maxsize:536870912];
way["natural"="coastline"](${bb})->.coast;
(way["aeroway"="aerodrome"](${bb}); relation["aeroway"="aerodrome"](${bb});)->.ad;
.ad map_to_area->.ada;
(
  way["landuse"](${bb});
  relation["landuse"]["type"="multipolygon"](${bb});
  way["natural"~"^(wood|scrub|heath|grassland|sand|beach|dune|wetland|bare_rock|shingle|mud|scree|water|tidalflat)$"](${bb});
  relation["natural"~"^(wood|scrub|heath|grassland|sand|beach|wetland|water|bare_rock|mud)$"]["type"="multipolygon"](${bb});
  way["leisure"~"^(park|garden|golf_course|pitch|playground|common|recreation_ground|stadium|track|marina|dog_park)$"](${bb});
  relation["leisure"~"^(park|garden|golf_course|recreation_ground|marina)$"]["type"="multipolygon"](${bb});
  way["amenity"="parking"](${bb});
  way["aeroway"="aerodrome"](${bb});
  relation["aeroway"="aerodrome"](${bb});
  way["waterway"~"^(riverbank|dock|river|canal|stream|drain|ditch)$"](${bb});
  relation["waterway"="riverbank"](${bb});
  .coast;
  way["man_made"~"^(pier|breakwater|groyne|seawall)$"](${bb});
  way["barrier"="fence"](area.ada);
  way(around.ad:80)["barrier"="fence"];
  way(around.coast:40)["barrier"~"^(wall|retaining_wall)$"];
  node["natural"="tree"](${trees});
  way["natural"="tree_row"](${trees});
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|pedestrian|road|busway)$"](${bb});
  way["railway"~"^(rail|subway|light_rail|monorail|tram|narrow_gauge|funicular)$"](${bb});
  way["building"](${around});
  relation["building"]["type"="multipolygon"](${around});
);
out geom qt;`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function queryOverpass(q) {
  let lastErr;
  for (let round = 0; round < 2; round++) {
    for (const url of config.overpass) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "user-agent": config.userAgent, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: "data=" + encodeURIComponent(q),
          signal: AbortSignal.timeout(190000),
        });
        const text = await res.text();
        if (!res.ok || text[0] !== "{") throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
        const j = JSON.parse(text);
        if (j.remark && /runtime error|timed out|out of memory/i.test(j.remark)) throw new Error(`${new URL(url).host}: ${j.remark.slice(0, 120)}`);
        return j;
      } catch (e) { lastErr = e; console.warn("[area]", e.message); }
    }
    await sleep(8000 * (round + 1)); // overloaded mirrors: back off politely before a second round
  }
  throw lastErr || new Error("no overpass endpoint");
}

// ------------------------------------------------------------------ processing
function processArea(icao, osm, bbox) {
  const [s, w, n, e] = bbox;
  const center = [(s + n) / 2, (w + e) / 2];
  const P = proj(center[0]);
  const pad = 0.002;
  const clipBox = [s - pad, w - pad, n + pad, e + pad];
  const out = { icao, v: VERSION, fetched: Date.now(), bbox, center: center.map(r6), landuse: [], water: [], lines: [], buildings: [], roads: [], rails: [] };
  const coast = [];
  const aeroPolys = [], rawFences = [], shoreSpecial = [], trees = [], treeRows = [];
  const distC = (lat, lon) => Math.hypot(P.x(lon - center[1]), P.y(lat - center[0]));
  const ringOut = (ring, tol, rnd) => simplify(ring, tol, P).map(p => [rnd(p[0]), rnd(p[1])]);
  const addPoly = (target, el, kind, tol, minArea, extra = {}) => {
    for (const poly of polygonsOf(el)) {
      const outer = clipRing(poly.outer, clipBox);
      if (outer.length < 3) continue;
      const area = Math.abs(ringAreaM2(outer, P));
      if (area < minArea) continue;
      const o = { kind, ...extra, pts: ringOut(outer, tol, r5), area };
      if (kind === "aerodrome" && area > 150000) aeroPolys.push({ outer: poly.outer, area });
      if (o.pts.length < 3) continue;
      const holes = poly.holes.map(h => clipRing(h, clipBox)).filter(h => h.length >= 3 && Math.abs(ringAreaM2(h, P)) > minArea * 0.5).map(h => ringOut(h, tol, r5)).filter(h => h.length >= 3);
      if (holes.length) o.holes = holes;
      target.push(o);
    }
  };

  for (const el of osm.elements || []) {
    const t = el.tags || {};
    if (el.type === "node") {
      if (t.natural === "tree" && Number.isFinite(el.lat)) trees.push({ p: [r6(el.lat), r6(el.lon)], d: distC(el.lat, el.lon) });
      continue;
    }
    if (el.type === "way" && !el.geometry) continue;
    if (el.type === "way" && t.barrier && /^(fence|wall|retaining_wall)$/.test(t.barrier) && !t.building) {
      const pts = el.geometry.map(g => [g.lat, g.lon]);
      for (const piece of clipLine(pts, clipBox)) rawFences.push({ kind: t.barrier === "fence" ? "fence" : "wall", pts: piece });
      continue;
    }
    if (el.type === "way" && t.natural === "tree_row") {
      for (const piece of clipLine(el.geometry.map(g => [g.lat, g.lon]), clipBox)) treeRows.push(simplify(piece, 1, P).map(p => [r6(p[0]), r6(p[1])]));
      continue;
    }
    if (el.type === "way" && t.man_made === "seawall") {
      for (const piece of clipLine(el.geometry.map(g => [g.lat, g.lon]), clipBox)) shoreSpecial.push({ kind: "seawall", pts: simplify(piece, 0.8, P).map(p => [r6(p[0]), r6(p[1])]) });
      continue;
    }
    const linePts = el.type === "way" ? el.geometry.map(g => [g.lat, g.lon]) : null;
    const closed = el.type === "way" && el.nodes && el.nodes.length > 3 && el.nodes[0] === el.nodes.at(-1);

    if (t.building && t.building !== "no" && (closed || el.type === "relation")) {
      const polys = polygonsOf(el);
      for (const poly of polys) {
        if (poly.outer.length > 600) continue;
        const area = Math.abs(ringAreaM2(poly.outer, P));
        if (area < 12) continue;
        const kind = buildingKind(t);
        let la = 0, lo = 0;
        for (const p of poly.outer) { la += p[0]; lo += p[1]; }
        la /= poly.outer.length; lo /= poly.outer.length;
        const pts = simplify(poly.outer, 0.45, P).map(p => [r6(p[0]), r6(p[1])]);
        if (pts.length < 4) continue;
        if (keyOf(pts[0]) === keyOf(pts.at(-1))) pts.pop();
        const b = { pts, h: buildingHeight(t, kind, area), kind, _d: distC(la, lo), _a: area };
        const mh = parseFloat(t.min_height);
        if (Number.isFinite(mh) && mh > 0 && mh < b.h) b.minH = mh;
        out.buildings.push(b);
      }
      continue;
    }
    if (t.highway && ROAD.has(t.highway) && el.type === "way" && t.area !== "yes") {
      const cls = t.highway;
      for (const piece of clipLine(linePts, clipBox)) {
        const pts = simplify(piece, 0.8, P).map(p => [r6(p[0]), r6(p[1])]);
        if (pts.length < 2) continue;
        const r = { cls, lanes: lanesOf(t, cls), oneway: t.oneway === "yes" || t.oneway === "1" || t.oneway === "-1" || t.junction === "roundabout" || /^motorway/.test(cls), bridge: !!t.bridge && t.bridge !== "no", tunnel: !!t.tunnel && t.tunnel !== "no", layer: parseInt(t.layer, 10) || 0, pts };
        if (t.oneway === "-1") r.pts.reverse();
        if (t.service) r.service = String(t.service).slice(0, 16);
        if (t.name) r.name = String(t.name).slice(0, 48);
        out.roads.push(r);
      }
      continue;
    }
    if (t.railway && RAIL.has(t.railway) && el.type === "way") {
      if (t.service === "yard" || t.service === "siding" || t.service === "spur") { if (out.rails.length > LIMITS.rails * 0.7) continue; }
      for (const piece of clipLine(linePts, clipBox)) {
        const pts = simplify(piece, 0.8, P).map(p => [r6(p[0]), r6(p[1])]);
        if (pts.length < 2) continue;
        const r = { kind: t.railway, pts, bridge: !!t.bridge && t.bridge !== "no", tunnel: !!t.tunnel && t.tunnel !== "no" };
        if (t.service) r.service = String(t.service).slice(0, 16);
        if (t.name) r.name = String(t.name).slice(0, 48);
        out.rails.push(r);
      }
      continue;
    }
    if (t.natural === "coastline" && el.type === "way") { coast.push({ ids: el.nodes || [], pts: linePts }); continue; }
    if (t.waterway && WATERWAY_W[t.waterway] && el.type === "way" && !closed) {
      const wv = parseFloat(t.width);
      for (const piece of clipLine(linePts, clipBox)) {
        const pts = simplify(piece, 1.5, P).map(p => [r5(p[0]), r5(p[1])]);
        if (pts.length >= 2) out.lines.push({ kind: t.waterway, w: Number.isFinite(wv) && wv > 0.5 && wv < 400 ? wv : WATERWAY_W[t.waterway], pts, tunnel: !!t.tunnel });
      }
      continue;
    }
    if ((t.man_made === "pier" || t.man_made === "breakwater" || t.man_made === "groyne") && el.type === "way" && !closed) {
      const wv = parseFloat(t.width);
      for (const piece of clipLine(linePts, clipBox)) {
        const pts = simplify(piece, 0.6, P).map(p => [r6(p[0]), r6(p[1])]);
        if (pts.length >= 2) out.lines.push({ kind: t.man_made, w: Number.isFinite(wv) && wv > 0.5 && wv < 80 ? wv : t.man_made === "pier" ? 6 : 8, pts });
        if (pts.length >= 2 && t.man_made !== "pier") shoreSpecial.push({ kind: "breakwater", pts, w: Number.isFinite(wv) && wv > 0.5 && wv < 80 ? wv : 8 });
      }
      continue;
    }
    const kind = landKind(t);
    if (!kind || kind === "@skip") continue;
    if (kind === "@water") addPoly(out.water, el, null, 2, 150, { kind: waterKind(t) });
    else {
      const sub = kind === "wetland" ? (t.wetland || (t.natural === "mud" || t.natural === "tidalflat" ? t.natural : "")) : kind === "bare" ? (t.natural || "") : "";
      addPoly(out.landuse, el, kind, kind === "pier" ? 0.6 : 2, kind === "pier" ? 20 : 300, sub ? { sub: String(sub).slice(0, 16) } : {});
    }
  }
  for (const sea of seaFromCoastline(coast, clipBox, P)) {
    const o = { kind: "sea", pts: ringOut(sea.outer, 2, r5), area: Math.abs(ringAreaM2(sea.outer, P)) };
    if (sea.holes.length) o.holes = sea.holes.map(h => ringOut(h, 2, r5)).filter(h => h.length >= 3);
    if (o.pts.length >= 3) out.water.push(o);
  }
  try { shoreDetail(out, { coast, aeroPolys, rawFences, shoreSpecial, trees, treeRows, clipBox, P }); }
  catch (e) { console.warn("[area] shore detail", e.message); }
  // water polygons of type "lake" often duplicate the sea (bays mapped as natural=water): keep, harmless.
  // order: big first so small features are painted on top; cap counts
  out.landuse.sort((a, b) => b.area - a.area);
  out.water.sort((a, b) => b.area - a.area);
  out.landuse = out.landuse.slice(0, LIMITS.landuse);
  out.water = out.water.slice(0, LIMITS.water);
  // buildings: nearest first, capped; drop duplicates (same footprint mapped twice)
  out.buildings.sort((a, b) => a._d - b._d);
  const seen = new Set();
  out.buildings = out.buildings.filter(b => {
    const k = keyOf(b.pts[0]) + b.pts.length;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, LIMITS.buildings);
  for (const b of out.buildings) { delete b._d; delete b._a; }
  for (const l of out.landuse) delete l.area;
  for (const l of out.water) delete l.area;
  // roads: keep the important classes first when capping
  const rank = { motorway: 0, trunk: 0, motorway_link: 1, trunk_link: 1, primary: 1, primary_link: 2, secondary: 2, secondary_link: 3, tertiary: 3, tertiary_link: 4, busway: 4, unclassified: 5, residential: 5, living_street: 6, road: 6, service: 7, pedestrian: 8 };
  if (out.roads.length > LIMITS.roads) out.roads.sort((a, b) => (rank[a.cls] ?? 9) - (rank[b.cls] ?? 9));
  out.roads = out.roads.slice(0, LIMITS.roads);
  out.rails = out.rails.slice(0, LIMITS.rails);
  out.lines = out.lines.slice(0, LIMITS.lines);
  return out;
}

// ------------------------------------------------------------------ shore detailing (v2)
const URBAN_SHORE = new Set(["industrial", "commercial", "retail", "residential", "parking", "construction", "railway", "military", "aerodrome", "pier"]);

/** point -> polyline-set distance in metres (lines as {xy:[x0,y0,x1,y1,...], bb}) */
function distToLines(x, y, lines, maxD = Infinity) {
  let best = maxD * maxD;
  for (const L of lines) {
    if (x < L.bb[0] - maxD || x > L.bb[2] + maxD || y < L.bb[1] - maxD || y > L.bb[3] + maxD) continue;
    const a = L.xy;
    for (let i = 2; i < a.length; i += 2) {
      const ax = a[i - 2], ay = a[i - 1], dx = a[i] - ax, dy = a[i + 1] - ay, L2 = dx * dx + dy * dy;
      let t = L2 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ax + dx * t - x, ey = ay + dy * t - y, d2 = ex * ex + ey * ey;
      if (d2 < best) best = d2;
    }
  }
  return Math.sqrt(best);
}
function metreLine(pts, P, close) {
  const xy = new Float64Array((pts.length + (close ? 1 : 0)) * 2);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  pts.forEach((p, i) => {
    const x = P.x(p[1]), y = P.y(p[0]);
    xy[i * 2] = x; xy[i * 2 + 1] = y;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  });
  if (close && pts.length) { xy[pts.length * 2] = xy[0]; xy[pts.length * 2 + 1] = xy[1]; }
  return { xy, bb: [x0, y0, x1, y1] };
}
/** densify a [lat,lon] polyline so no segment is longer than `step` metres */
function densify(pts, step, P) {
  if (!pts.length) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const L = Math.hypot(P.x(b[1] - a[1]), P.y(b[0] - a[0]));
    const n = Math.max(1, Math.ceil(L / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  return out;
}
const bbLL = pts => {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const p of pts) { if (p[0] < s) s = p[0]; if (p[0] > n) n = p[0]; if (p[1] < w) w = p[1]; if (p[1] > e) e = p[1]; }
  return [s, w, n, e];
};

/**
 * Coastline classification (riprap next to the airfield / urban waterfronts, beaches, natural),
 * seawalls / breakwaters, fences (mapped + synthesised along the aerodrome outline where nothing
 * is mapped) and single trees / tree rows. Adds out.shoreline, out.fences, out.vegetation.
 */
function shoreDetail(out, { coast, aeroPolys, rawFences, shoreSpecial, trees, treeRows, clipBox, P }) {
  const center = out.center;
  const cx = P.x(center[1]), cy = P.y(center[0]);
  // the airport's aerodrome polygon(s): containing the area centre, else the nearest within 3 km
  let aero = aeroPolys.filter(a => pointInRing(center, a.outer));
  if (!aero.length) {
    const near = aeroPolys.map(a => ({ a, d: distToLines(cx, cy, [metreLine(a.outer, P, true)], 3000) })).filter(o => o.d < 3000).sort((p, q) => p.d - q.d);
    if (near.length) aero = [near[0].a];
  }
  const aeroLines = aero.map(a => metreLine(a.outer, P, true));
  const landPolys = out.landuse.filter(l => l.kind === "beach" || l.kind === "sand" || URBAN_SHORE.has(l.kind)).map(l => ({ kind: l.kind, pts: l.pts, bb: bbLL(l.pts) }));
  const landAt = p => {
    let hit = null;
    for (const l of landPolys) {
      if (p[0] < l.bb[0] || p[0] > l.bb[2] || p[1] < l.bb[1] || p[1] > l.bb[3]) continue;
      if (!pointInRing(p, l.pts)) continue;
      if (l.kind === "beach" || l.kind === "sand") return "beach";
      hit = "urban";
    }
    return hit;
  };
  const inAero = p => aero.some(a => pointInRing(p, a.outer));
  const r6p = pts => pts.map(p => [r6(p[0]), r6(p[1])]);
  const shoreline = [];
  // ---- coastline: land on the left (OSM convention)
  for (const c of coast) {
    for (const piece of clipLine(c.pts, clipBox)) {
      const pts = densify(simplify(piece, 1.5, P), 40, P);
      if (pts.length < 2) continue;
      const kinds = pts.map((p, i) => {
        const q = pts[Math.min(i + 1, pts.length - 1)], o = pts[Math.max(i - 1, 0)];
        const dx = P.x(q[1] - o[1]), dy = P.y(q[0] - o[0]), L = Math.hypot(dx, dy) || 1;
        const left = [p[0] + (dx / L) * 18 / P.ky, p[1] - (dy / L) * 18 / P.kx]; // 18 m inland
        const x = P.x(p[1]), y = P.y(p[0]);
        if (aeroLines.length && (inAero(left) || distToLines(x, y, aeroLines, 300) < 300)) return "riprap";
        const la = landAt(left);
        return la === "beach" ? "beach" : la === "urban" ? "riprap" : "natural";
      });
      for (let i = 1; i < kinds.length - 1; i++) if (kinds[i - 1] === kinds[i + 1] && kinds[i] !== kinds[i - 1]) kinds[i] = kinds[i - 1];
      let start = 0;
      for (let i = 1; i <= pts.length; i++) {
        if (i < pts.length && kinds[i] === kinds[start]) continue;
        const run = pts.slice(start, Math.min(i + 1, pts.length));
        if (run.length >= 2) shoreline.push({ kind: kinds[start], pts: r6p(simplify(run, 1.2, P)) });
        start = i;
      }
    }
  }
  for (const s of shoreSpecial) if (s.pts.length >= 2) shoreline.push(s.w ? { kind: s.kind, w: s.w, pts: s.pts } : { kind: s.kind, pts: s.pts });
  // walls right at the coast behave like seawalls
  const coastLines = coast.map(c => metreLine(c.pts, P, false));
  const fencesIn = [];
  for (const f of rawFences) {
    if (f.kind === "wall") {
      const m = f.pts[Math.floor(f.pts.length / 2)];
      if (coastLines.length && distToLines(P.x(m[1]), P.y(m[0]), coastLines, 60) < 60) shoreline.push({ kind: "seawall", pts: r6p(simplify(f.pts, 0.8, P)) });
      continue;
    }
    fencesIn.push(f);
  }
  // ---- fences: mapped ones near the airfield, then synthesised gaps along the aerodrome outline
  const distC = p => Math.hypot(P.x(p[1]) - cx, P.y(p[0]) - cy);
  const fences = [];
  const grid = new Set(), G = 25;
  for (const f of fencesIn) {
    const pts = simplify(f.pts, 0.5, P);
    if (pts.length < 2) continue;
    let d = 0;
    for (const p of pts) d += distC(p);
    fences.push({ kind: "fence", pts: r6p(pts), _d: d / pts.length });
    for (const p of densify(pts, 8, P)) grid.add(`${Math.floor(P.x(p[1]) / G)},${Math.floor(P.y(p[0]) / G)}`);
  }
  const covered = (x, y) => {
    const i = Math.floor(x / G), j = Math.floor(y / G);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (grid.has(`${i + a},${j + b}`)) return true;
    return false;
  };
  const waters = out.water.map(w => ({ w, bb: bbLL(w.pts) }));
  const inWater = p => waters.some(({ w, bb }) => p[0] >= bb[0] && p[0] <= bb[2] && p[1] >= bb[1] && p[1] <= bb[3] && pointInRing(p, w.pts) && !(w.holes || []).some(h => pointInRing(p, h)));
  for (const a of aero) {
    const ring = clipRing(a.outer, clipBox);
    if (ring.length < 3) continue;
    ring.push(ring[0]);
    const pts = densify(ring, 8, P);
    let run = [];
    const flush = () => { if (run.length >= 3) fences.push({ kind: "fence", syn: 1, pts: r6p(simplify(run, 0.5, P)), _d: 0 }); run = []; };
    for (const p of pts) {
      if (!covered(P.x(p[1]), P.y(p[0])) && !inWater(p)) run.push(p); else flush();
    }
    flush();
  }
  fences.sort((p, q) => p._d - q._d);
  for (const f of fences) delete f._d;
  out.fences = fences.slice(0, LIMITS.fences);
  out.shoreline = shoreline.slice(0, LIMITS.shoreline);
  trees.sort((p, q) => p.d - q.d);
  out.vegetation = trees.slice(0, LIMITS.trees).map(t => ({ kind: "tree", p: t.p }))
    .concat(treeRows.filter(r => r.length >= 2).slice(0, 1500).map(pts => ({ kind: "tree_row", pts })));
}

/** normalise / bound the requested box: max ~9 km half-size, must be a sane lat/lon box */
function sanitizeBBox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4 || bbox.some(v => !Number.isFinite(v))) throw Object.assign(new Error("bbox=s,w,n,e required"), { code: 400 });
  let [s, w, n, e] = bbox;
  if (s >= n || w >= e || Math.abs(s) > 85 || Math.abs(n) > 85 || Math.abs(w) > 180 || Math.abs(e) > 180) throw Object.assign(new Error("bad bbox"), { code: 400 });
  const lat = (s + n) / 2, lon = (w + e) / 2;
  const maxLat = 9000 / 110540, maxLon = 9000 / (111320 * Math.cos(lat * D2R));
  if ((n - s) / 2 > maxLat) { s = lat - maxLat; n = lat + maxLat; }
  if ((e - w) / 2 > maxLon) { w = lon - maxLon; e = lon + maxLon; }
  return [s, w, n, e].map(v => +v.toFixed(5));
}

async function readCached(f) {
  const st = await fs.promises.stat(f).catch(() => null);
  if (!st) return null;
  const hit = memo.get(f);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const json = await fs.promises.readFile(f, "utf8");
  const j = JSON.parse(json);
  const e = { mtimeMs: st.mtimeMs, v: j.v, bbox: j.bbox, body: new RawJson(json) };
  memo.set(f, e, json.length);
  return e;
}

/** area as a pre-serialized RawJson (what the HTTP route serves) */
export async function getAreaJson(icao, bbox) {
  icao = String(icao).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  if (!icao) throw Object.assign(new Error("bad airport code"), { code: 400 });
  const file = path.join(CACHE_DIR, `${icao}.json`);
  let stale = null;
  // <ICAO>.json is the canonical cache; <ICAO>.v<N>.json is a copy that processes still running an
  // older schema (which rewrite <ICAO>.json when they see a newer version) leave alone
  for (const f of [file, path.join(CACHE_DIR, `${icao}.v${VERSION}.json`)]) {
    try {
      const j = await readCached(f);
      if (!j) continue;
      if (j.v === VERSION) return j.body;
      if (!stale) stale = j; // older schema: serve it right away, upgrade in the background (kept if that fails)
    } catch { /* corrupt cache: refetch */ }
  }
  if (stale) {
    // keep (at least) the coverage of the old file: other clients may ask with smaller boxes
    const sb = Array.isArray(stale.bbox) && stale.bbox.length === 4 ? stale.bbox : null;
    const ub = sb && Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite)
      ? [Math.min(sb[0], bbox[0]), Math.min(sb[1], bbox[1]), Math.max(sb[2], bbox[2]), Math.max(sb[3], bbox[3])] : sb || bbox;
    if (!inflight.has(icao) && Date.now() - (failedAt.get(icao) || 0) > 600000) fetchArea(icao, ub).catch(() => {});
    return stale.body;
  }
  const area = await fetchArea(icao, bbox);
  return memo.get(file)?.body || new RawJson(JSON.stringify(area));
}

/** area object (same data as getAreaJson) */
export async function getArea(icao, bbox) {
  return JSON.parse((await getAreaJson(icao, bbox)).json);
}

async function fetchArea(icao, bbox) {
  const file = path.join(CACHE_DIR, `${icao}.json`);
  if (inflight.has(icao)) return inflight.get(icao);
  if (Date.now() - (failedAt.get(icao) || 0) < 90000) throw Object.assign(new Error("recently failed, retry later"), { code: 503 });
  const box = sanitizeBBox(bbox);
  const job = (async () => {
    const c = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
    const halfM = Math.min((box[2] - box[0]) / 2 * 110540, (box[3] - box[1]) / 2 * 111320 * Math.cos(c[0] * D2R));
    const t0 = Date.now();
    const osm = await queryOverpass(buildQuery(box, c, Math.min(LIMITS.buildingRadius, halfM)));
    const area = processArea(icao, osm, box);
    console.log(`[area] ${icao}: ${osm.elements?.length || 0} OSM elements -> ${area.landuse.length} landuse, ${area.water.length} water, ${area.buildings.length} buildings, ${area.roads.length} roads, ${area.rails.length} rails, ${area.shoreline?.length || 0} shore, ${area.fences?.length || 0} fences, ${area.vegetation?.length || 0} trees (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    const tmp = file + ".tmp";
    const json = JSON.stringify(area);
    await fs.promises.writeFile(tmp, json);
    await fs.promises.rename(tmp, file);
    try { await fs.promises.writeFile(path.join(CACHE_DIR, `${icao}.v${VERSION}.json`), json); } catch { /* copy is optional */ }
    const st = await fs.promises.stat(file).catch(() => null);
    if (st) memo.set(file, { mtimeMs: st.mtimeMs, v: area.v, bbox: area.bbox, body: new RawJson(json) }, json.length);
    return area;
  })();
  inflight.set(icao, job);
  try { return await job; }
  catch (e) { failedAt.set(icao, Date.now()); throw e; }
  finally { inflight.delete(icao); }
}

// exported for tests
export const _internal = { processArea, shoreDetail, seaFromCoastline, clipRing, clipLine, assembleRings, simplify, proj };
