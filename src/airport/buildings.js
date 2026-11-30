// Procedural building detail from OSM footprints: per-class facades (terminal curtain walls,
// office punched windows, ribbed cargo sheds with loading docks, hangars with arched / sawtooth
// roofs and big doors, open-deck parking garages), parapets with a dark trim, varied roof
// materials, gabled / hipped / pyramidal / dome roofs from roof:shape, carports and canopies,
// rooftop clutter (HVAC, vents, solar arrays, skylights, stair huts), and the control tower.
// Everything is deterministic per building (seeded by OSM id / centroid).
import { ST, rgb, shade, mixc, rng, hash2, signedArea } from "./mesh.js";

const D2R = Math.PI / 180;

// ------------------------------------------------------------------ geometry helpers
/** cleaned CCW ring (dupes / collinear points removed) or null */
export function prepRing(pts, minSeg = 0.3) {
  const p = [];
  for (const q of pts || []) {
    if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) continue;
    if (p.length && Math.hypot(p.at(-1)[0] - q[0], p.at(-1)[1] - q[1]) < minSeg) continue;
    p.push([q[0], q[1]]);
  }
  while (p.length > 3 && Math.hypot(p[0][0] - p.at(-1)[0], p[0][1] - p.at(-1)[1]) < minSeg) p.pop();
  // drop collinear / spike vertices
  for (let pass = 0; pass < 2 && p.length > 3; pass++) {
    for (let i = 0; i < p.length && p.length > 3;) {
      const a = p[(i - 1 + p.length) % p.length], b = p[i], c = p[(i + 1) % p.length];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      const cross = (ux * vy - uy * vx) / (lu * lv || 1), dot = (ux * vx + uy * vy) / (lu * lv || 1);
      if ((Math.abs(cross) < 0.035 && dot > 0) || dot < -0.98) p.splice(i, 1); else i++;
    }
  }
  if (p.length < 3) return null;
  const a = signedArea(p);
  if (!(Math.abs(a) > 4)) return null;
  if (a < 0) p.reverse();
  return p;
}

/** minimum-area oriented rectangle aligned with one of the ring's edges */
export function obb(ring) {
  let best = null;
  const seen = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < 0.5) continue;
    let ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    ang = ((ang % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
    if (seen.some(s => Math.abs(s - ang) < 0.004)) continue;
    seen.push(ang);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of ring) { const u = x * ca + y * sa, v = -x * sa + y * ca; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { ang, ca, sa, u0, u1, v0, v1, area };
  }
  if (!best) return null;
  // long axis = u
  if (best.v1 - best.v0 > best.u1 - best.u0) {
    const ang = best.ang + Math.PI / 2, ca = Math.cos(ang), sa = Math.sin(ang);
    best = { ang, ca, sa, u0: best.v0, u1: best.v1, v0: -best.u1, v1: -best.u0, area: best.area };
  }
  const uc = (best.u0 + best.u1) / 2, vc = (best.v0 + best.v1) / 2;
  best.ox = uc * best.ca - vc * best.sa;
  best.oy = uc * best.sa + vc * best.ca;
  best.L = best.u1 - best.u0;
  best.W = best.v1 - best.v0;
  // centred frame: u in [-L/2, L/2], v in [-W/2, W/2]
  best.toW = (u, v) => [best.ox + u * best.ca - v * best.sa, best.oy + u * best.sa + v * best.ca];
  return best;
}

/** inward offset of a CCW ring by d (mitred, clamped); null when it collapses */
export function insetRing(ring, d) {
  const n = ring.length, out = [];
  for (let i = 0; i < n; i++) {
    const p = ring[(i - 1 + n) % n], c = ring[i], q = ring[(i + 1) % n];
    let e1x = c[0] - p[0], e1y = c[1] - p[1], e2x = q[0] - c[0], e2y = q[1] - c[1];
    const l1 = Math.hypot(e1x, e1y) || 1, l2 = Math.hypot(e2x, e2y) || 1;
    e1x /= l1; e1y /= l1; e2x /= l2; e2y /= l2;
    const n1x = -e1y, n1y = e1x, n2x = -e2y, n2y = e2x; // inward (left) normals
    let bx = n1x + n2x, by = n1y + n2y;
    const bl = Math.hypot(bx, by);
    if (bl < 1e-6) { bx = n1x; by = n1y; } else { bx /= bl; by /= bl; }
    const cosH = bx * n1x + by * n1y;
    const m = d / Math.max(cosH, 0.35);
    out.push([c[0] + bx * m, c[1] + by * m]);
  }
  const a0 = signedArea(ring), a1 = signedArea(out);
  if (!(a1 > 0) || a1 < a0 * 0.25) return null;
  // reject self-crossing insets on thin parts: every inset edge must keep its direction
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n], c = out[i], e = out[(i + 1) % n];
    if ((b[0] - a[0]) * (e[0] - c[0]) + (b[1] - a[1]) * (e[1] - c[1]) <= 0) return null;
  }
  return out;
}

export function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * pointInPoly as a reusable tester for one (large) ring: edges are bucketed into horizontal bands,
 * a query only walks the band containing y. Exactly the same parity result as pointInPoly (every
 * edge that straddles y lies in that band), so placements are unchanged - just O(edges / bands).
 */
