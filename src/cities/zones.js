// Exclusion zones: places where another part of the app already draws buildings, so the city
// layer hides its own copies there (per building, by label point, with a dithered fade).
//   * airport scenes with an OpenStreetMap layout: exactly the airport's building footprints
//     (the airport scene draws every building inside the aerodrome with its own detail)
//   * airport scenes without one yet (or a procedural layout): the airport's own extent circle
//   * the diorama (tabletop mode) while it shows its extruded area buildings: their footprints
import { CameraController } from "../core/camera.js";
import { toLocal, D2R, R_EARTH } from "../core/geo.js";

const CELL = 60; // m, grid index of the footprints

class PolyIndex {
  /** polys: array of rings; ring = [[x, y], ...] or a flat [x0, y0, ...] array (local metres) */
  constructor(polys, flat) {
    this.grid = new Map();
    this.polys = [];
    for (const p of polys) {
      const r = flat ? p : p.flat ? p.flat() : p;
      if (!r || r.length < 6) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < r.length; i += 2) { const x = r[i], y = r[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (!Number.isFinite(x0) || x1 - x0 > 3000 || y1 - y0 > 3000) continue;
      const k = this.polys.length;
      this.polys.push({ r, x0, y0, x1, y1 });
      for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++) {
        const key = i * 65536 + j;
        let a = this.grid.get(key);
        if (!a) this.grid.set(key, (a = []));
        a.push(k);
      }
    }
  }
  hit(x, y) {
    const a = this.grid.get(Math.floor(x / CELL) * 65536 + Math.floor(y / CELL));
    if (!a) return false;
    for (const k of a) {
      const p = this.polys[k];
      if (x < p.x0 - 1 || x > p.x1 + 1 || y < p.y0 - 1 || y > p.y1 + 1) continue;
      if (inFlat(x, y, p.r)) return true;
    }
    return false;
  }
}

function inFlat(x, y, r) {
  let c = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const ay = r[i + 1], by = r[j + 1];
    if ((ay > y) !== (by > y) && x < ((r[j] - r[i]) * (y - ay)) / (by - ay) + r[i]) c = !c;
  }
  return c;
}

function bboxAround(lat, lon, r) {
  const dLat = r / (D2R * R_EARTH), dLon = r / (D2R * R_EARTH * Math.max(0.05, Math.cos(lat * D2R)));
  return [lat - dLat, lon - dLon, lat + dLat, lon + dLon];
}

export class Zones {
  constructor(radar) {
    this.R = radar;
    this.list = new Map(); // id -> zone
    this.version = 0;
    this.seq = 0;
    this.lastScan = 0;
  }

  /** rebuild the zone set (cheap scan; heavy indexes only when a source changes). Returns true when the set changed. */
  scan(now) {
    if (now - this.lastScan < 500) return false;
    this.lastScan = now;
    const want = new Map(); // id -> factory
    const apMgr = this.R.ctx?.apMgr;
    if (apMgr?.scenes) {
      for (const [icao, sc] of apMgr.scenes) {
        const ap = sc.ap || sc.scene?.ap;
        if (!ap) continue;
        const lay = sc.scene?.layout;
        if (lay && !lay.synthetic && lay.buildings?.length) {
          const id = `ap:${icao}:osm:${lay.buildings.length}`;
          want.set(id, () => this.airportPolys(id, ap, lay, 0));
        } else if (lay && lay.synthetic && lay.buildings?.length) {
          // procedural stand-in terminal / hangars: real buildings under (or right next to) them go
          const id = `ap:${icao}:syn:${lay.buildings.length}`;
          want.set(id, () => this.airportPolys(id, ap, lay, 40));
        } else {
          const id = `ap:${icao}:r`;
          want.set(id, () => this.airportCircle(id, ap));
        }
      }
    }
    const d = window.__diorama;
    const b = d?.cur;
    if (b?.buildings && b.area?.buildings?.length && (d.on || d.strength > 0.01)) {
      const id = `dio:${b.ap.icao}:${b.area.buildings.length}:${b.buildings.count}`;
      want.set(id, () => this.dioramaPolys(id, b));
    }
    let changed = false;
    for (const [id, make] of want) {
      const z = this.list.get(id);
      if (!z) { try { const nz = make(); if (nz) { this.list.set(id, nz); changed = true; } } catch (e) { console.warn("[cities] zone", e); } }
      else if (z.target !== 1) { z.target = 1; }
    }
    for (const [id, z] of this.list) if (!want.has(id) && z.target !== 0) z.target = 0;
    if (changed) this.version++;
    return changed;
  }

