// Real airport layouts from OpenStreetMap (taxiways, aprons, stands, terminals,
// holding points, towers, car parks, trees, grass). Queried from Overpass on demand,
// processed into a compact layout and cached on disk so each airport is fetched once.
// Cache schema: `v` (missing = 1). An older cache is still served immediately, and a
// background refetch upgrades it (the old file is kept if that fails).
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { RawJson, ByteLru } from "./httpcache.js";

export const OSM_SCHEMA = 3; // v3: taxiways clipped to the aerodrome boundary
const CACHE_DIR = path.resolve("data/cache/osm");
fs.mkdirSync(CACHE_DIR, { recursive: true });
const inflight = new Map();
const failedAt = new Map();
const upgradeAt = new Map();
// icao -> { mtimeMs, v, body: RawJson of the file text }: no sync read + parse + re-stringify
// per request; validated against the file's mtime (another process may rewrite the cache)
const memo = new ByteLru(48 * 1048576, 64);

const r6 = v => Math.round(v * 1e6) / 1e6;

export function buildQuery(icao, [s, w, n, e]) {
  const bb = `${s},${w},${n},${e}`;
  return `[out:json][timeout:120];
(
  way["aeroway"="aerodrome"]["icao"="${icao}"];
  relation["aeroway"="aerodrome"]["icao"="${icao}"];
)->.ad;
.ad out geom;
.ad map_to_area->.a;
(
  way["aeroway"~"^(taxiway|taxilane|apron|terminal|hangar|parking_position|holding_position|runway|gate|stopway|blast_pad)$"](${bb});
  node["aeroway"~"^(holding_position|parking_position|gate|windsock|tower|navigationaid)$"](${bb});
  way["building"](area.a);
  way["building:part"](area.a);
  way["building"]["aeroway"](${bb});
  way["building"~"^(terminal|hangar|transportation|control_tower|airport|parking)$"](${bb});
  way["amenity"="parking"](${bb});
  node["man_made"="tower"](area.a);
  way["man_made"="tower"](area.a);
  node["natural"="tree"](area.a);
  way["natural"="tree_row"](area.a);
  way["landuse"~"^(grass|meadow)$"](area.a);
  way["natural"="grassland"](area.a);
);
out geom qt;`;
}

function height(tags, kind) {
  const h = parseFloat(tags.height);
  if (Number.isFinite(h) && h > 2 && h < 200) return h;
  const lv = parseFloat(tags["building:levels"]);
  if (Number.isFinite(lv) && lv > 0) return Math.min(120, lv * 3.6 + 1.5 + (parseFloat(tags["roof:levels"]) || 0) * 2.5);
  return { terminal: 22, hangar: 20, tower: 45, parking: 14 }[kind] || 9;
}