export function ringTester(poly) {
  const n = poly.length;
  if (n < 24) return (x, y) => pointInPoly(x, y, poly);
  let y0 = Infinity, y1 = -Infinity;
  for (const p of poly) { if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  if (!(y1 > y0)) return (x, y) => pointInPoly(x, y, poly);
  const B = Math.min(256, Math.ceil(n / 2)), h = (y1 - y0) / B;
  const band = v => Math.min(B - 1, Math.max(0, Math.floor((v - y0) / h)));
  const bands = Array.from({ length: B }, () => []);
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = poly[i][1], b = poly[j][1];
    for (let k = band(Math.min(a, b)), k1 = band(Math.max(a, b)); k <= k1; k++) bands[k].push(i, j);
  }
  return (x, y) => {
    if (!(y >= y0 && y <= y1)) return false;
    const e = bands[band(y)];
    let inside = false;
    for (let q = 0; q < e.length; q += 2) {
      const [xi, yi] = poly[e[q]], [xj, yj] = poly[e[q + 1]];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
}

const pick = (r, arr) => arr[Math.min(arr.length - 1, Math.floor(r() * arr.length))];
function wpick(r, list) { // [[weight, value], ...]
  let tot = 0;
  for (const [w] of list) tot += w;
  let x = r() * tot;
  for (const [w, v] of list) { x -= w; if (x <= 0) return v; }
  return list.at(-1)[1];
}
function cssBytes(s) {
  if (typeof s !== "string") return null;
  const named = { white: [236, 236, 232], grey: [150, 150, 150], gray: [150, 150, 150], silver: [190, 192, 196], black: [50, 50, 52], red: [170, 60, 50], brown: [120, 84, 60], blue: [70, 100, 150], green: [80, 120, 70], yellow: [220, 200, 120], beige: [214, 200, 170], darkgrey: [90, 92, 96], darkgray: [90, 92, 96], lightgrey: [200, 200, 200], lightgray: [200, 200, 200] };
  const k = s.trim().toLowerCase();
  if (named[k]) return named[k];
  const m = k.match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split("").map(c => c + c).join("");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// ------------------------------------------------------------------ palette
/** byte colours derived from the live airport palette C (Cesium.Color values) */
export function detailPalette(C) {
  const P = {};
  for (const [k, v] of Object.entries(C)) P[k] = rgb(v);
  return P;
}

// ------------------------------------------------------------------ classification
export function classify(b, A, H) {
  const t = (b.b || "").toLowerCase();
  if (b.kind === "tower") return "tower";
  if (b.kind === "terminal" || t === "terminal" || t === "airport_terminal" || t === "train_station" || t === "transportation") return b.kind === "hangar" ? "hangar" : "terminal";
  if (b.kind === "hangar" || t === "hangar") return "hangar";
  if (b.kind === "parking" || t === "parking") return "garage";
  if (t === "carport" || t === "roof") return "canopy";
  if (t === "storage_tank" || t === "silo") return "tank";
  if (t === "bridge") return "bridge";
  if (/^(house|detached|semidetached_house|residential|bungalow|hut|cabin|farm)$/.test(t)) return "house";
  if (/^(warehouse|industrial|manufacture|storage|depot|logistics|cargo|shed|garages|garage|construction)$/.test(t)) return A > 120 ? "shed" : "service";
  if (/^(office|commercial|hotel|retail|government|public|civic|hospital|school|university|mosque|church|apartments|dormitory)$/.test(t)) return "office";
  if (A > 2500 && H <= 20) return "shed";
  if ((b.lv || 0) >= 3 || H >= 13) return "office";
  if (A > 900) return "shed";
  return "service";
}

// ------------------------------------------------------------------ buildings
/**
 * Add one OSM building. M = body mesh (always drawn), N = near-detail mesh (roof clutter, doors,
 * lamps; distance-limited). ctx: { P (palette bytes), apronDir(x, y) -> [dx, dy] | null,
 * lot(ring, z, seed) (paints bays + parks cars on a deck), stats }
 */
export function addBuilding(M, N, b, ctx) {
  if (b.outline) return;
  const ring = prepRing(b.pts);
  if (!ring) return;
  const A = signedArea(ring);
  if (A < 6) return;
  const o = obb(ring);
  if (!o) return;
  const P = ctx.P;
  const seed = hash2(b.id != null ? b.id % 1e7 : o.ox, b.id != null ? Math.floor(b.id / 1e7) : o.oy);
  const r = rng(seed);
  const sf = r();
  let z0 = Math.max(0, Number.isFinite(b.minH) ? b.minH : 0);
  let H = Number.isFinite(b.h) ? b.h : 8;
  const cls = classify(b, A, H);
  if (cls === "tower" && b.part && z0 > 8) return towerCab(M, N, ring, o, z0, H, ctx.P);
  if (cls === "tower" && A < 900 && !b.part) return; // the tower model stands there
  if (cls === "bridge" && z0 < 2) return; // skybridges without min_height would block the roads
  if (cls === "tower") H = Math.min(H, 12);
  if (cls === "canopy") { H = Math.min(H, b.lv ? H : 4.2); z0 = Math.max(z0, H - 0.35); }
  if (H - z0 < 2.2 && cls !== "canopy") H = z0 + 2.6;
  M.at(o.ox, o.oy);
  N.at(o.ox, o.oy);
  ctx.stats.buildings++;
  const roofTag = (b.roof || "").toLowerCase();
  const rect = A / Math.max(1, o.L * o.W);

  // ---- wall + roof materials per class
  let wallS = ST.service, wall, roofS = ST.roofFlat, roof, ph = 0.7;
  switch (cls) {
    case "terminal":
      wallS = ST.terminal; ph = 1.3;
      wall = pick(r, [P.facadeLight, P.wall, mixc(P.facadeLight, P.wall, 0.5), mixc(P.facadeLight, P.concrete, 0.4)]);
      [roofS, roof] = wpick(r, [[6, [ST.roofFlat, P.roofMembrane]], [3, [ST.roofFlat, P.roofConcrete]], [2, [ST.roofMetal, P.roofMetal]]]);
      break;
    case "office":
      wallS = ST.office; ph = 1.0;
      wall = pick(r, [P.facadeLight, P.facadeWarm, P.concrete, P.wall, mixc(P.wall, P.facadeWarm, 0.5), mixc(P.facadeLight, P.glass, 0.25)]);
      [roofS, roof] = wpick(r, [[3, [ST.roofGravel, P.roofGravel]], [3, [ST.roofFlat, P.roofConcrete]], [2, [ST.roofGreen, P.roofGreen]], [2, [ST.roofFlat, P.roofMembrane]]]);
      break;
    case "shed":
      wallS = ST.shed; ph = 0.6;
      wall = pick(r, [P.cladding, P.facadeLight, P.claddingDark, P.wall, mixc(P.cladding, P.facadeWarm, 0.6), P.cladding, mixc(P.cladding, [120, 140, 160], 0.35)]);
      [roofS, roof] = wpick(r, [[5, [ST.roofMetal, P.roofMetal]], [3, [ST.roofFlat, P.roofMembrane]], [2, [ST.roofFlat, P.roofConcrete]], [1, [ST.roofGravel, P.roofGravel]]]);
      break;
    case "hangar":
      wallS = ST.hangarWall; ph = 0.5;
      wall = pick(r, [P.hangarWall, P.cladding, P.facadeLight, mixc(P.hangarWall, [110, 130, 150], 0.3)]);
      [roofS, roof] = [ST.roofMetal, pick(r, [P.hangarRoof, P.roofMetal, P.roofMembrane])];
      break;
    case "garage":
      wallS = ST.garage; ph = 1.1; wall = P.concrete; roofS = ST.deck; roof = P.deck;
      break;
    case "house":
      wallS = ST.service; wall = pick(r, [P.facadeWarm, P.facadeLight, [196, 160, 130], P.concrete]);
      roof = pick(r, [[150, 74, 58], [96, 92, 96], [120, 86, 70], P.roofMetal]); roofS = ST.roofMetal; ph = 0;
      break;
    default:
      wallS = ST.service; ph = 0.6;
      wall = pick(r, [P.facadeLight, P.facadeWarm, P.concrete, P.wall, P.cladding]);
      [roofS, roof] = wpick(r, [[4, [ST.roofFlat, P.roofConcrete]], [3, [ST.roofGravel, P.roofGravel]], [3, [ST.roofMetal, P.roofMetal]], [2, [ST.roofFlat, P.roofMembrane]]]);
  }
  // slender parts (tower shafts, chimneys): plain concrete, no window bands
  if (H - z0 > 2.5 * Math.sqrt(A) && A < 2500 && cls !== "garage") { wallS = ST.plain; wall = P.tower; ph = Math.min(ph, 0.6); }
  wall = cssBytes(b.wcol) || shade(wall, 0.94 + 0.1 * r());
  roof = cssBytes(b.rcol) || shade(roof, 0.92 + 0.12 * r());
  const trim = mixc(shade(wall, 0.5), P.parapetTrim, 0.5);
  const frame = { ox: o.ox, oy: o.oy, ca: o.ca, sa: o.sa };
  // terminal facades facing an apron are the airside concourse (brightly lit at night): flag +1
  const wallSeed = cls === "terminal" && wallS === ST.terminal && ctx.onApron !== null ? (a, b) => (airsideEdge(a, b, ctx) ? 1 : 0) + 0.25 + sf * 0.5 : sf;

  // ---- special forms
  if (cls === "canopy") return canopy(M, N, ring, o, z0, H, roof, P, r, ctx);
  if (cls === "tank" && rect > 0.7 && rect < 0.82 && Math.abs(o.L - o.W) < o.L * 0.15) {
    const R = (o.L + o.W) / 4;
    M.frustum(o.ox, o.oy, z0, H, R, R, 20, wall, { s: ST.shed, seed: sf });
    M.frustum(o.ox, o.oy, H, H + R * 0.15, R, R * 0.6, 20, shade(wall, 1.05), { cap: true });
    return;
  }
  const isRect = rect > 0.86 && o.W > 6;
  const roundish = rect > 0.72 && rect < 0.83 && Math.abs(o.L - o.W) < o.L * 0.15;
  if (roofTag === "dome" || roofTag === "onion" || (roofTag === "round" && roundish)) {
    const R = Math.min(o.L, o.W) / 2, rh = Math.min(b.rh || R * 0.6, R);
    const eave = Math.max(z0 + 2, H - rh);
    walls(M, ring, z0, eave, wall, wallS, wallSeed);
    M.cap(ring, eave, roof, roofS, sf, frame);
    const n = 6;
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI / 2, a1 = ((k + 1) / n) * Math.PI / 2;
      M.frustum(o.ox, o.oy, eave + Math.sin(a0) * rh, eave + Math.sin(a1) * rh, R * Math.cos(a0), R * Math.cos(a1), 20, roof, { s: ST.roofMetal, seed: sf });
    }
    return;
  }
  if (cls === "hangar" && isRect && o.L > 14) return hangar(M, N, ring, o, z0, H, wall, roof, P, r, sf, ctx, roofTag);
  if (isRect && (roofTag === "round" || roofTag === "gambrel")) return hangar(M, N, ring, o, z0, H, wall, roof, P, r, sf, ctx, "round");
  if (isRect && (roofTag === "gabled" || roofTag === "hipped" || roofTag === "half-hipped" || roofTag === "saltbox" || (cls === "house" && !roofTag))) {
    return pitched(M, ring, o, z0, H, wall, wallS, roof, sf, roofTag === "hipped" || roofTag === "half-hipped" ? "hipped" : "gabled", b.rh, trim);
  }
  if (roofTag === "pyramidal" && rect > 0.8) {
    const rh = Math.min(b.rh || Math.min(o.L, o.W) * 0.3, H - z0 - 2);
    walls(M, ring, z0, H - rh, wall, wallS, sf);
    pyramid(M, ring, o.ox, o.oy, H - rh, H, roof, sf);
    return;
  }

  // ---- generic flat-roofed block: walls, parapet with dark trim, roof, rooftop clutter
  const big = A > 140 && cls !== "house";
  const inner = big && ph > 0 ? insetRing(ring, cls === "garage" ? 0.3 : 0.4) : null;
  if (inner) {
    const top = H - ph;
    walls(M, ring, z0, top, wall, wallS, wallSeed);
    parapet(M, ring, inner, top, H, wall, trim);
    M.cap(inner, top, roof, roofS, sf, frame);
  } else {
    const tb = Math.min(0.4, (H - z0) * 0.1);
    walls(M, ring, z0, H - tb, wall, wallS, wallSeed);
    walls(M, ring, H - tb, H, trim, ST.plain, 0);
    M.cap(ring, H, roof, roofS, sf, frame);
  }
  if (z0 > 0.5) M.cap(ring, z0, shade(wall, 0.6), ST.plain, 0, null, true);
  const roofZ = inner ? H - ph : H;
  const roofRing = inner || ring;
  if (cls === "terminal" && H - z0 > 4.5) terminalFrontage(N, ring, z0, roofZ, P, ctx);
  if (cls === "garage") {
    ctx.lot?.(roofRing, roofZ, seed, true);
    // stair / lift cores
    for (const [fu, fv] of [[-0.5, -0.5], [0.5, 0.5]]) {
      const [x, y] = o.toW(fu * (o.L - 8), fv * (o.W - 6));
      if (pointInPoly(x, y, roofRing)) M.box(x, y, roofZ, roofZ + 3.2, 2.6, 2.2, o.ca, o.sa, shade(wall, 0.95), { top: shade(wall, 0.85), s: ST.service, ts: 0, seed: sf });
    }
    return;
  }
  if (cls === "shed" && A > 700) loadingDocks(N, ring, o, z0, ctx, r, sf);
  if (A > 90 && cls !== "house") roofClutter(N, roofRing, o, roofZ, cls, A, r, P, roof, roofS, wall);
}

/** walls around a ring; seed: number, or fn(a, b) -> per-edge seed (terminal airside flag) */
function walls(M, ring, z0, z1, col, s, seed) {
  if (!(z1 > z0 + 0.01)) return;
  let u = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    M.wall(a[0], a[1], b[0], b[1], z0, z1, col, s, typeof seed === "function" ? seed(a, b) : seed, u);
    u += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
}

/** does the wall a->b (CCW ring: outside on the right) face an apron? (airside facade) */
function airsideEdge(a, b, ctx) {
  const t0 = performance.now();
  const r = airsideTest(a, b, ctx);
  if (ctx.stats) ctx.stats.airsideMs = (ctx.stats.airsideMs || 0) + performance.now() - t0;
  return r;
}
function airsideTest(a, b, ctx) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
  if (!(L > 0.5)) return false;
  const nx = dy / L, ny = -dx / L;
  if (ctx.onApron) {
    for (const t of [0.2, 0.5, 0.8]) for (const d of [12, 30, 55]) {
      if (ctx.onApron(a[0] + dx * t + nx * d, a[1] + dy * t + ny * d)) return true;
    }
    return false;
  }
  const dir = ctx.apronDir?.((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  return !!dir && nx * dir[0] + ny * dir[1] > 0.25 * Math.hypot(dir[0], dir[1]);
}

/** parapet: outer band, dark trim cap, inner face */
function parapet(M, ring, inner, top, H, wall, trim) {
  const n = ring.length, outer = shade(wall, 0.96), innerC = shade(wall, 0.82);
  const lip = Math.min(0.16, (H - top) * 0.25), cap = mixc(trim, wall, 0.28);
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n], c = inner[i], d = inner[(i + 1) % n];
    M.wall(a[0], a[1], b[0], b[1], top, H - lip, outer);
    M.wall(a[0], a[1], b[0], b[1], H - lip, H, trim);
    M.quad([a[0], a[1], H], [b[0], b[1], H], [d[0], d[1], H], [c[0], c[1], H], [0, 0, 1], cap);
    M.wall(d[0], d[1], c[0], c[1], top, H, innerC);
  }
}

/** Sparse structural framing on actual terminal edges; fine glass mullions stay in the shader. */
function terminalFrontage(N, ring, z0, top, P, ctx) {
  const edges = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L >= 12) edges.push({ a, b, L });
  }
  edges.sort((a, b) => b.L - a.L);
  let columns = 0, canopies = 0;
  const frame = mixc(P.facadeLight, P.parapetTrim, 0.22), inRing = ringTester(ring);
  for (const e of edges.slice(0, 8)) {
    const dx = (e.b[0] - e.a[0]) / e.L, dy = (e.b[1] - e.a[1]) / e.L, nx = dy, ny = -dx;
    const pitch = Math.max(8, e.L / 9), count = Math.max(1, Math.floor(e.L / pitch));
    for (let k = 1; k < count && columns < 36; k++, columns++) {
      const t = e.L * k / count, x = e.a[0] + dx * t + nx * 0.075, y = e.a[1] + dy * t + ny * 0.075;
      N.box(x, y, z0 + 0.55, top - 0.25, 0.085, 0.11, dx, dy, frame);
    }
    // A shallow entrance overhang on the landward face, without filling a concave recess.
    if (canopies >= 2 || e.L < 24 || z0 > 0.5) continue;
    const cx = (e.a[0] + e.b[0]) / 2, cy = (e.a[1] + e.b[1]) / 2, dir = ctx.apronDir?.(cx, cy);
    if (!dir || nx * dir[0] + ny * dir[1] >= -0.2 * Math.hypot(...dir)) continue;
    const hw = Math.min(6, e.L * 0.18), depth = 1.65;
    const clear = [-hw, 0, hw].every(t => !inRing(cx + dx * t + nx * (depth + 0.2), cy + dy * t + ny * (depth + 0.2)));
    if (!clear) continue;
    const h = z0 + Math.min(3.9, (top - z0) * 0.55), x = cx + nx * depth / 2, y = cy + ny * depth / 2;
    N.box(x, y, h, h + 0.2, hw, depth / 2, dx, dy, P.parapetTrim, { top: P.roofMembrane });
    for (const t of [-hw + 0.6, hw - 0.6]) N.box(cx + dx * t + nx * (depth - 0.25), cy + dy * t + ny * (depth - 0.25), z0, h, 0.09, 0.09, dx, dy, frame);
    canopies++;
  }
}

