// Ground-level detail: car parks (painted bays + parked cars on surface lots, under carports and
// on garage top decks), grass islands with a light edge, trees / tree rows, and a small spatial
// index used to keep markings off buildings / taxiways and to find the apron next to a hangar.
import { ST, shade, rng, hash2, signedArea } from "./mesh.js";
import { prepRing, obb, ringTester } from "./buildings.js";

const CAR_COLOURS = [
  [26, [236, 237, 238]], [18, [178, 182, 188]], [15, [34, 36, 40]], [13, [104, 108, 114]], [8, [40, 70, 130]],
  [7, [150, 30, 32]], [4, [96, 26, 32]], [4, [205, 196, 172]], [3, [36, 58, 48]], [2, [214, 120, 40]], [2, [28, 40, 70]],
];
const CAR_TOT = CAR_COLOURS.reduce((s, [w]) => s + w, 0);
const GLASS = [44, 52, 64];

/** polygons / segments bucketed on a grid for fast point queries */
export class SpatialIndex {
  constructor(cell = 120) { this.cell = cell; this.grid = new Map(); }
  key(i, j) { return i * 131071 + j; }
  addPoly(poly, item = poly) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of poly) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    if (!Number.isFinite(x0) || (x1 - x0) * (y1 - y0) > 6e7) return;
    this.put(x0, y0, x1, y1, { poly, item });
  }
  addSeg(ax, ay, bx, by, r) {
    this.put(Math.min(ax, bx) - r, Math.min(ay, by) - r, Math.max(ax, bx) + r, Math.max(ay, by) + r, { seg: [ax, ay, bx, by], r });
  }
  put(x0, y0, x1, y1, it) {
    const c = this.cell;
    for (let i = Math.floor(x0 / c); i <= Math.floor(x1 / c); i++) for (let j = Math.floor(y0 / c); j <= Math.floor(y1 / c); j++) {
      const k = this.key(i, j);
      let l = this.grid.get(k);
      if (!l) { l = []; this.grid.set(k, l); }
      l.push(it);
    }
  }
  /** first polygon item containing (x, y), or a segment within its radius -> true */
  hit(x, y) {
    const l = this.grid.get(this.key(Math.floor(x / this.cell), Math.floor(y / this.cell)));
    if (!l) return null;
    for (const it of l) {
      if (it.poly) { if ((it.pip ||= ringTester(it.poly))(x, y)) return it.item; }
      else {
        const [ax, ay, bx, by] = it.seg, dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const f = L2 > 1e-9 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
        if (Math.hypot(ax + dx * f - x, ay + dy * f - y) < it.r) return it;
      }
    }
    return null;
  }
}

export class CarParks {
  /** N: near mesh (bay lines, cars), surfaces: array collecting {ring, h, color} lot polygons */
  constructor(N, P, buildingIdx, stats, maxCars = 7000) {
    this.N = N; this.P = P; this.bIdx = buildingIdx; this.stats = stats;
    this.occ = new Set();
    this.maxCars = maxCars;
    this.surfaces = [];
  }

  /** paint bays + park cars on a lot. deck: garage top deck at height z; under: below a carport */
  lot(pts, z, seed, deck = false, under = false) {
    for (const _ of this.lotJob(pts, z, seed, deck, under)) { /* drain */ }
  }

