// Airfield furniture beside the runways: ILS localizer antenna arrays beyond the stop end,
// glideslope masts abeam the touchdown zone, equipment shelters, approach-light stanchions and
// windsocks (striped cones pointing downwind; rebuilt when the reported wind changes).
const GREY = [188, 190, 194], WHITE = [232, 232, 228], ROOF = [120, 124, 130], CONC = [170, 168, 162];

/** runway frame helper: X along the runway from rw.a, Y to the left (rw.v) */
const R = (rw, X, Y) => [rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y];

function shelter(M, x, y, fx, fy) {
  M.at(x, y);
  M.box(x, y, 0, 2.6, 1.6, 1.2, fx, fy, WHITE, { top: ROOF });
  M.box(x + fy * 1.25, y - fx * 1.25, 0.6, 1.4, 0.5, 0.06, fx, fy, [150, 152, 156]); // AC unit on the side
}

/**
 * M: body mesh, N: near mesh. blocked(x, y) -> true on pavement/buildings (furniture is moved
 * outward until clear). Returns counts.
 */
export function ilsFurniture(M, N, ap, blocked) {
  let loc = 0, gs = 0;
  for (const rw of ap.runways) {
    if (!rw.paved || rw.lenLocal < 1200) continue;
    const ils = rw.als === "alsf2" || rw.als === "malsr" || ap.size === 3;
    if (!ils) continue;
    const Lr = rw.lenLocal, w = rw.widthM;
    for (const end of rw.ends) {
      const isLE = end.key === "le", sg = isLE ? 1 : -1;
      const disp = Math.min(end.disp || 0, Lr * 0.4);
      const thrX = isLE ? disp : Lr - disp;
      // localizer: ~300 m beyond the stop end, across the extended centreline
      const X = (isLE ? Lr : 0) + sg * 300;
      const n = ap.size === 3 ? 24 : 14, sp = 2.3, span = (n - 1) * sp;
      const [cx, cy] = R(rw, X, 0);
      if (!blocked(cx, cy)) {
        M.at(cx, cy); N.at(cx, cy);
        M.box(cx, cy, 0, 0.35, 1.0, span / 2 + 1.2, rw.u[0], rw.u[1], CONC);
        for (let k = 0; k < n; k++) {
          const Y = -span / 2 + k * sp;
          const [x, y] = R(rw, X, Y);
          N.box(x, y, 0.35, 2.9, 0.06, 0.06, rw.u[0], rw.u[1], GREY);
          for (const z of [1.6, 2.6]) N.box(x, y, z, z + 0.08, 0.75, 0.05, rw.u[0], rw.u[1], GREY);
        }
        const [sx, sy] = R(rw, X + sg * 12, span / 2 + 14);
        if (!blocked(sx, sy)) shelter(M, sx, sy, rw.u[0], rw.u[1]);
        loc++;
      }
      // glideslope: on the pilot's left ~120 m from the centreline, ~300 m past the threshold
      const Xg = thrX + sg * 300;
      for (const lat of [120, 150, 185]) {
        const Y = sg * (w / 2 + lat - w / 2);
        const [gx, gy] = R(rw, Xg, Y);
        if (blocked(gx, gy)) continue;
        N.at(gx, gy); M.at(gx, gy);
        const fx = -rw.v[0] * sg, fy = -rw.v[1] * sg; // antennas face the runway
        M.box(gx, gy, 0, 14, 0.28, 0.28, fx, fy, [206, 70, 56], { top: WHITE, sides: [WHITE, [206, 70, 56], WHITE, [206, 70, 56]] });
        for (const z of [4.5, 8.5, 12.5]) N.box(gx + fx * 0.45, gy + fy * 0.45, z - 0.7, z + 0.7, 0.12, 0.45, fx, fy, GREY);
        const [sx, sy] = R(rw, Xg - sg * 8, Y + sg * 6);
        shelter(M, sx, sy, rw.u[0], rw.u[1]);
        gs++;
        break;
      }
    }
  }
  return { localizers: loc, glideslopes: gs };
}

/** thin grey stanchions under elevated approach lights. pts: [x, y, h] */
export function approachPoles(N, pts) {
  for (const [x, y, h] of pts) {
    if (!(h > 1.6)) continue;
    N.at(x, y);
    N.box(x, y, 0, h - 0.12, 0.05, 0.05, 1, 0, [150, 152, 156], { noTop: true });
  }
}

/** windsock: pole + 5-band orange/white cone pointing downwind (droops in light wind) */
export function windsock(W, x, y, windFrom, spdKt) {
  W.at(x, y);
  const zt = 6.2;
  W.frustum(x, y, 0, zt + 0.3, 0.1, 0.07, 6, [210, 212, 214], { cap: true });
  W.frustum(x, y, 0, 0.3, 0.5, 0.45, 8, [150, 150, 150], { cap: true });
  const to = ((windFrom ?? 240) + 180) * Math.PI / 180;
  const droop = Math.max(0, 1 - (spdKt ?? 8) / 15) * 55 * Math.PI / 180;
  const ax = Math.sin(to) * Math.cos(droop), ay = Math.cos(to) * Math.cos(droop), az = -Math.sin(droop);
  // basis perpendicular to the axis
  let e1x = -ay, e1y = ax, e1z = 0;
  const l1 = Math.hypot(e1x, e1y) || 1; e1x /= l1; e1y /= l1;
  const e2x = ay * e1z - az * e1y, e2y = az * e1x - ax * e1z, e2z = ax * e1y - ay * e1x;
  const len = 3.6, seg = 5, sides = 10, r0 = 0.45, r1 = 0.2;
  const ring = (k) => {
    const t = k / seg, r = r0 + (r1 - r0) * t, d = 0.25 + len * t;
    const c = [x + ax * d, y + ay * d, zt + az * d];
    const out = [];
    for (let i = 0; i <= sides; i++) {
      const a = (i / sides) * 2 * Math.PI, ca = Math.cos(a), sa = Math.sin(a);
      const nx = e1x * ca + e2x * sa, ny = e1y * ca + e2y * sa, nz = e1z * ca + e2z * sa;
      out.push([[c[0] + nx * r, c[1] + ny * r, c[2] + nz * r], [nx, ny, nz]]);
    }
    return out;
  };
  let prev = ring(0);
  for (let k = 1; k <= seg; k++) {
    const cur = ring(k), col = k % 2 ? [238, 104, 34] : [240, 240, 236];
    for (let i = 0; i < sides; i++) {
      const n = prev[i][1].map((v, j) => (v + prev[i + 1][1][j]) / 2);
      W.quad(prev[i][0], prev[i + 1][0], cur[i + 1][0], cur[i][0], n, col);
    }
    prev = cur;
  }
  // mounting ring
  W.frustum(x + ax * 0.25, y + ay * 0.25, zt - 0.05, zt + 0.05, r0 + 0.04, r0 + 0.04, 10, [90, 90, 92]);
}

/** windsock positions: OSM nodes, else one per runway end beside the touchdown zone */
export function windsockSpots(ap, layout) {
  if (layout.windsocks?.length) return layout.windsocks.filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const out = [];
  for (const rw of ap.runways) {
    if (!rw.paved || rw.lenLocal < 800) continue;
    for (const end of rw.ends) {
      const isLE = end.key === "le", sg = isLE ? 1 : -1;
      out.push(R(rw, (isLE ? 0 : rw.lenLocal) + sg * 260, sg * (rw.widthM / 2 + 75)));
    }
  }
  return out;
}