/** Exact rectangle containment, including narrow concave cuts between otherwise valid corners. */
function roofFootprint(ring, o) {
  const inside = ringTester(ring), bins = new Map(), step = 16;
  const local = ring.map(([x, y]) => { const dx = x - o.ox, dy = y - o.oy; return [dx * o.ca + dy * o.sa, -dx * o.sa + dy * o.ca]; });
  for (let i = 0; i < local.length; i++) {
    const a = local[i], b = local[(i + 1) % local.length], edge = { a, b, v0: Math.min(a[1], b[1]), v1: Math.max(a[1], b[1]) };
    for (let k = Math.floor(Math.min(a[0], b[0]) / step); k <= Math.floor(Math.max(a[0], b[0]) / step); k++) {
      if (!bins.has(k)) bins.set(k, []);
      bins.get(k).push(edge);
    }
  }
  return (u, v, hu, hv) => {
    for (const a of [-1, 1]) for (const b of [-1, 1]) if (!inside(...o.toW(u + a * hu, v + b * hv))) return false;
    const u0 = u - hu + 1e-5, u1 = u + hu - 1e-5, v0 = v - hv + 1e-5, v1 = v + hv - 1e-5;
    for (let k = Math.floor(u0 / step); k <= Math.floor(u1 / step); k++) for (const e of bins.get(k) || []) {
      if (e.v1 <= v0 || e.v0 >= v1) continue;
      let lo = 0, hi = 1;
      for (let axis = 0; axis < 2; axis++) {
        const d = e.b[axis] - e.a[axis], low = axis ? v0 : u0, high = axis ? v1 : u1;
        if (Math.abs(d) < 1e-9) { if (e.a[axis] <= low || e.a[axis] >= high) { hi = -1; break; } }
        else { const a = (low - e.a[axis]) / d, b = (high - e.a[axis]) / d; lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b)); }
      }
      if (hi > lo + 1e-7) return false;
    }
    return true;
  };
}