  /** animate alphas; drop fully faded zones. dt in s. Returns true when a zone was removed. */
  animate(dt) {
    let removed = false;
    for (const [id, z] of this.list) {
      const k = Math.min(1, dt / 0.7);
      z.alpha += Math.sign(z.target - z.alpha) * k;
      z.alpha = Math.min(1, Math.max(0, z.alpha));
      if (z.target === 0 && z.alpha <= 0) { this.list.delete(id); removed = true; }
    }
    if (removed) this.version++;
    return removed;
  }

  /** exact airport building footprints (pad > 0: grown by pad metres around their centroid) */
  airportPolys(id, ap, lay, pad) {
    const grow = pts => {
      if (!pad) return pts;
      let cx = 0, cy = 0;
      for (const [x, y] of pts) { cx += x; cy += y; }
      cx /= pts.length; cy /= pts.length;
      return pts.map(([x, y]) => { const d = Math.hypot(x - cx, y - cy) || 1; return [cx + (x - cx) * (1 + pad / d), cy + (y - cy) * (1 + pad / d)]; });
    };
    const idx = new PolyIndex(lay.buildings.filter(b => !b.outline && b.pts?.length >= 3).map(b => grow(b.pts)));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of idx.polys) { x0 = Math.min(x0, p.x0); y0 = Math.min(y0, p.y0); x1 = Math.max(x1, p.x1); y1 = Math.max(y1, p.y1); }
    if (!idx.polys.length) return this.airportCircle(id, ap);
    const r = Math.max(Math.abs(x0), Math.abs(x1), Math.abs(y0), Math.abs(y1)) + 50;
    return {
      id, kind: "airport", seq: ++this.seq, alpha: 0, target: 1, bbox: bboxAround(ap.lat, ap.lon, r),
      test: (lat, lon) => { const [x, y] = toLocal(ap.lat, ap.lon, lat, lon); return idx.hit(x, y); },
    };
  }

  airportCircle(id, ap) {
    const ext = CameraController.airportExtent(ap);
    const r = ext.r, r2 = r * r;
    return {
      id, kind: "airport", seq: ++this.seq, alpha: 0, target: 1, bbox: bboxAround(ext.lat, ext.lon, r),
      test: (lat, lon) => { const [x, y] = toLocal(ext.lat, ext.lon, lat, lon); return x * x + y * y < r2; },
    };
  }

  dioramaPolys(id, b) {
    const a = b.area;
    // the diorama draws (at most) its first 7000 area buildings, nearest first
    const list = a.buildings.slice(0, 7200);
    const idx = new PolyIndex(list.map(q => q.ring), true);
    let r = 0;
    for (const q of list) r = Math.max(r, Math.hypot(q.cx, q.cy));
    return {
      id, kind: "diorama", seq: ++this.seq, alpha: 0, target: 1, bbox: bboxAround(a.lat0, a.lon0, r + 100),
      test: (lat, lon) => idx.hit((lon - a.lon0) * a.kx, (lat - a.lat0) * a.ky),
    };
  }

  /** zones (newest first) whose bbox overlaps [s, w, n, e] */
  overlapping(bb) {
    const out = [];
    for (const z of this.list.values()) {
      const q = z.bbox;
      if (q[0] > bb[2] || q[2] < bb[0] || q[1] > bb[3] || q[3] < bb[1]) continue;
      out.push(z);
    }
    return out.sort((p, q) => q.seq - p.seq);
  }
}