function pointIn(lat, lon, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i], [yj, xj] = poly[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// ---- aerodrome boundary: rings from the aerodrome way / multipolygon (outer members stitched)
export function boundaryRings(el) {
  if (el.type === "way" && el.geometry?.length > 3) return [el.geometry.map(g => [g.lat, g.lon])];
  if (el.type !== "relation") return [];
  const segs = (el.members || []).filter(m => m.type === "way" && m.role !== "inner" && m.geometry?.length > 1)
    .map(m => m.geometry.map(g => [g.lat, g.lon]));
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
  const rings = [];
  while (segs.length) {
    let ring = segs.shift();
    for (let guard = 0; !same(ring[0], ring.at(-1)) && guard < 5000; guard++) {
      const i = segs.findIndex(g => same(g[0], ring.at(-1)) || same(g.at(-1), ring.at(-1)));
      if (i < 0) break;
      const g = segs.splice(i, 1)[0];
      ring = ring.concat((same(g[0], ring.at(-1)) ? g : g.slice().reverse()).slice(1));
    }
    if (ring.length > 3) rings.push(ring);
  }
  return rings;
}
const BOUNDARY_MARGIN_M = 80; // OSM aerodrome outlines are often drawn a little tight
function nearBoundary(lat, lon, rings) {
  for (const r of rings) if (pointIn(lat, lon, r)) return true;
  const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540, m2 = BOUNDARY_MARGIN_M * BOUNDARY_MARGIN_M;
  for (const r of rings) {
    for (let i = 1; i < r.length; i++) {
      const ax = (r[i - 1][1] - lon) * kx, ay = (r[i - 1][0] - lat) * ky, bx = (r[i][1] - lon) * kx, by = (r[i][0] - lat) * ky;
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      const px = ax + dx * t, py = ay + dy * t;
      if (px * px + py * py < m2) return true;
    }
  }
  return false;
}
/** Keep only the runs of taxiway nodes inside the aerodrome (+ margin): ways mis-tagged as
 *  taxiways (roads, neighbouring fields) used to draw taxiway pavement and lights off-airport. */
export function clipToBoundary(taxiways, rings) {
  if (!rings.length) return taxiways;
  const out = [];
  for (const t of taxiways) {
    const inside = t.pts.map(([la, lo]) => nearBoundary(la, lo, rings));
    if (inside.every(Boolean)) { out.push(t); continue; }
    let from = -1;
    for (let i = 0; i <= t.pts.length; i++) {
      if (i < t.pts.length && inside[i]) { if (from < 0) from = i; continue; }
      if (from >= 0 && i - from >= 2) out.push({ ...t, pts: t.pts.slice(from, i), ids: t.ids.slice(from, i) });
      from = -1;
    }
  }
  return out;
}
/** The operating airfield's outline: OSM can carry several aerodrome outlines with the same
 *  ICAO code (e.g. VOHS "RGIA Phase II", a planned expansion whose taxiways and roads are mapped
 *  but not built). Keep the outline(s) containing the centre of the airport's existing runways
 *  (bbox from OurAirports); if none does, keep them all. */
function operatingBoundary(aerodromes, bbox) {
  if (!aerodromes.length) return [];
  if (!bbox || bbox.length !== 4 || !bbox.every(Number.isFinite)) return aerodromes.flat();
  const lat = (bbox[0] + bbox[2]) / 2, lon = (bbox[1] + bbox[3]) / 2;
  const hit = aerodromes.filter(rs => rs.some(r => pointIn(lat, lon, r)));
  return (hit.length ? hit : aerodromes).flat();
}
const centre = pts => pts.reduce((s, p) => [s[0] + p[0] / pts.length, s[1] + p[1] / pts.length], [0, 0]);

function buildingKind(t, a) {
  const b = t.building || t["building:part"] || "";
  return a === "terminal" || b === "terminal" ? "terminal"
    : a === "hangar" || b === "hangar" ? "hangar"
      : t.man_made === "tower" || b === "control_tower" || t["tower:type"] === "control" ? "tower"
        : b === "parking" || t.amenity === "parking" || t.parking === "multi-storey" ? "parking" : "other";
}

export function process(icao, osm, bbox) {
  const out = {
    icao, v: OSM_SCHEMA, fetched: Date.now(), taxiways: [], runways: [], aprons: [], buildings: [], holds: [], holdLines: [], stands: [], gates: [],
    towers: [], windsocks: [], parking: [], trees: [], treeRows: [], grass: [],
  };
  const parts = [], aerodromes = []; // rings per aerodrome element
  for (const el of osm.elements || []) {
    const t = el.tags || {};
    if (t.aeroway === "aerodrome") { const r = boundaryRings(el); if (r.length) aerodromes.push(r); continue; }
    if (el.type === "node") {
      const p = [r6(el.lat), r6(el.lon)];
      if (t.aeroway === "holding_position") out.holds.push({ p, cat: t["holding_position:type"] || "", id: el.id });
      else if (t.aeroway === "parking_position") out.stands.push({ ref: t.ref || "", p, hdg: null });
      else if (t.aeroway === "gate") out.gates.push({ ref: t.ref || "", p });
      else if (t.aeroway === "windsock") out.windsocks.push(p);
      else if (t.natural === "tree") { if (out.trees.length < 6000) out.trees.push(p); }
      else if (t.aeroway === "tower" || t.man_made === "tower") {
        if (!t["tower:type"] || /control|observation|airport/.test(t["tower:type"] || "") || t.aeroway === "tower")
          out.towers.push({ p, h: height(t, "tower") });
      }
      continue;
    }
    if (el.type !== "way" || !el.geometry) continue;
    const pts = el.geometry.map(g => [r6(g.lat), r6(g.lon)]);
    const ids = el.nodes || [];
    const closed = ids.length > 3 && ids[0] === ids.at(-1);
    const a = t.aeroway;
    const w = parseFloat(t.width);
    if (a === "taxiway" || a === "taxilane") {
      out.taxiways.push({ ref: t.ref || "", k: a === "taxilane" ? 1 : 0, w: Number.isFinite(w) && w > 4 && w < 80 ? w : (a === "taxilane" ? 12 : 22), pts, ids });
    } else if (a === "runway" && !closed) {
      out.runways.push({ ref: t.ref || "", w: Number.isFinite(w) ? w : 45, pts, ids });
    } else if (a === "holding_position") {
      out.holdLines.push({ pts, ids });
    } else if (a === "parking_position") {
      const n = pts.length;
      let hdg = null;
      if (n >= 2) {
        const [la1, lo1] = pts[n - 2], [la2, lo2] = pts[n - 1];
        hdg = (Math.atan2((lo2 - lo1) * Math.cos(la2 * Math.PI / 180), la2 - la1) * 180 / Math.PI + 360) % 360;
      }
      out.stands.push({ ref: t.ref || "", p: pts[n - 1], hdg, line: n >= 2 ? pts : null });
    } else if (closed && (a === "apron" || a === "stopway" || a === "blast_pad")) {
      out.aprons.push(pts);
    } else if (closed && (t.building || t["building:part"] || a === "terminal" || a === "hangar" || t.man_made === "tower")) {
      if (pts.length > 400) continue;
      const kind = buildingKind(t, a);
      const b = {
        kind, h: height(t, kind), minH: parseFloat(t.min_height) || (parseFloat(t["building:min_level"]) || 0) * 3.6, pts, id: el.id,
        b: t.building || t["building:part"] || "", roof: t["roof:shape"] || "", lv: parseFloat(t["building:levels"]) || 0,
      };
      if (t["roof:colour"]) b.rcol = t["roof:colour"];
      if (t["building:colour"]) b.wcol = t["building:colour"];
      if (t["roof:height"]) b.rh = parseFloat(t["roof:height"]) || 0;
      if (t["building:part"] && !t.building) { b.part = 1; parts.push(b); }
      out.buildings.push(b);
      if (kind === "tower" && !b.part) {
        const c = centre(pts);
        out.towers.push({ p: [r6(c[0]), r6(c[1])], h: height(t, "tower") });
      }
    } else if (closed && t.amenity === "parking") {
      const pk = t.parking || "surface";
      if (pk === "underground" || pts.length > 300) continue;
      out.parking.push({ pts, t: pk, lv: parseFloat(t["building:levels"]) || 0, id: el.id });
    } else if (t.natural === "tree_row" && !closed) {
      if (out.treeRows.length < 1500) out.treeRows.push(pts);
    } else if (closed && (t.landuse === "grass" || t.landuse === "meadow" || t.natural === "grassland")) {
      if (pts.length <= 600 && out.grass.length < 1500) out.grass.push(pts);
    }
  }
  // building outlines that carry building:part children: the parts are drawn, the outline is kept
  // (footprint consumers) but flagged `outline` so the renderer skips it
  if (parts.length) {
    const pc = parts.map(p => centre(p.pts));
    for (const b of out.buildings) {
      if (b.part) continue;
      let la0 = Infinity, la1 = -Infinity, lo0 = Infinity, lo1 = -Infinity;
      for (const [la, lo] of b.pts) { la0 = Math.min(la0, la); la1 = Math.max(la1, la); lo0 = Math.min(lo0, lo); lo1 = Math.max(lo1, lo); }
      for (let i = 0; i < parts.length; i++) {
        const [la, lo] = pc[i];
        if (la < la0 || la > la1 || lo < lo0 || lo > lo1 || !pointIn(la, lo, b.pts)) continue;
        b.outline = 1;
        if (parts[i].kind === "other" && b.kind !== "other") parts[i].kind = b.kind;
        if (!parts[i].b || parts[i].b === "yes") parts[i].b = b.b;
      }
    }
  }
  // dedupe towers (node + way of the same tower)
  const tw = [];
  for (const t of out.towers) if (!tw.some(o => Math.abs(o.p[0] - t.p[0]) < 3e-4 && Math.abs(o.p[1] - t.p[1]) < 4e-4)) tw.push(t);
  out.towers = tw;
  out.taxiways = clipToBoundary(out.taxiways, operatingBoundary(aerodromes, bbox));
  return out;
}

async function queryOverpass(q) {
  let lastErr;
  for (const url of config.overpass) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "user-agent": config.userAgent, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: "data=" + encodeURIComponent(q),
        signal: AbortSignal.timeout(130000),
      });
      const text = await res.text();
      if (!res.ok || text[0] !== "{") throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return JSON.parse(text);
    } catch (e) { lastErr = e; console.warn("[osm]", e.message); }
  }
  throw lastErr || new Error("no overpass endpoint");
}

