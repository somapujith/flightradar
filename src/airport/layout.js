// Unified airport layout in local meters (east, north from the airport reference point),
// built from OpenStreetMap data when available, otherwise generated procedurally
// around the real runways so every airport looks built and supports ground ops.
import { toLocal } from "../core/geo.js";
import { TaxiGraph } from "./taxiGraph.js";

export function buildLayout(ap, osm) {
  const L = (lat, lon) => toLocal(ap.lat, ap.lon, lat, lon);
  const lay = {
    ap, synthetic: !osm, taxiways: [], aprons: [], buildings: [], stands: [], holds: [], towers: [], windsocks: [],
    parking: [], trees: [], treeRows: [], grass: [],
    graph: new TaxiGraph(), usableForSim: false,
  };
  if (osm && (osm.taxiways?.length || osm.aprons?.length)) {
    for (const t of osm.taxiways) lay.taxiways.push({ pts: t.pts.map(p => L(p[0], p[1])), ids: t.ids, w: t.w, ref: t.ref, lane: t.k === 1 });
    for (const a of osm.aprons) lay.aprons.push(a.map(p => L(p[0], p[1])));
    for (const b of osm.buildings) {
      const lb = { pts: b.pts.map(p => L(p[0], p[1])), h: b.h, minH: b.minH || 0, kind: b.kind };
      // optional OSM detail (cache schema >= 2): tag, roof shape, levels, colours, building:part
      for (const k of ["id", "b", "roof", "lv", "rcol", "wcol", "rh", "part", "outline"]) if (b[k] !== undefined && b[k] !== "") lb[k] = b[k];
      lay.buildings.push(lb);
    }
    for (const p of osm.parking || []) lay.parking.push({ pts: p.pts.map(q => L(q[0], q[1])), t: p.t, id: p.id });
    for (const t of osm.trees || []) lay.trees.push(L(t[0], t[1]));
    for (const r of osm.treeRows || []) lay.treeRows.push(r.map(q => L(q[0], q[1])));
    for (const g of osm.grass || []) lay.grass.push(g.map(q => L(q[0], q[1])));
    for (const s of osm.stands) {
      const [x, y] = L(s.p[0], s.p[1]);
      lay.stands.push({ x, y, hdg: s.hdg, ref: s.ref, line: s.line ? s.line.map(p => L(p[0], p[1])) : null });
    }
    if (!lay.stands.length) for (const g of osm.gates || []) { const [x, y] = L(g.p[0], g.p[1]); lay.stands.push({ x, y, hdg: null, ref: g.ref }); }
    for (const h of osm.holds) { const [x, y] = L(h.p[0], h.p[1]); lay.holds.push({ x, y, cat: h.cat, id: h.id }); }
    for (const t of osm.towers) { const [x, y] = L(t.p[0], t.p[1]); lay.towers.push({ x, y, h: t.h }); }
    // control towers mapped only as building:parts (e.g. the cab as a part with min_height):
    // stand the tower model at the tallest part, or raise a nearby tower to the part's height
    for (const b of lay.buildings) {
      if (b.kind !== "tower" || !b.part || !(b.h > 15)) continue;
      const [x, y] = b.pts.reduce((s, p) => [s[0] + p[0] / b.pts.length, s[1] + p[1] / b.pts.length], [0, 0]);
      const near = lay.towers.find(t => Math.hypot(t.x - x, t.y - y) < 60);
      // parts: the tower is modelled by its OSM parts (cab glazing etc.); the scene adds lights only
      if (near) { near.h = Math.max(near.h, b.h); near.parts = true; }
      else lay.towers.unshift({ x, y, h: b.h, parts: true });
    }
    for (const w of osm.windsocks || []) lay.windsocks.push(L(w[0], w[1]));
    // graph
    for (const t of osm.taxiways) lay.graph.addWay(t.ids, t.pts.map(p => L(p[0], p[1])), t.k === 1 ? "lane" : "twy");
    for (const r of osm.runways || []) lay.graph.addWay(r.ids, r.pts.map(p => L(p[0], p[1])), "rwy");
    lay.graph.weld(4);
    lay.osmRunways = (osm.runways || []).map(r => ({ pts: r.pts.map(p => L(p[0], p[1])), w: r.w }));
    // stands without heading: face away from nearest taxi node (nose-in parking)
    for (const s of lay.stands) {
      s.access = lay.graph.nearest(s.x, s.y, n => n.twy, 400);
      if (s.hdg == null && s.access >= 0) {
        const n = lay.graph.nodes[s.access];
        s.hdg = (Math.atan2(s.x - n.x, s.y - n.y) * 180 / Math.PI + 360) % 360;
      }
    }
    lay.stands = lay.stands.filter(s => s.access >= 0 && s.hdg != null);
    // dedupe stands closer than 25 m (gate node + parking position duplicates)
    const kept = [];
    for (const s of lay.stands) if (!kept.some(k => Math.hypot(k.x - s.x, k.y - s.y) < 25)) kept.push(s);
    lay.stands = kept;
    const big = lay.graph.nodes.length ? Math.max(...lay.stands.slice(0, 20).map(s => lay.graph.componentSize(s.access)), 0) : 0;
    lay.usableForSim = lay.stands.length >= 3 && big >= 20 && !!ap.mainRunway;
    if (!lay.towers.length) lay.towers.push(syntheticTowerSpot(ap, lay));
    return lay;
  }
  return buildSynthetic(ap, lay);
}