function pyramid(M, ring, cx, cy, z0, z1, col, seed) {
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    // normal of the triangle (a, b, apex)
    const v1 = [ex, ey, 0], v2 = [cx - a[0], cy - a[1], z1 - z0];
    let nx = v1[1] * v2[2] - v1[2] * v2[1], ny = v1[2] * v2[0] - v1[0] * v2[2], nz = v1[0] * v2[1] - v1[1] * v2[0];
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    const A = M.v(a[0], a[1], z0, nx, ny, nz, col, 0, 0, ST.roofMetal, seed);
    const B = M.v(b[0], b[1], z0, nx, ny, nz, col, Math.hypot(ex, ey), 0, ST.roofMetal, seed);
    const C = M.v(cx, cy, z1, nx, ny, nz, col, 0, 5, ST.roofMetal, seed);
    M.tri(A, B, C);
  }
}

/** pitched roof over the oriented rectangle (ridge along the long axis) */
function pitched(M, ring, o, z0, H, wall, wallS, roof, seed, kind, rh0, trim) {
  const rh = Math.min(rh0 || Math.max(1.5, Math.min(o.W * 0.32, 7)), Math.max(1, H - z0 - 2.4));
  const eave = H - rh;
  walls(M, ring, z0, eave, wall, wallS, seed);
  const hu = o.L / 2 + 0.4, hv = o.W / 2 + 0.4;
  const W = (u, v, z) => { const [x, y] = o.toW(u, v); return [x, y, z]; };
  const hip = kind === "hipped" ? Math.min(hv, hu * 0.45) : 0;
  const slope = Math.hypot(hv, rh);
  for (const s of [1, -1]) {
    // side plane: normal tilted toward +/- v
    const n = [-o.sa * s * rh / slope, o.ca * s * rh / slope, hv / slope];
    const p0 = W(-hu, s * hv, eave), p1 = W(hu, s * hv, eave), p2 = W(hu - hip, 0, H), p3 = W(-hu + hip, 0, H);
    if (s > 0) M.quad(p1, p0, p3, p2, n, roof, ST.roofMetal, seed, [hu, 0, -hu, 0, -hu + hip, slope, hu - hip, slope]);
    else M.quad(p0, p1, p2, p3, n, roof, ST.roofMetal, seed, [-hu, 0, hu, 0, hu - hip, slope, -hu + hip, slope]);
  }
  for (const s of [1, -1]) {
    const a = W(s * hu, -s * hv, eave), b = W(s * hu, s * hv, eave), c = W(s * (hu - hip), 0, H);
    if (hip > 0) {
      const sl = Math.hypot(hip, rh);
      const n = [o.ca * s * rh / sl, o.sa * s * rh / sl, hip / sl];
      M.tri(M.v(...a, ...n, roof, 0, 0, ST.roofMetal, seed), M.v(...b, ...n, roof, o.W, 0, ST.roofMetal, seed), M.v(...c, ...n, roof, o.W / 2, sl, ST.roofMetal, seed));
    } else {
      const n = [o.ca * s, o.sa * s, 0];
      M.tri(M.v(...a, ...n, wall, 0, eave, wallS, seed), M.v(...b, ...n, wall, o.W, eave, wallS, seed), M.v(...c, ...n, wall, o.W / 2, H, wallS, seed));
    }
  }
  // eaves trim line
  walls(M, ring, eave - 0.25, eave, trim, ST.plain, 0);
}