  /** generator form of lot(): yields between bay rows whenever over() reports the frame budget spent */
  *lotJob(pts, z, seed, deck = false, under = false, over = () => false) {
    const ring = prepRing(pts);
    if (!ring) return;
    const A = signedArea(ring);
    if (A < 40 || A > 4e5) return;
    const o = obb(ring);
    if (!o || o.W < 5) return;
    const r = rng(seed ^ 0x5bd1e995);
    const N = this.N;
    if (!deck && !under) this.surfaces.push(ring);
    const zl = deck ? z + 0.04 : 0.2, zc = deck ? z : 0.12;
    const bayW = 2.6, bayD = 5.0, aisle = 6.8, period = 2 * bayD + aisle;
    const line = deck ? [236, 236, 230] : this.P.white;
    const density = deck ? 0.45 + r() * 0.35 : under ? 0.75 : 0.55 + r() * 0.3;
    N.at(o.ox, o.oy);
    this.stats.lots++;
    const hv = o.W / 2, hu = o.L / 2;
    const inRing = ringTester(ring);
    const inside = (u, v) => { const [x, y] = o.toW(u, v); return inRing(x, y) && (deck || under || !this.bIdx.hit(x, y)); };
    const rows = [];
    for (let v = -hv + (o.W > 2 * period ? 1.0 : 0.6); v + bayD <= hv - 0.2; v += period) {
      rows.push([v, v + bayD, -1]);
      if (v + 2 * bayD <= hv - 0.2) rows.push([v + bayD, v + 2 * bayD, 1]);
    }
    for (const [v0, v1, face] of rows) {
      let prev = false, last = 0;
      const vc = (v0 + v1) / 2;
      for (let u = -hu + 0.8; u + bayW <= hu - 0.8; u += bayW) {
        const ok = inside(u + 0.25, v0 + 0.3) && inside(u + bayW - 0.25, v0 + 0.3) && inside(u + 0.25, v1 - 0.3) && inside(u + bayW - 0.25, v1 - 0.3);
        if (ok) {
          this.bayLine(o, u, v0, v1, zl, line);
          // Close the nose of the bay so parking rows read as deliberate painted stalls.
          this.lotLine(o, inside, u, face < 0 ? v0 : v1, u + bayW, face < 0 ? v0 : v1, 0.15, zl, line);
          last = u + bayW;
          const uc = u + bayW / 2;
          const [x, y] = o.toW(uc, vc + face * 0.25);
          const k = Math.floor(x / 2.2) * 100003 + Math.floor(y / 2.2);
          if (r() < density && this.stats.cars < this.maxCars && !this.occ.has(k)) {
            this.occ.add(k);
            car(N, x, y, zc, -o.sa * face, o.ca * face, r);
            this.stats.cars++;
          }
        } else if (prev) this.bayLine(o, u, v0, v1, zl, line);
        prev = ok;
      }
      if (prev) this.bayLine(o, last, v0, v1, zl, line);
      if (over()) yield;
    }
    // A few small directional arrows clarify the aisles between the existing bay rows.
    // Keep them on mapped parking surfaces and away from building footprints.
    let arrows = 0;
    for (let v = -hv + (o.W > 2 * period ? 1.0 : 0.6) + 2 * bayD + aisle / 2; v < hv - 2 && arrows < 12; v += period) {
      for (const direction of [-1, 1]) {
        const u = direction * Math.min(hu * 0.35, 16), av = v - direction * 1.4;
        this.lotLine(o, inside, u - direction * 1.4, av, u + direction * 1.1, av, 0.17, zl, line);
        this.lotLine(o, inside, u + direction * 1.1, av, u + direction * 0.25, av - 0.65, 0.17, zl, line);
        this.lotLine(o, inside, u + direction * 1.1, av, u + direction * 0.25, av + 0.65, 0.17, zl, line);
        arrows++;
      }
      if (over()) yield;
    }
  }

  bayLine(o, u, v0, v1, z, c) {
    const [x0, y0] = o.toW(u, v0), [x1, y1] = o.toW(u, v1);
    this.N.seg(x0, y0, x1, y1, 0.13, z, c);
  }

  lotLine(o, inside, u0, v0, u1, v1, width, z, c) {
    const du = u1 - u0, dv = v1 - v0, length = Math.hypot(du, dv);
    if (!(length > 0.1)) return;
    const steps = Math.ceil(length / 0.75), lu = -dv / length * width / 2, lv = du / length * width / 2;
    for (let i = 0; i <= steps; i++) {
      const u = u0 + du * i / steps, v = v0 + dv * i / steps;
      if (!inside(u - lu, v - lv) || !inside(u, v) || !inside(u + lu, v + lv)) return;
    }
    const [x0, y0] = o.toW(u0, v0), [x1, y1] = o.toW(u1, v1);
    this.N.at((x0 + x1) / 2, (y0 + y1) / 2);
    this.N.seg(x0, y0, x1, y1, width, z, c);
  }
}