function fetchLayout(icao, bbox, file) {
  if (inflight.has(icao)) return inflight.get(icao);
  const job = (async () => {
    const osm = await queryOverpass(buildQuery(icao, bbox));
    const layout = process(icao, osm, bbox);
    if (layout.taxiways.length || layout.aprons.length || layout.buildings.length) {
      const json = JSON.stringify(layout);
      await fs.promises.writeFile(file + ".tmp", json);
      await fs.promises.rename(file + ".tmp", file);
      const st = await fs.promises.stat(file).catch(() => null);
      if (st) memo.set(icao, { mtimeMs: st.mtimeMs, v: layout.v, body: new RawJson(json) }, json.length);
    }
    return layout;
  })();
  inflight.set(icao, job);
  job.catch(() => failedAt.set(icao, Date.now())).finally(() => inflight.delete(icao));
  return job;
}

/** disk cache entry (memoised by mtime), or null when there is no cache file */
async function readCached(icao, file) {
  const st = await fs.promises.stat(file).catch(() => null);
  if (!st) return null;
  const hit = memo.get(icao);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const json = await fs.promises.readFile(file, "utf8");
  const e = { mtimeMs: st.mtimeMs, v: JSON.parse(json).v || 1, body: new RawJson(json) };
  memo.set(icao, e, json.length);
  return e;
}

