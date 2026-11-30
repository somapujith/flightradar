// Loads the OSM area context of an airport (/api/airport/:icao/area) and prepares it for painting:
// everything is projected once into local metres around the area centre (x = east, y = north) and
// sent to the paint worker (which builds cached Path2D objects so tiles paint with one transform).
import { D2R, R_EARTH, clamp } from "../core/geo.js";
import { PAL } from "./palette.js";
import { CameraController } from "../core/camera.js";

// icao -> Promise<area|null> while the request is in flight (concurrent callers share it). The raw
// payload (several MB of JSON, tens of MB as JS objects at a big hub) is not kept once it resolved:
// the diorama keeps the prepared area of its recent airports, the server caches the raw area.
const memo = new Map();
const failed = new Map();

/** the diorama's area frame for an airport (shared with terrainfx so both ask the server for the same box) */
export function areaFrame(ap) {
  const ext = CameraController.airportExtent(ap);
  const R = clamp(ext.r * 1.25 + 1300, 2700, 5000);
  const half = Math.min(R * 1.85, 9000);
  return { R, half, center: { lat: ext.lat, lon: ext.lon }, box: areaBox(ext.lat, ext.lon, half) };
}

export function areaBox(lat, lon, half) {
  const dLat = half / (D2R * R_EARTH), dLon = half / (D2R * R_EARTH * Math.cos(lat * D2R));
  return [lat - dLat, lon - dLon, lat + dLat, lon + dLon].map(v => +v.toFixed(5));
}