/** hangar: walls on the oriented rectangle, arched (default) / sawtooth / flat roof, big doors */
function hangar(M, N, ring, o, z0, H, wall, roof, P, r, seed, ctx, roofTag) {
  const hu = o.L / 2, hv = o.W / 2;
  const W = (u, v, z) => { const [x, y] = o.toW(u, v); return [x, y, z]; };
  const variant = roofTag === "round" ? "arch" : roofTag === "sawtooth" ? "saw" : roofTag === "flat" ? "flat"
    : wpick(r, [[6, "arch"], [o.L > 40 ? 2 : 0, "saw"], [2, "flat"]]);
  const rise = variant === "arch" ? Math.min(Math.max(2, o.W * 0.14), 12, (H - z0) * 0.4) : variant === "saw" ? 2.8 : 0;
  const eave = H - rise;
  const corners = [W(-hu, -hv, 0), W(hu, -hv, 0), W(hu, hv, 0), W(-hu, hv, 0)];
  // walls follow the actual footprint when it is close to the rectangle
  walls(M, corners.map(p => [p[0], p[1]]), z0, eave, wall, ST.hangarWall, seed);
  const trim = shade(wall, 0.55);
  if (variant === "arch") {
    const n = 10, prof = [];
    for (let k = 0; k <= n; k++) { const v = -hv + (2 * hv * k) / n; prof.push([v, eave + rise * (1 - (v / hv) ** 2)]); }
    let arc = 0;
    for (let k = 0; k < n; k++) {
      const [va, za] = prof[k], [vb, zb] = prof[k + 1];
      const dv = vb - va, dz = zb - za, l = Math.hypot(dv, dz);
      // outward normal of the segment in (v, z): (-dz, dv)/l -> world
      const nv = -dz / l, nz = dv / l;
      const n3 = [-o.sa * nv, o.ca * nv, nz];
      M.quad(W(hu, va, za), W(-hu, va, za), W(-hu, vb, zb), W(hu, vb, zb), n3, roof, ST.roofMetal, seed,
        [hu, arc, -hu, arc, -hu, arc + l, hu, arc + l]);
      arc += l;
    }
    for (const s of [1, -1]) {
      const nrm = [o.ca * s, o.sa * s, 0];
      const c = M.v(...W(s * hu, 0, eave), ...nrm, wall, 0, eave, ST.hangarWall, seed);
      for (let k = 0; k < n; k++) {
        const [va, za] = prof[k], [vb, zb] = prof[k + 1];
        const a = M.v(...W(s * hu, va, za), ...nrm, wall, va, za, ST.hangarWall, seed), b = M.v(...W(s * hu, vb, zb), ...nrm, wall, vb, zb, ST.hangarWall, seed);
        if (s > 0) M.tri(c, a, b); else M.tri(c, b, a);
      }
    }
    // eave edge beam
    for (const s of [1, -1]) M.box(...o.toW(0, s * (hv + 0.15)), eave - 0.6, eave + 0.05, hu, 0.3, o.ca, o.sa, trim);
  } else if (variant === "saw") {
    const T = 9;
    const nT = Math.max(2, Math.round(o.L / T)), t = o.L / nT;
    const sl = Math.hypot(t, rise);
    for (let k = 0; k < nT; k++) {
      const ua = -hu + k * t, ub = ua + t;
      const n3 = [-o.ca * rise / sl, -o.sa * rise / sl, t / sl];
      M.quad(W(ua, -hv, eave), W(ua, hv, eave), W(ub, hv, eave + rise), W(ub, -hv, eave + rise), n3, roof, ST.roofMetal, seed,
        [-hv, 0, hv, 0, hv, sl, -hv, sl]);
      // north-light glazing (vertical face toward +u)
      M.quad(W(ub, hv, eave), W(ub, -hv, eave), W(ub, -hv, eave + rise), W(ub, hv, eave + rise), [o.ca, o.sa, 0], P.skylight, ST.skylight, seed,
        [hv, eave, -hv, eave, -hv, eave + rise, hv, eave + rise]);
      for (const s of [1, -1]) {
        const nrm = [-o.sa * s, o.ca * s, 0];
        const a = M.v(...W(ua, s * hv, eave), ...nrm, wall, ua, eave, ST.hangarWall, seed);
        const b = M.v(...W(ub, s * hv, eave), ...nrm, wall, ub, eave, ST.hangarWall, seed);
        const c = M.v(...W(ub, s * hv, eave + rise), ...nrm, wall, ub, eave + rise, ST.hangarWall, seed);
        if (s > 0) M.tri(b, a, c); else M.tri(a, b, c);
      }
    }
  } else {
    const inner = insetRing(corners.map(p => [p[0], p[1]]), 0.35);
    if (inner) { parapet(M, corners.map(p => [p[0], p[1]]), inner, eave - 0.5, eave, wall, trim); M.cap(inner, eave - 0.5, roof, ST.roofMetal, seed, { ox: o.ox, oy: o.oy, ca: o.ca, sa: o.sa }); }
    else M.cap(corners.map(p => [p[0], p[1]]), eave, roof, ST.roofMetal, seed, { ox: o.ox, oy: o.oy, ca: o.ca, sa: o.sa });
  }
  // big doors on the long side facing the apron (+-v) or, for sawtooth/flat, possibly a gable end
  const dir = ctx.apronDir?.(o.ox, o.oy);
  let side = r() < 0.5 ? 1 : -1;
  if (dir) side = (-o.sa * dir[0] + o.ca * dir[1]) >= 0 ? 1 : -1;
  const doorH = Math.max(4, Math.min(eave - z0 - 1.2, 24));
  const dw = o.L * (0.72 + 0.16 * r());
  const doorCol = pick(r, [P.hangarDoor, shade(P.hangarDoor, 0.92), mixc(P.hangarDoor, [90, 120, 160], 0.35), mixc(P.hangarDoor, P.facadeLight, 0.5)]);
  const off = side * (hv + 0.14);
  const [p0, p1] = side > 0 ? [W(dw / 2, off, z0), W(-dw / 2, off, z0)] : [W(-dw / 2, off, z0), W(dw / 2, off, z0)];
  // door seed: integer part = door height (the shader places the lamp wash / open section with it)
  M.wall(p0[0], p0[1], p1[0], p1[1], z0, z0 + doorH, doorCol, ST.hangarDoor, Math.floor(doorH) + 0.25 + seed * 0.5, 0);
  // door header beam + lamps above the door, every 14 m from the door wall's start (as in the shader)
  M.box(...o.toW(0, side * (hv + 0.3)), z0 + doorH, z0 + doorH + 0.8, dw / 2 + 0.3, 0.3, o.ca, o.sa, trim);
  let k = 0;
  for (let s = 6; s <= dw - 5; s += 14, k++) {
    const u = side > 0 ? dw / 2 - s : s - dw / 2;
    const [x, y] = o.toW(u, side * (hv + 0.5));
    N.box(x, y, z0 + doorH + 1.2, z0 + doorH + 1.6, 0.35, 0.25, o.ca, o.sa, [210, 210, 200], { s: ST.lamp });
    // apron floodlight: glow at the lamp, light pool on the apron in front of the door (every other lamp)
    if (ctx.floods && k % 2 === 0) {
      const [px, py] = o.toW(u, side * (hv + 16));
      ctx.floods.push({ x, y, z: z0 + doorH + 1.4, px, py });
    }
  }
  // a few roof vents / extractors along the ridge
  if (variant !== "saw") {
    const nv = Math.min(8, Math.floor(o.L / 14));
    for (let k = 0; k < nv; k++) {
      const u = -hu + (k + 0.5) * (o.L / nv);
      const [x, y] = o.toW(u, (r() - 0.5) * 4);
      N.frustum(x, y, H - 0.3, H + 1.0, 0.7, 0.55, 8, P.hvac, { cap: true, capColor: shade(P.hvac, 0.7) });
    }
  }
}