/** layout as a pre-serialized RawJson (what the HTTP route serves) */
export async function getLayoutJson(icao, bbox) {
  icao = icao.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const file = path.join(CACHE_DIR, `${icao}.json`);
  const cached = await readCached(icao, file);
  if (cached) {
    // old schema: serve it now, upgrade in the background (at most every 10 min per airport)
    if (cached.v < OSM_SCHEMA && bbox && Date.now() - (upgradeAt.get(icao) || 0) > 600000) {
      upgradeAt.set(icao, Date.now());
      fetchLayout(icao, bbox, file).then(
        () => console.log(`[osm] ${icao} cache upgraded to v${OSM_SCHEMA}`),
        e => console.warn(`[osm] ${icao} upgrade failed: ${e.message}`));
    }
    return cached.body;
  }
  if (Date.now() - (failedAt.get(icao) || 0) < 90000 && !inflight.has(icao)) throw new Error("recently failed, retry later");
  const layout = await fetchLayout(icao, bbox, file);
  return memo.get(icao)?.body || new RawJson(JSON.stringify(layout));
}

/** layout object (same data as getLayoutJson) */
export async function getLayout(icao, bbox) {
  return JSON.parse((await getLayoutJson(icao, bbox)).json);
}

/** force a refetch (dev/maintenance): resolves with the new layout */
export function refreshLayout(icao, bbox) {
  icao = icao.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return fetchLayout(icao, bbox, path.join(CACHE_DIR, `${icao}.json`));
}