/** low-poly car: body + glazed cabin (vans / SUVs are a single taller box) */
export function car(N, x, y, z, fx, fy, r) {
  N.at(x, y);
  let w = r() * CAR_TOT, col = CAR_COLOURS[0][1];
  for (const [k, c] of CAR_COLOURS) { w -= k; if (w <= 0) { col = c; break; } }
  col = shade(col, 0.92 + r() * 0.14);
  const t = r();
  if (t < 0.12) {
    N.box(x, y, z + 0.22, z + 1.75, 2.4, 0.95, fx, fy, col, { sides: [col, shade(col, 0.85), col, shade(col, 0.85)] });
    carLights(N, x, y, z, fx, fy, 2.4);
    return;
  }
  const L = t < 0.4 ? 2.0 : 2.25;
  N.box(x, y, z + 0.2, z + 0.85, L, 0.88, fx, fy, col);
  N.box(x - fx * 0.2, y - fy * 0.2, z + 0.85, z + 1.36, L * 0.52, 0.8, fx, fy, GLASS, { top: col });
  carLights(N, x, y, z, fx, fy, L);
}

function carLights(N, x, y, z, fx, fy, halfLength) {
  const lx = -fy * 0.66, ly = fx * 0.66;
  const ax = x + fx * (halfLength + 0.015), ay = y + fy * (halfLength + 0.015);
  const bx = x - fx * (halfLength + 0.015), by = y - fy * (halfLength + 0.015);
  N.wall(ax - lx, ay - ly, ax + lx, ay + ly, z + 0.54, z + 0.66, [244, 235, 196]);
  N.wall(bx + lx, by + ly, bx - lx, by - ly, z + 0.54, z + 0.66, [174, 52, 44]);
}

export function tree(N, x, y, r, P) {
  const s = 0.75 + r() * 0.6;
  const greens = [P.tree, shade(P.tree, 1.15), shade(P.tree, 0.86), shade(P.tree, 1.04)];
  const c = greens[Math.floor(r() * greens.length)];
  N.at(x, y);
  N.box(x, y, 0.1, 1.5 * s, 0.16 * s, 0.16 * s, 1, 0, [96, 74, 54], { noTop: true });
  const a0 = r() * Math.PI;
  if (r() < 0.2) {
    N.frustum(x, y, 1.1 * s, 2.7 * s, 1.0 * s, 2.1 * s, 7, shade(c, 0.85), { a0, cap: false });
    N.frustum(x, y, 2.7 * s, 5.8 * s, 2.1 * s, 0, 7, c, { a0 });
  } else {
    // A compact broadleaf crown: three low-poly rings form a rounded silhouette without
    // adding separate leaf primitives, arbitrary new trees, or a wide canopy footprint.
    N.frustum(x, y, 1.1 * s, 2.4 * s, 0.75 * s, 1.95 * s, 6, shade(c, 0.84), { a0, cap: false });
    N.frustum(x, y, 2.4 * s, 4.0 * s, 1.95 * s, 1.8 * s, 6, c, { a0, cap: false });
    N.frustum(x, y, 4.0 * s, 5.35 * s, 1.8 * s, 0, 6, shade(c, 1.08), { a0 });
  }
}

export function trees(N, layout, P, stats, bIdx, max = 4000) {
  for (const _ of treesJob(N, layout, P, stats, bIdx, max)) { /* drain */ }
}

/** generator form of trees(): yields whenever over() reports the frame budget is spent */
export function* treesJob(N, layout, P, stats, bIdx, max = 4000, over = () => false) {
  const r = rng(hash2(layout.ap?.lat || 0, layout.ap?.lon || 0));
  let n = 0;
  stats.trees = 0;
  for (const [x, y] of layout.trees || []) {
    if (n >= max) break;
    if (!Number.isFinite(x) || !Number.isFinite(y) || bIdx.hit(x, y)) continue;
    tree(N, x, y, r, P); n++;
    if ((n & 15) === 0 && over()) yield;
  }
  for (const row of layout.treeRows || []) {
    for (let i = 0; i < row.length - 1 && n < max; i++) {
      const [ax, ay] = row[i], [bx, by] = row[i + 1], L = Math.hypot(bx - ax, by - ay);
      if (!Number.isFinite(L)) continue;
      for (let d = 0; d < L && n < max; d += 6.5) {
        const x = ax + ((bx - ax) * d) / L + (r() - 0.5) * 1.5, y = ay + ((by - ay) * d) / L + (r() - 0.5) * 1.5;
        if (bIdx.hit(x, y)) continue;
        tree(N, x, y, r, P); n++;
        if ((n & 15) === 0 && over()) yield;
      }
    }
  }
  stats.trees = n;
}