/** carports / canopies: thin roof slab on posts */
function canopy(M, N, ring, o, z0, H, roof, P, r, ctx) {
  const col = shade(roof, 1.04);
  M.cap(ring, H, col, ST.roofMetal, r(), { ox: o.ox, oy: o.oy, ca: o.ca, sa: o.sa });
  M.cap(ring, Math.max(0.5, H - 0.3), shade(col, 0.6), ST.plain, 0, null, true);
  walls(M, ring, Math.max(0.5, H - 0.3), H, shade(col, 0.8), ST.plain, 0);
  // posts every ~8 m along the long axis on both long sides
  const nu = Math.max(1, Math.round(o.L / 8));
  for (let k = 0; k <= nu; k++) for (const s of [-0.4, 0.4]) {
    const [x, y] = o.toW(-o.L / 2 + 0.5 + (k * (o.L - 1)) / nu, s * o.W);
    if (!pointInPoly(x, y, ring)) continue;
    N.box(x, y, 0, H - 0.3, 0.12, 0.12, o.ca, o.sa, [120, 122, 126]);
  }
  ctx.lot?.(ring, 0.18, hash2(o.ox, o.oy), false, true);
}

/** loading docks on the longest wall(s) of a cargo shed: roller shutters, canopies, lamps */
function loadingDocks(N, ring, o, z0, ctx, r, seed) {
  const edges = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    edges.push({ a, b, L: Math.hypot(b[0] - a[0], b[1] - a[1]) });
  }
  edges.sort((p, q) => q.L - p.L);
  const nSides = r() < 0.4 ? 2 : 1;
  const shutter = pick(r, [[86, 92, 100], [150, 156, 162], [70, 96, 130], [200, 202, 204], [160, 70, 54]]);
  for (const e of edges.slice(0, nSides)) {
    if (e.L < 22) continue;
    const dx = (e.b[0] - e.a[0]) / e.L, dy = (e.b[1] - e.a[1]) / e.L, nx = dy, ny = -dx;
    const pitch = 4.8, n = Math.min(16, Math.floor((e.L - 8) / pitch));
    const start = (e.L - n * pitch) / 2;
    for (let k = 0; k < n; k++) {
      if (r() < 0.12) continue;
      const s0 = start + k * pitch + 0.9, s1 = s0 + 3.0;
      const x0 = e.a[0] + dx * s0 + nx * 0.08, y0 = e.a[1] + dy * s0 + ny * 0.08;
      const x1 = e.a[0] + dx * s1 + nx * 0.08, y1 = e.a[1] + dy * s1 + ny * 0.08;
      N.wall(x0, y0, x1, y1, z0, z0 + 3.4, shutter, ST.shutter, seed, 0);
      // dock canopy + lamp
      const cx = e.a[0] + dx * (s0 + 1.5) + nx * 0.7, cy = e.a[1] + dy * (s0 + 1.5) + ny * 0.7;
      N.box(cx, cy, z0 + 3.8, z0 + 4.0, 1.8, 0.65, dx, dy, [90, 94, 100]);
      if (k % 2 === 0) N.box(e.a[0] + dx * (s0 + 1.5) + nx * 0.25, e.a[1] + dy * (s0 + 1.5) + ny * 0.25, z0 + 4.2, z0 + 4.5, 0.25, 0.2, dx, dy, [220, 220, 210], { s: ST.lamp });
    }
  }
}

