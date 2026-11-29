// Unified airport layout in local meters (east, north from the airport reference point),
// built from OpenStreetMap data when available, otherwise generated procedurally
// around the real runways so every airport looks built and supports ground ops.
import { toLocal } from "../core/geo.js";
import { TaxiGraph } from "./taxiGraph.js";

export function buildLayout(ap, osm) {
  const L = (lat, lon) => toLocal(ap.lat, ap.lon, lat, lon);
  const lay = {
    ap, synthetic: !osm, taxiways: [], aprons: [], buildings: [], stands: [], holds: [], towers: [], windsocks: [],
    graph: new TaxiGraph(), usableForSim: false,
  };
  if (osm && (osm.taxiways?.length || osm.aprons?.length)) {
    for (const t of osm.taxiways) lay.taxiways.push({ pts: t.pts.map(p => L(p[0], p[1])), ids: t.ids, w: t.w, ref: t.ref, lane: t.k === 1 });
    for (const a of osm.aprons) lay.aprons.push(a.map(p => L(p[0], p[1])));
    for (const b of osm.buildings) lay.buildings.push({ pts: b.pts.map(p => L(p[0], p[1])), h: b.h, minH: b.minH || 0, kind: b.kind });
    for (const s of osm.stands) {
      const [x, y] = L(s.p[0], s.p[1]);
      lay.stands.push({ x, y, hdg: s.hdg, ref: s.ref, line: s.line ? s.line.map(p => L(p[0], p[1])) : null });
    }
    if (!lay.stands.length) for (const g of osm.gates || []) { const [x, y] = L(g.p[0], g.p[1]); lay.stands.push({ x, y, hdg: null, ref: g.ref }); }
    for (const h of osm.holds) { const [x, y] = L(h.p[0], h.p[1]); lay.holds.push({ x, y, cat: h.cat, id: h.id }); }
    for (const t of osm.towers) { const [x, y] = L(t.p[0], t.p[1]); lay.towers.push({ x, y, h: t.h }); }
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
  const s = 1, X = rw.lenLocal * 0.5, Y = s * 520;
  return { x: rw.a[0] + rw.u[0] * X + rw.v[0] * Y, y: rw.a[1] + rw.u[1] * X + rw.v[1] * Y, h: ap.size === 3 ? 70 : 38 };
}

/** Procedural airport: parallel taxiway, exits, apron with stands, terminal, tower. */
function buildSynthetic(ap, lay) {
  const rw = ap.mainRunway;
  if (!rw) return lay;
  const P = (X, Y) => [rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y];
  const Lr = rw.lenLocal, s = 1;
  const Yt = s * Math.max(170, rw.widthM * 3.6);
  const big = ap.size === 3;
  const g = lay.graph;
  lay.frame = { rw, P, Yt, s };
  // parallel taxiway with exits
  const exitXs = [60];
  for (let x = 650; x < Lr - 500; x += big ? 600 : 900) exitXs.push(x);
  exitXs.push(Lr - 60);
  const parallel = exitXs.map(x => P(x, Yt));
  lay.taxiways.push({ pts: parallel, w: 23, ref: "A" });
  g.addWay(exitXs.map(x => `t${x}`), parallel, "twy");
  for (const x of exitXs) {
    const pts = [P(x, 0), P(x, Yt * 0.55), P(x, Yt)];
    lay.taxiways.push({ pts, w: 23, ref: "" });
    g.addWay([`r${x}`, `h${x}`, `t${x}`], pts, "twy");
    g.nodes[g.keyMap.get(`r${x}`)].rwy = true;
    lay.holds.push({ x: P(x, Yt * 0.42)[0], y: P(x, Yt * 0.42)[1], cat: "" });
  }
  // apron + stands + terminal
  const x0 = Lr * 0.2, x1 = Lr * 0.8;
  const laneY = Yt + s * 95, standY = Yt + s * 160, termY0 = Yt + s * 215, termY1 = Yt + s * 290;
  lay.aprons.push([P(x0, Yt + s * 45), P(x1, Yt + s * 45), P(x1, termY0 - s * 5), P(x0, termY0 - s * 5)]);
  const nStands = Math.max(4, Math.min(big ? 34 : 14, Math.floor((x1 - x0 - 80) / (big ? 72 : 58))));
  const laneXs = [];
  for (let i = 0; i < nStands; i++) laneXs.push(x0 + 60 + (i + 0.5) * ((x1 - x0 - 120) / nStands));
  const lanePts = [P(x0 + 30, laneY), ...laneXs.map(x => P(x, laneY)), P(x1 - 30, laneY)];
  const laneKeys = [`l${x0}`, ...laneXs.map(x => `l${x}`), `l${x1}`];
  lay.taxiways.push({ pts: lanePts, w: 18, ref: "", lane: true });
  g.addWay(laneKeys, lanePts, "lane");
  // connect lane ends + middle to the parallel taxiway
  for (const [xl, key] of [[x0 + 30, laneKeys[0]], [x1 - 30, laneKeys.at(-1)]]) {
    const xt = exitXs.reduce((b, x) => (Math.abs(x - xl) < Math.abs(b - xl) ? x : b), exitXs[0]);
    const pts = [P(xl, laneY), P(xl, Yt + s * 40), P(xt, Yt)];
    lay.taxiways.push({ pts, w: 20, ref: "" });
    g.addWay([key, `c${xl}`, `t${xt}`], pts, "twy");
  }
  const rwHdg = rw.hdg;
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
  lay.usableForSim = true;
  return lay;
}