function syntheticTowerSpot(ap, lay) {
  const rw = ap.mainRunway;
  if (!rw) return { x: 300, y: 300, h: 40 };
  // first candidate abeam the main runway that is clear of every runway strip and OSM building
  for (const Y of [520, -520, 700, -700, 380, -380, 900, -900]) for (const f of [0.5, 0.35, 0.65]) {
    const X = rw.lenLocal * f;
    const x = rw.a[0] + rw.u[0] * X + rw.v[0] * Y, y = rw.a[1] + rw.u[1] * X + rw.v[1] * Y;
    if (runwayHits(ap, [[x, y]], 150) || lay.buildings.some(b => pointInPoly(x, y, b.pts))) continue;
    return { x, y, h: ap.size === 3 ? 70 : 38 };
  }
  const X = rw.lenLocal * 0.5;
  return { x: rw.a[0] + rw.u[0] * X + rw.v[0] * 520, y: rw.a[1] + rw.u[1] * X + rw.v[1] * 520, h: ap.size === 3 ? 70 : 38 };
}

/** number of points lying inside a runway strip (half-width + pad, incl. 150 m beyond each end) */
function runwayHits(ap, pts, pad, skip = null) {
  let n = 0;
  for (const [x, y] of pts) for (const r of ap.runways) {
    if (r === skip) continue;
    const dx = x - r.a[0], dy = y - r.a[1];
    const al = dx * r.u[0] + dy * r.u[1], lat = dx * r.v[0] + dy * r.v[1];
    if (al > -150 && al < r.lenLocal + 150 && Math.abs(lat) < r.widthM / 2 + pad) { n++; break; }
  }
  return n;
}

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Procedural airport: parallel taxiway, exits, apron with stands, terminal, tower. */
function buildSynthetic(ap, lay) {
  const rw = ap.mainRunway;
  if (!rw) return lay;
  const P = (X, Y) => [rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y];
  const Lr = rw.lenLocal;
  const yt0 = Math.max(170, rw.widthM * 3.6);
  // build the terminal side on whichever side of the main runway is clear of the other runways
  const sideHits = side => {
    const pts = [];
    for (let f = 0.1; f <= 0.9; f += 0.05) for (let y = yt0 - 30; y <= yt0 + 420; y += 30) pts.push(P(Lr * f, side * y));
    return runwayHits(ap, pts, 60, rw);
  };
  const s = sideHits(1) <= sideHits(-1) ? 1 : -1;
  const Yt = s * yt0;
  const big = ap.size === 3;
  const g = lay.graph;
  lay.frame = { rw, P, Yt, s };
  // parallel taxiway with exits
  const exitXs = [60];
  for (let x = 650; x < Lr - 500; x += big ? 600 : 900) exitXs.push(x);
  exitXs.push(Lr - 60);
  const addExit = (x, ref) => {
    const pts = [P(x, 0), P(x, Yt * 0.55), P(x, Yt)];
    lay.taxiways.push({ pts, w: 23, ref });
    g.addWay([`r${x}`, `h${x}`, `t${x}`], pts, "twy");
    g.nodes[g.keyMap.get(`r${x}`)].rwy = true;
    lay.holds.push({ x: P(x, Yt * 0.42)[0], y: P(x, Yt * 0.42)[1], cat: "" });
  };
  exitXs.forEach((x, i) => addExit(x, `A${i + 1}`));
  // apron + stands + terminal
  // apron/terminal span: the longest stretch abeam the runway that no other runway strip crosses
  let x0 = Lr * 0.2, x1 = Lr * 0.8;
  {
    const free = [];
    for (let X = Lr * 0.08; X <= Lr * 0.92; X += 20) {
      const pts = [];
      for (let y = 30; y <= 420; y += 30) pts.push(P(X, Yt + s * y));
      free.push([X, !runwayHits(ap, pts, 45, rw)]);
    }
    let best = null, start = null;
    free.forEach(([X, ok], i) => {
      if (ok && start === null) start = X;
      if ((!ok || i === free.length - 1) && start !== null) { const end = ok ? X : X - 20; if (!best || end - start > best[1] - best[0]) best = [start, end]; start = null; }
    });
    if (best && best[1] - best[0] >= 260) {
      const mid = (best[0] + best[1]) / 2, half = Math.min((best[1] - best[0]) / 2, Lr * 0.3);
      x0 = mid - half; x1 = mid + half;
    }
  }
  const laneY = Yt + s * 95, standY = Yt + s * 160, termY0 = Yt + s * 215, termY1 = Yt + s * 290;
  lay.aprons.push([P(x0, Yt + s * 45), P(x1, Yt + s * 45), P(x1, termY0 - s * 5), P(x0, termY0 - s * 5)]);
  const nStands = Math.max(4, Math.min(big ? 34 : 14, Math.floor((x1 - x0 - 80) / (big ? 72 : 58))));
  const laneXs = [];
  for (let i = 0; i < nStands; i++) laneXs.push(x0 + 60 + (i + 0.5) * ((x1 - x0 - 120) / nStands));
  const lanePts = [P(x0 + 30, laneY), ...laneXs.map(x => P(x, laneY)), P(x1 - 30, laneY)];
  const laneKeys = [`l${x0}`, ...laneXs.map(x => `l${x}`), `l${x1}`];
  lay.taxiways.push({ pts: lanePts, w: 18, ref: "", lane: true });
  g.addWay(laneKeys, lanePts, "lane");
  // connect the lane ends to the parallel taxiway with perpendicular connectors that join it at
  // their own x (own node on the parallel way), so no route needs a U-turn at a distant exit node.
  // (No mid-apron connector: stand access nodes must stay plain lane nodes for pushback geometry.)
  const connectors = [[x0 + 30, laneKeys[0]], [x1 - 30, laneKeys.at(-1)]];
  const parXs = [...exitXs];
  for (const [xl, key] of connectors) {
    // an exit node within 80 m is reused (a second node a few metres from it would make back-to-back
    // 90-degree turns that the sim's corner fillets can't follow); the connector then jogs over to it
    const near = exitXs.reduce((b, x) => (Math.abs(x - xl) < Math.abs(b - xl) ? x : b), exitXs[0]);
    const xt = Math.abs(near - xl) < 80 ? near : xl;
    if (xt === xl && !parXs.includes(xl)) {
      parXs.push(xl);
      // matching runway exit: every parallel-taxiway node is a proper runway junction, so the sim's
      // exit picker never cuts across the grass toward a connector node
      addExit(xl, `B${parXs.length - exitXs.length}`);
    }
    const pts = [P(xl, laneY), P(xt, Yt + s * 40), P(xt, Yt)];
    lay.taxiways.push({ pts, w: 20, ref: "" });
    g.addWay([key, `c${xl}`, `t${xt}`], pts, "twy");
  }
  // parallel taxiway through every exit + connector node, ordered along the runway
  parXs.sort((a, b) => a - b);
  const parallel = parXs.map(x => P(x, Yt));
  lay.taxiways.push({ pts: parallel, w: 23, ref: "A" });
  g.addWay(parXs.map(x => `t${x}`), parallel, "twy");
  const rwHdg = Math.atan2(rw.u[0], rw.u[1]) * 180 / Math.PI;
  const standHdg = ((rwHdg + (s > 0 ? -90 : 90)) + 360) % 360; // nose toward terminal (left of LE->HE)
  laneXs.forEach((x, i) => {
    const [sx, sy] = P(x, standY);
    lay.stands.push({ x: sx, y: sy, hdg: standHdg, ref: String(i + 1), access: g.keyMap.get(`l${x}`) });
  });
  lay.buildings.push({ pts: [P(x0 + 20, termY0), P(x1 - 20, termY0), P(x1 - 20, termY1), P(x0 + 20, termY1)], h: big ? 24 : 15, minH: 0, kind: "terminal" });
  if (big) {
    for (const [xa, xb] of [[x0 - 260, x0 - 80], [x1 + 80, x1 + 260]]) {
      lay.buildings.push({ pts: [P(xa, Yt + s * 120), P(xb, Yt + s * 120), P(xb, Yt + s * 230), P(xa, Yt + s * 230)], h: 22, minH: 0, kind: "hangar" });
      lay.aprons.push([P(xa - 20, Yt + s * 45), P(xb + 20, Yt + s * 45), P(xb + 20, Yt + s * 118), P(xa - 20, Yt + s * 118)]);
    }
  }
  const [tx, ty] = P(Lr * 0.5, termY1 + s * 90);
  lay.towers.push({ x: tx, y: ty, h: big ? 72 : 38 });
  const clear = pts => {
    // corners, edge midpoints and an interior grid of the footprint
    const smp = [...pts];
    pts.forEach((p, i) => { const q = pts[(i + 1) % pts.length]; smp.push([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]); });
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const [x, y] of pts) { bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y); }
    for (let i = 1; i < 6; i++) for (let j = 1; j < 6; j++) { const x = bx0 + (bx1 - bx0) * i / 6, y = by0 + (by1 - by0) * j / 6; if (pointInPoly(x, y, pts)) smp.push([x, y]); }
    return !runwayHits(ap, smp, 20, rw);
  };
  lay.buildings = lay.buildings.filter(b => clear(b.pts));
  lay.aprons = lay.aprons.filter(a => clear(a));
  lay.towers = lay.towers.filter(t => clear([[t.x, t.y]]));
  if (!lay.towers.length) lay.towers.push(syntheticTowerSpot(ap, lay));
  lay.usableForSim = true;
  return lay;
}