/** HVAC units, vents, solar arrays, skylights, stair huts scattered on a flat roof */
function roofClutter(N, ring, o, z, cls, A, r, P, roof, roofS, wall) {
  const occ = new Set();
  const fitsRoof = roofFootprint(ring, o);
  const CELL = 0.9;
  // pad: clearance kept around the item (inside the roof outline and against other items)
  const free = (u, v, hu, hv, mark, pad = 0.7) => {
    if (!fitsRoof(u, v, hu + pad, hv + pad)) return false;
    const keys = [];
    const cp = Math.min(pad, 0.5);
    for (let i = Math.floor((u - hu - cp) / CELL); i <= Math.floor((u + hu + cp) / CELL); i++) for (let j = Math.floor((v - hv - cp) / CELL); j <= Math.floor((v + hv + cp) / CELL); j++) {
      const k = i * 100003 + j;
      if (occ.has(k)) return false;
      keys.push(k);
    }
    if (mark !== false) for (const k of keys) occ.add(k);
    return true;
  };
  const hu = o.L / 2, hv = o.W / 2;
  const rnd = (a, b) => a + (b - a) * r();
  const green = roofS === ST.roofGreen;
  // skylights
  if ((cls === "terminal" && A > 1500) || (cls === "shed" && A > 2000 && r() < 0.55) || (cls === "office" && A > 1200 && r() < 0.25)) {
    if (cls === "shed") {
      const su = rnd(9, 14), sv = rnd(10, 16);
      let n = 0;
      for (let u = -hu + su / 2; u < hu - 3 && n < 40; u += su) for (let v = -hv + sv / 2; v < hv - 3 && n < 40; v += sv) {
        if (free(u, v, 1.6, 2.6)) { const [x, y] = o.toW(u, v); N.box(x, y, z, z + 0.6, 1.6, 2.6, o.ca, o.sa, shade(P.hvac, 0.9), { top: P.skylight, ts: ST.skylight }); n++; }
      }
    } else {
      const strips = Math.min(6, 1 + Math.floor(o.W / 30));
      for (let k = 0; k < strips; k++) {
        const v = -hv + ((k + 1) * o.W) / (strips + 1);
        const len = o.L * rnd(0.35, 0.7);
        for (let u0 = -len / 2; u0 < len / 2 - 4; u0 += 13) {
          const u = u0 + 6;
          if (free(u, v, 6, 1.3)) { const [x, y] = o.toW(u, v); N.box(x, y, z, z + 0.7, 6, 1.3, o.ca, o.sa, shade(P.hvac, 0.85), { top: P.skylight, ts: ST.skylight }); }
        }
      }
    }
  }
  // solar arrays: rows of tilted dark-blue panels covering a block of the roof
  const solar = !green && ((cls === "terminal" && A > 2500 && r() < 0.8) || (cls === "shed" && A > 1200 && r() < 0.4) || (cls === "office" && A > 700 && r() < 0.25) || (cls === "service" && A > 400 && r() < 0.12));
  if (solar) {
    // panels face the equator: low edge on the sunward side of the v axis
    const sgn = (o.ca >= 0 ? -1 : 1) * (1);
    const frac = cls === "shed" ? rnd(0.5, 0.9) : rnd(0.3, 0.6);
    const uA = -hu + 2 + r() * (1 - frac) * (o.L - 4), uB = uA + frac * (o.L - 4);
    const vA = -hv + 2, vB = hv - 2;
    const depth = 1.7, pitch = 2.7, segL = rnd(8, 14);
    let rows = 0;
    for (let v = vA + depth / 2; v < vB - depth / 2 && rows < 70; v += pitch) {
      for (let u = uA; u + 2 < uB; u += segL + 0.8) {
        const L = Math.min(segL, uB - u), uc = u + L / 2;
        if (!free(uc, v, L / 2, depth / 2 - 0.1, true, 0)) continue;
        panelRow(N, o, uc, v, L, depth, z, sgn, P);
        rows++;
      }
    }
  }
  // rooftop plant enclosures (screened mechanical yards) on big roofs
  const nP = cls === "terminal" || cls === "shed" || cls === "office" ? Math.min(10, Math.floor(A / 7000)) : 0;
  for (let k = 0, tries = 0; k < nP && tries < nP * 6; tries++) {
    const pu = rnd(4, 9), pv = rnd(3, 5.5), u = rnd(-hu + 4, hu - 4), v = rnd(-hv + 4, hv - 4);
    if (!free(u, v, pu, pv)) continue;
    const [x, y] = o.toW(u, v);
    const c = shade(P.hvac, 0.88);
    N.box(x, y, z, z + 2.6, pu, pv, o.ca, o.sa, c, { top: shade(P.hvac, 0.7), s: ST.shed, ts: ST.roofMetal, seed: r() });
    // units inside the screen poke out above it
    for (let q = 0; q < 2; q++) { const [ux, uy] = o.toW(u + (q ? 0.45 : -0.45) * pu, v); N.box(ux, uy, z + 2.6, z + 3.3, pu * 0.35, pv * 0.6, o.ca, o.sa, shade(P.hvac, 1.02)); }
    k++;
  }
  // HVAC / air handling units (some in rows), with fan housings
  const nH = green ? 2 : cls === "service" ? Math.floor(r() * 3) : Math.min(cls === "terminal" ? 70 : 28, Math.max(1, Math.round(A / (cls === "shed" ? 1000 : 600))));
  for (let k = 0, tries = 0; k < nH && tries < nH * 6; tries++) {
    const bu = rnd(1, cls === "service" ? 1.6 : 3.4), bv = rnd(0.8, 1.7), bh = rnd(1.1, 2.6);
    const u = rnd(-hu + 2, hu - 2), v = rnd(-hv + 2, hv - 2);
    const group = r() < 0.3 ? 3 : 1;
    let placed = 0;
    for (let g = 0; g < group; g++) {
      const uu = u + g * (bu * 2 + 1.2);
      if (!free(uu, v, bu, bv)) break;
      const [x, y] = o.toW(uu, v);
      const c = shade(P.hvac, 0.82 + r() * 0.22);
      N.box(x, y, z, z + bh, bu, bv, o.ca, o.sa, c, { top: shade(c, 1.06) });
      if (r() < 0.45) {
        const nf = bu > 1.8 ? 2 : 1;
        for (let f = 0; f < nf; f++) {
          const [fx, fy] = o.toW(uu + (nf === 2 ? (f ? 0.5 : -0.5) * bu : 0), v);
          const radius = Math.min(bv, bu / nf) * 0.75;
          N.frustum(fx, fy, z + bh, z + bh + 0.22, radius, radius, 10, shade(c, 0.8), { cap: true, capColor: [64, 73, 78] });
          for (const off of [-0.35, 0, 0.35]) {
            const span = radius * Math.sqrt(1 - off * off);
            N.seg(fx - o.ca * span - o.sa * radius * off, fy - o.sa * span + o.ca * radius * off, fx + o.ca * span - o.sa * radius * off, fy + o.sa * span + o.ca * radius * off, 0.045, z + bh + 0.235, shade(c, 1.1));
          }
        }
      }
      placed++;
    }
    if (placed) k++;
  }
  // small vents / exhaust stacks
  const nV = Math.min(12, Math.round(A / 600));
  for (let k = 0, tries = 0; k < nV && tries < nV * 4; tries++) {
    const u = rnd(-hu + 1.5, hu - 1.5), v = rnd(-hv + 1.5, hv - 1.5);
    if (!free(u, v, 0.4, 0.4)) continue;
    const [x, y] = o.toW(u, v);
    if (r() < 0.5) N.box(x, y, z, z + rnd(0.5, 1.1), 0.35, 0.35, o.ca, o.sa, shade(P.hvac, 0.75 + r() * 0.2));
    else N.frustum(x, y, z, z + rnd(0.8, 2.2), 0.25, 0.22, 6, shade(P.hvac, 0.7), { cap: true, capColor: [60, 60, 62] });
    k++;
  }
  // roof access stair hut
  if (A > 300 && cls !== "shed") {
    for (let t = 0; t < 8; t++) {
      const u = rnd(-hu + 3, hu - 3), v = rnd(-hv + 3, hv - 3);
      if (!free(u, v, 1.8, 1.4)) continue;
      const [x, y] = o.toW(u, v);
      N.box(x, y, z, z + 2.7, 1.8, 1.4, o.ca, o.sa, shade(wall, 0.92), { top: shade(roof, 0.9), s: ST.service, ts: 0, seed: r() });
      break;
    }
  }
}