/** Fetches the raw area JSON (one request per airport at a time); resolves null when unavailable. */
export function fetchArea(icao, box) {
  if (memo.has(icao)) return memo.get(icao);
  if (Date.now() - (failed.get(icao) || 0) < 60000) return Promise.resolve(null);
  const p = (async () => {
    try {
      const r = await fetch(`/api/airport/${icao}/area?bbox=${box.join(",")}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!j || j.error || !Array.isArray(j.landuse)) throw new Error(j?.error || "bad payload");
      return j;
    } catch (e) {
      console.warn(`[diorama] area ${icao} unavailable:`, e.message);
      failed.set(icao, Date.now());
      memo.delete(icao);
      return null;
    }
  })();
  memo.set(icao, p);
  p.then(() => { if (memo.get(icao) === p) memo.delete(icao); });
  return p;
}

const ROAD_W = {
  motorway: 3.6, trunk: 3.5, primary: 3.4, secondary: 3.3, tertiary: 3.2, unclassified: 3, residential: 3, living_street: 2.8,
  service: 2.6, road: 3, busway: 3.4, pedestrian: 2.5,
  motorway_link: 3.8, trunk_link: 3.7, primary_link: 3.5, secondary_link: 3.4, tertiary_link: 3.3,
};
const ROAD_RANK = { motorway: 9, trunk: 8, motorway_link: 7, trunk_link: 7, primary: 6, primary_link: 5, secondary: 5, secondary_link: 4, tertiary: 4, tertiary_link: 3, busway: 3, unclassified: 2, residential: 2, road: 2, living_street: 1, service: 1, pedestrian: 0 };

/**
 * Projected, render-ready area. `raw` may be null (no data): the area then only has the synthetic
 * aerodrome (grass around the runways) on the base land colour.
 */
export function prepareArea(raw, ap, center, half) {
  const lat0 = center.lat, lon0 = center.lon;
  const kx = D2R * R_EARTH * Math.cos(lat0 * D2R), ky = D2R * R_EARTH;
  const X = lon => (lon - lon0) * kx, Y = lat => (lat - lat0) * ky;
  const out = { lat0, lon0, kx, ky, half, landuse: [], water: [], lines: [], roads: [], rails: [], buildings: [], shoreline: [], hasData: !!raw };

  const bbOf = (rings, pad = 0) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) {
      const x = r[i], y = r[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
  };
  const flat = pts => { const a = new Float64Array(pts.length * 2); for (let i = 0; i < pts.length; i++) { a[i * 2] = X(pts[i][1]); a[i * 2 + 1] = Y(pts[i][0]); } return a; };
  const poly = f => {
    const rings = [flat(f.pts), ...(f.holes || []).map(flat)];
    return { rings, bb: bbOf(rings) };
  };

  if (raw) {
    const rank = Object.fromEntries(PAL.order.map((k, i) => [k, i]));
    raw.landuse.forEach((f, i) => { if (PAL.landuse[f.kind]) out.landuse.push({ kind: f.kind, sub: f.sub || "", i, ...poly(f) }); });
    out.landuse.sort((a, b) => (rank[a.kind] ?? 99) - (rank[b.kind] ?? 99) || a.i - b.i);
    for (const f of raw.water) out.water.push({ kind: f.kind, ...poly(f) });
    // shore styling (schema v2; v1 areas fall back to the water outlines in the painter)
    for (const s of raw.shoreline || []) {
      if (!s.pts || s.pts.length < 2) continue;
      const r = flat(s.pts);
      out.shoreline.push({ kind: s.kind, w: s.w || 0, rings: [r], bb: bbOf([r], 40) });
    }
    // bays / harbours mapped as natural=water on top of the sea: no second shelf / rim inside the sea
    const seas = out.water.filter(w => w.kind === "sea");
    for (const w of out.water) {
      if (w.kind === "sea" || !seas.length) continue;
      const r = w.rings[0], n = r.length / 2, stepI = Math.max(1, Math.floor(n / 8));
      let inside = 0, tot = 0;
      for (let k = 0; k < n; k += stepI) {
        tot++;
        if (seas.some(q => r[k * 2] >= q.bb[0] && r[k * 2] <= q.bb[2] && r[k * 2 + 1] >= q.bb[1] && r[k * 2 + 1] <= q.bb[3] && inRings(r[k * 2], r[k * 2 + 1], q.rings))) inside++;
      }
      if (tot && inside / tot > 0.6) w.inSea = true;
    }
    // wetland / mud polygons lying in the water are islets / tidal flats: painted above the water
    for (const f of out.landuse) {
      if (f.kind !== "wetland") continue;
      const r = f.rings[0], n = r.length / 2, stepI = Math.max(1, Math.floor(n / 10));
      for (let k = 0; k < n && !f.islet; k += stepI) {
        const x = r[k * 2], y = r[k * 2 + 1];
        for (const w of out.water) {
          if (x < w.bb[0] || x > w.bb[2] || y < w.bb[1] || y > w.bb[3]) continue;
          if (inRings(x, y, w.rings)) { f.islet = true; break; }
        }
      }
    }
    for (const l of raw.lines || []) {
      const r = flat(l.pts);
      out.lines.push({ kind: l.kind, w: l.w, tunnel: !!l.tunnel, rings: [r], bb: bbOf([r], l.w) });
    }
    for (const rd of raw.roads) {
      if (rd.tunnel) continue;
      const r = flat(rd.pts);
      const lw = ROAD_W[rd.cls] || 3;
      const lanes = clamp(rd.lanes || 2, 1, 8);
      let w = lanes * lw + (/^(motorway|trunk)$/.test(rd.cls) ? 2.2 : rd.cls === "primary" ? 1.2 : 0.6);
      if (rd.cls === "service") w = Math.min(w, rd.service === "parking_aisle" ? 5.5 : 6);
      if (rd.cls === "pedestrian") w = 4;
      out.roads.push({ cls: rd.cls, lanes, oneway: !!rd.oneway, bridge: !!rd.bridge, layer: rd.layer || 0, w, rank: ROAD_RANK[rd.cls] ?? 1, rings: [r], bb: bbOf([r], w), len: polyLen(r) });
    }
    out.roads.sort((a, b) => (a.bridge - b.bridge) || (a.layer - b.layer) || (a.rank - b.rank));
    for (const rl of raw.rails) {
      if (rl.tunnel) continue;
      const r = flat(rl.pts);
      out.rails.push({ kind: rl.kind, bridge: !!rl.bridge, rings: [r], bb: bbOf([r], 4), service: rl.service || "" });
    }
    let seed = 0;
    for (const b of raw.buildings) {
      const r = flat(b.pts);
      let cx = 0, cy = 0;
      for (let i = 0; i < r.length; i += 2) { cx += r[i]; cy += r[i + 1]; }
      cx /= r.length / 2; cy /= r.length / 2;
      out.buildings.push({ kind: b.kind, h: clamp(b.h || 8, 2.5, 500), minH: b.minH || 0, ring: r, rings: [r], cx, cy, bb: bbOf([r]), seed: (seed++ * 2654435761) >>> 0 });
    }
  }
  // the airfield itself: OSM aerodrome polygon(s) near the airport, else grass around the runways
  const hasAerodrome = out.landuse.some(l => l.kind === "aerodrome" && l.bb[0] < X(ap.lon) && l.bb[2] > X(ap.lon) && l.bb[1] < Y(ap.lat) && l.bb[3] > Y(ap.lat));
  if (!hasAerodrome) {
    const hull = runwayHull(ap, X, Y);
    if (hull) {
      const rings = [hull];
      out.landuse.unshift({ kind: "aerodrome", synthetic: true, rings, bb: bbOf(rings) });
    }
  }
  // main runway heading: mowing stripes follow it
  const rw = ap.mainRunway;
  out.stripeAngle = rw ? (90 - rw.hdg) * D2R : 0;
  return out;
}

function polyLen(r) {
  let L = 0;
  for (let i = 2; i < r.length; i += 2) L += Math.hypot(r[i] - r[i - 2], r[i + 1] - r[i - 1]);
  return L;
}

/** convex hull of the runways, padded: stand-in airfield grass for airports without OSM area data */
function runwayHull(ap, X, Y) {
  const pts = [];
  for (const rw of ap.runways || []) {
    const [a, b] = rw.ends || [];
    if (!a || !b) continue;
    const ax = X(a.startLon), ay = Y(a.startLat), bx = X(b.startLon), by = Y(b.startLat);
    const L = Math.hypot(bx - ax, by - ay) || 1, ux = (bx - ax) / L, uy = (by - ay) / L, vx = -uy, vy = ux;
    const pa = 260, pw = (rw.widthM || 45) / 2 + 170;
    for (const [px, py, s] of [[ax, ay, -1], [bx, by, 1]]) for (const t of [-1, 1]) {
      pts.push([px + ux * pa * s + vx * pw * t, py + uy * pa * s + vy * pw * t]);
    }
  }
  if (pts.length < 3) return null;
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], hi = [];
  for (const p of pts) { while (lo.length >= 2 && cross(lo.at(-2), lo.at(-1), p) <= 0) lo.pop(); lo.push(p); }
  for (const p of pts.slice().reverse()) { while (hi.length >= 2 && cross(hi.at(-2), hi.at(-1), p) <= 0) hi.pop(); hi.push(p); }
  const hull = lo.slice(0, -1).concat(hi.slice(0, -1));
  const r = new Float64Array(hull.length * 2);
  hull.forEach((p, i) => { r[i * 2] = p[0]; r[i * 2 + 1] = p[1]; });
  return r;
}

/** even-odd point in polygon with holes (flat [x,y,...] rings) */
function inRings(x, y, rings) {
  let c = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const ay = r[i + 1], by = r[j + 1];
      if ((ay > y) !== (by > y) && x < ((r[j] - r[i]) * (y - ay)) / (by - ay) + r[i]) c = !c;
    }
  }
  return c;
}
