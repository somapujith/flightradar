// Real airport layouts from OpenStreetMap (taxiways, aprons, stands, terminals,
// holding points, towers). Queried from Overpass on demand, processed into a
// compact layout and cached on disk so each airport is fetched once.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

const CACHE_DIR = path.resolve("data/cache/osm");
fs.mkdirSync(CACHE_DIR, { recursive: true });
const inflight = new Map();
const failedAt = new Map();

const r6 = v => Math.round(v * 1e6) / 1e6;

function buildQuery(icao, [s, w, n, e]) {
  const bb = `${s},${w},${n},${e}`;
  return `[out:json][timeout:90];
(
  way["aeroway"="aerodrome"]["icao"="${icao}"];
  relation["aeroway"="aerodrome"]["icao"="${icao}"];
)->.ad;
.ad map_to_area->.a;
(
  way["aeroway"~"^(taxiway|taxilane|apron|terminal|hangar|parking_position|holding_position|runway|gate|stopway|blast_pad)$"](${bb});
  node["aeroway"~"^(holding_position|parking_position|gate|windsock|tower|navigationaid)$"](${bb});
  way["building"](area.a);
  way["building"]["aeroway"](${bb});
  way["building"~"^(terminal|hangar|transportation|control_tower|airport)$"](${bb});
  node["man_made"="tower"](area.a);
  way["man_made"="tower"](area.a);
);
out geom qt;`;
}

function height(tags, kind) {
  const h = parseFloat(tags.height);
  if (Number.isFinite(h) && h > 2 && h < 200) return h;
  const lv = parseFloat(tags["building:levels"]);
  if (Number.isFinite(lv) && lv > 0) return Math.min(120, lv * 3.6 + 1.5);
  return { terminal: 22, hangar: 20, tower: 45, parking: 14 }[kind] || 9;
}

function process(icao, osm) {
  const out = { icao, fetched: Date.now(), taxiways: [], runways: [], aprons: [], buildings: [], holds: [], holdLines: [], stands: [], gates: [], towers: [], windsocks: [] };
  for (const el of osm.elements || []) {
    const t = el.tags || {};
    if (el.type === "node") {
      const p = [r6(el.lat), r6(el.lon)];
      if (t.aeroway === "holding_position") out.holds.push({ p, cat: t["holding_position:type"] || "", id: el.id });
      else if (t.aeroway === "parking_position") out.stands.push({ ref: t.ref || "", p, hdg: null });
      else if (t.aeroway === "gate") out.gates.push({ ref: t.ref || "", p });
      else if (t.aeroway === "windsock") out.windsocks.push(p);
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
    } else if (closed && (t.building || a === "terminal" || a === "hangar" || t.man_made === "tower")) {
      const kind = a === "terminal" || t.building === "terminal" ? "terminal"
        : a === "hangar" || t.building === "hangar" ? "hangar"
        : t.man_made === "tower" || t.building === "control_tower" ? "tower"
        : t.building === "parking" || t.amenity === "parking" ? "parking" : "other";
      if (pts.length > 400) continue;
      out.buildings.push({ kind, h: height(t, kind), minH: parseFloat(t.min_height) || 0, pts });
      if (kind === "tower") {
        const c = pts.reduce((s, p) => [s[0] + p[0] / pts.length, s[1] + p[1] / pts.length], [0, 0]);
        out.towers.push({ p: [r6(c[0]), r6(c[1])], h: height(t, "tower") });
      }
    }
  }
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
        signal: AbortSignal.timeout(100000),
      });
      const text = await res.text();
      if (!res.ok || text[0] !== "{") throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return JSON.parse(text);
    } catch (e) { lastErr = e; console.warn("[osm]", e.message); }
  }
  throw lastErr || new Error("no overpass endpoint");
}

export async function getLayout(icao, bbox) {
  icao = icao.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const file = path.join(CACHE_DIR, `${icao}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  if (inflight.has(icao)) return inflight.get(icao);
  if (Date.now() - (failedAt.get(icao) || 0) < 90000) throw new Error("recently failed, retry later");
  const job = (async () => {
    const osm = await queryOverpass(buildQuery(icao, bbox));
    const layout = process(icao, osm);
    if (layout.taxiways.length || layout.aprons.length || layout.buildings.length) {
      fs.writeFileSync(file, JSON.stringify(layout));
    }
    return layout;
  })();
  inflight.set(icao, job);
  try { return await job; }
  catch (e) { failedAt.set(icao, Date.now()); throw e; }
  finally { inflight.delete(icao); }
}