function panelRow(N, o, uc, vc, L, depth, z, sgn, P) {
  const W = (u, v, zz) => { const [x, y] = o.toW(u, v); return [x, y, zz]; };
  const hl = L / 2, hd = depth / 2;
  const zl = z + 0.3, zh = z + 0.3 + depth * 0.22;
  // low edge at v = vc + sgn*hd
  const lowV = vc + sgn * hd, highV = vc - sgn * hd;
  const rise = zh - zl, sl = Math.hypot(depth, rise);
  const nv = sgn * rise / sl; // normal leans toward the low edge
  const n3 = [-o.sa * nv, o.ca * nv, depth / sl];
  const p0 = W(uc - hl, lowV, zl), p1 = W(uc + hl, lowV, zl), p2 = W(uc + hl, highV, zh), p3 = W(uc - hl, highV, zh);
  if (sgn > 0) N.quad(p1, p0, p3, p2, n3, P.solar, ST.solar, 0, [hl, 0, -hl, 0, -hl, sl, hl, sl]);
  else N.quad(p0, p1, p2, p3, n3, P.solar, ST.solar, 0, [-hl, 0, hl, 0, hl, sl, -hl, sl]);
  for (const v of [lowV, highV]) {
    const [x, y] = o.toW(uc, v);
    const h = v === lowV ? zl : zh;
    N.box(x, y, h, h + 0.035, hl, 0.025, o.ca, o.sa, P.parapetTrim);
  }
  // back face (frame)
  const b0 = W(uc - hl, highV, z), b1 = W(uc + hl, highV, z);
  const bn = [o.sa * sgn, -o.ca * sgn, 0];
  if (sgn > 0) N.quad(b0, b1, p2, p3, bn, [150, 154, 160]);
  else N.quad(b1, b0, p3, p2, bn, [150, 154, 160]);
}

/** control-tower cab mapped as a building:part: glazed walls, roof band, antennas */
function towerCab(M, N, ring, o, z0, H, P) {
  const g0 = z0 + 0.6, g1 = Math.max(g0 + 2, H - 1.3);
  walls(M, ring, z0, g0, shade(P.tower, 0.8), ST.plain, 0);
  walls(M, ring, g0, g1, P.cabWall, ST.cab, 0.5);
  walls(M, ring, g1, H, P.towerRoof, ST.plain, 0);
  M.cap(ring, H, shade(P.towerRoof, 1.05), ST.plain, 0);
  if (z0 > 0.5) M.cap(ring, z0, shade(P.tower, 0.7), ST.plain, 0, null, true);
  const r = Math.min(o.L, o.W) / 2;
  N.box(o.ox + r * 0.4, o.oy, H, H + 6, 0.1, 0.1, 1, 0, [210, 210, 214]);
  N.box(o.ox - r * 0.3, o.oy + r * 0.3, H, H + 4.2, 0.08, 0.08, 1, 0, [210, 210, 214]);
  N.frustum(o.ox, o.oy - r * 0.4, H, H + 1.2, 0.6, 0.45, 10, [236, 236, 236], { cap: true });
}

// ------------------------------------------------------------------ control tower
export function addTower(M, N, t, P) {
  const h = Math.max(18, t.h || 40);
  const cabH = Math.min(8, Math.max(4.5, h * 0.075));
  const shaftR = Math.min(6, Math.max(2.6, h * 0.045));
  const cabR = Math.min(11, Math.max(5.2, h * 0.095));
  const roofTop = h, cabTop = roofTop - 1.3, cabBot = cabTop - cabH, balc = cabBot - 0.45, flare = balc - 3.2;
  const x = t.x, y = t.y;
  M.at(x, y); N.at(x, y);
  const sides = 16;
  const shaft = P.tower, dark = shade(P.tower, 0.8);
  // podium: two-storey octagonal base building
  M.frustum(x, y, 0, 7.5, shaftR * 2.8, shaftR * 2.8, 8, P.facadeLight, { s: ST.office, seed: 0.3, cap: true, capColor: P.roofGravel, cs: ST.roofGravel, a0: Math.PI / 8 });
  M.frustum(x, y, 7.5, 8.2, shaftR * 2.8, shaftR * 2.8, 8, dark, { a0: Math.PI / 8 });
  // tapered shaft with a vertical glazed stair slot
  M.frustum(x, y, 8.2, flare, shaftR * 1.2, shaftR, sides, shaft, { cap: false });
  const sx = x + shaftR * 1.02, sy = y;
  N.box(sx, sy, 10, flare - 1, 0.12, 0.45, 1, 0, P.glass, { s: ST.plain });
  // flared transition to the cab, catwalk, cab glazing (leaning out), roof, equipment
  M.frustum(x, y, flare, balc, shaftR, cabR * 0.95, sides, shaft);
  M.frustum(x, y, balc, cabBot, cabR * 1.14, cabR * 1.14, sides, dark, { cap: true, capColor: shade(P.tower, 0.9) });
  M.frustum(x, y, cabBot, cabTop, cabR * 0.96, cabR * 1.1, sides, P.cabWall, { s: ST.cab, seed: 0.5 });
  M.frustum(x, y, cabTop, cabTop + 0.5, cabR * 1.18, cabR * 1.18, sides, shade(P.towerRoof, 0.8));
  M.frustum(x, y, cabTop + 0.5, roofTop, cabR * 1.18, cabR * 0.9, sides, P.towerRoof, { cap: true, capColor: shade(P.towerRoof, 1.05) });
  M.frustum(x, y, roofTop, roofTop + 1.4, cabR * 0.38, cabR * 0.34, 10, shade(P.towerRoof, 0.95), { cap: true });
  // antennas, a small radome
  N.box(x + cabR * 0.5, y, roofTop, roofTop + 6.5, 0.1, 0.1, 1, 0, [210, 210, 214]);
  N.box(x - cabR * 0.45, y + cabR * 0.3, roofTop, roofTop + 4.5, 0.08, 0.08, 1, 0, [210, 210, 214]);
  N.box(x, y - cabR * 0.55, roofTop, roofTop + 3.2, 0.12, 0.12, 1, 0, [200, 60, 50]);
  N.frustum(x - cabR * 0.2, y - cabR * 0.6, roofTop + 3.2, roofTop + 3.9, 0.7, 0.4, 10, [236, 236, 236], { cap: true });
  return roofTop;
}
