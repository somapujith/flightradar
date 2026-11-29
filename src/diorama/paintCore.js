// Hand-painted map renderer (runs inside the paint worker on OffscreenCanvas): land use with
// painterly patterns, water with shallow shelves, roads with casings / edge lines / lane markings,
// rails with sleepers, building footprints with soft swept shadows; plus a night overlay style.
// Everything is drawn in local metres (x east, y north) through one canvas transform per tile.
import { PAL, buildingColor } from "./palette.js";

const TILE = 256;
const R2D = 180 / Math.PI;

const mkCanvas = (w, h) => new OffscreenCanvas(w, h);

/** builds Path2D objects for a prepared area (received from the main thread) */
export function hydrate(area) {
  const pathOf = (rings, close) => {
    const p = new Path2D();
    for (const r of rings) {
      if (!r || r.length < 4) continue;
      p.moveTo(r[0], r[1]);
      for (let i = 2; i < r.length; i += 2) p.lineTo(r[i], r[i + 1]);
      if (close) p.closePath();
    }
    return p;
  };
  for (const f of area.landuse) f.path = pathOf(f.rings, true);
  for (const f of area.water) f.path = pathOf(f.rings, true);
  for (const f of area.lines) f.path = pathOf(f.rings, false);
  for (const f of area.roads) f.path = pathOf(f.rings, false);
  for (const f of area.rails) f.path = pathOf(f.rings, false);
  for (const b of area.buildings) {
    b.path = pathOf(b.rings, true);
    b.size = (b.bb[2] - b.bb[0]) * (b.bb[3] - b.bb[1]);
  }
  return area;
}

let patterns = null;

/** paints one tile; T = {x0, y0, x1, y1} in local metres */
export function paintTile(area, style, T, shadow) {
  const c = mkCanvas(TILE, TILE);
  const ctx = c.getContext("2d");
  const sx = TILE / (T.x1 - T.x0), sy = TILE / (T.y1 - T.y0);
  ctx.setTransform(sx, 0, 0, -sy, -T.x0 * sx, T.y1 * sy);
  T.ppm = Math.min(sx, sy);
  if (!patterns) patterns = makePatterns();
  if (style === "night") paintNight(ctx, area, T);
  else paintDay(ctx, area, T, shadow);
  return c.transferToImageBitmap();
}

const hit = (bb, T, pad = 0) => bb[0] - pad < T.x1 && bb[2] + pad > T.x0 && bb[1] - pad < T.y1 && bb[3] + pad > T.y0;

function paintDay(ctx, A, T, shadow) {
  const P = patterns, ppm = T.ppm;
  ctx.fillStyle = PAL.land;
  ctx.fillRect(T.x0 - 1, T.y0 - 1, T.x1 - T.x0 + 2, T.y1 - T.y0 + 2);
  const tileArea = (T.x1 - T.x0) * (T.y1 - T.y0);
  // ---- land use (+ painterly patterns when zoomed in)
  for (const f of A.landuse) {
    if (!hit(f.bb, T)) continue;
    ctx.fillStyle = PAL.landuse[f.kind];
    ctx.fill(f.path, "evenodd");
    const pat = ppm > 0.2 ? P[f.kind] : null;
    if (pat) {
      ctx.save();
      ctx.clip(f.path, "evenodd");
      const mow = f.kind === "aerodrome" || f.kind === "golf" || f.kind === "pitch" || f.kind === "park" || f.kind === "grass";
      setPattern(pat, f.kind === "aerodrome" ? A.stripeAngle : mow ? 0.6 : 0, mow && f.kind !== "aerodrome" ? 0.5 : 1);
      ctx.fillStyle = pat;
      ctx.fillRect(T.x0, T.y0, T.x1 - T.x0, T.y1 - T.y0);
      ctx.restore();
    }
  }
  // ---- water: fill, then shallow shelf + bright rim along the shores
  for (const w of A.water) {
    if (!hit(w.bb, T)) continue;
    ctx.fillStyle = w.kind === "sea" ? PAL.waterDeep : PAL.water;
    ctx.fill(w.path, "evenodd");
  }
  ctx.lineJoin = "round";
  for (const w of A.water) {
    if (!hit(w.bb, T, 120)) continue;
    ctx.save();
    ctx.clip(w.path, "evenodd");
    if (w.kind === "sea") { ctx.strokeStyle = "rgba(44,139,152,0.9)"; ctx.lineWidth = 220; ctx.stroke(w.path); }
    ctx.strokeStyle = PAL.waterShallow; ctx.lineWidth = 70; ctx.stroke(w.path);
    ctx.strokeStyle = PAL.waterEdge; ctx.lineWidth = Math.max(4, 1.2 / ppm); ctx.stroke(w.path);
    ctx.restore();
  }
  ctx.lineCap = "round";
  for (const l of A.lines) {
    if (l.tunnel || !hit(l.bb, T)) continue;
    if (l.kind === "pier" || l.kind === "breakwater" || l.kind === "groyne") {
      ctx.strokeStyle = "rgba(60,60,60,0.25)"; ctx.lineWidth = l.w + 2; ctx.stroke(l.path);
      ctx.strokeStyle = l.kind === "pier" ? "#cbb898" : "#b9b4aa"; ctx.lineWidth = l.w; ctx.stroke(l.path);
    } else {
      if (l.w * ppm < 0.25) continue;
      ctx.strokeStyle = PAL.water; ctx.lineWidth = Math.max(l.w, 0.8 / ppm); ctx.stroke(l.path);
    }
  }
  // ---- buildings visible in this tile (tiny ones are skipped when far out)
  const minSize = ppm < 0.05 ? 900 : ppm < 0.1 ? 250 : ppm < 0.2 ? 60 : 0;
  const blds = [];
  for (const b of A.buildings) if (b.size >= minSize && hit(b.bb, T, Math.min(80, b.h))) blds.push(b);
  // soft contact shadows, swept along the sun direction
  if (ppm > 0.12 && blds.length) {
    ctx.fillStyle = PAL.shadow;
    const [kx, ky] = shadow;
    const steps = ppm > 0.6 ? 3 : 1;
    ctx.globalAlpha = steps === 1 ? 0.8 : 0.42;
    for (const b of blds) {
      const L = Math.min(b.h, 120);
      for (let s = 1; s <= steps; s++) {
        const f = (L * s) / steps;
        ctx.translate(kx * f, ky * f);
        ctx.fill(b.path);
        ctx.translate(-kx * f, -ky * f);
      }
    }
    ctx.globalAlpha = 1;
  }
  // ---- rails (ballast beds), roads, then trams / bridges on top
  rails(ctx, A, T, false);
  roads(ctx, A, T, false);
  rails(ctx, A, T, true);
  roads(ctx, A, T, true);
  // ---- building footprints (the 3D extrusions sit on top; this is the far LOD + uncapped rest)
  for (const b of blds) {
    ctx.fillStyle = buildingColor(b.kind, b.seed);
    ctx.fill(b.path);
  }
  if (ppm > 0.5) {
    ctx.strokeStyle = "rgba(120,120,120,0.35)"; ctx.lineWidth = 0.6 / ppm;
    for (const b of blds) ctx.stroke(b.path);
  }
  return tileArea;
}

function roads(ctx, A, T, bridges) {
  const ppm = T.ppm;
  const list = [];
  for (const r of A.roads) {
    if (r.bridge !== bridges || !hit(r.bb, T)) continue;
    if (r.w * ppm < 0.18 && r.rank < 4) continue; // sub-pixel minor roads far out
    list.push(r);
  }
  if (!list.length) return;
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  const minW = 0.9 / ppm;
  if (bridges) {
    ctx.strokeStyle = "rgba(30,36,50,0.28)";
    for (const r of list) {
      const o = r.w * 0.35 + 3;
      ctx.translate(o, -o);
      ctx.lineWidth = Math.max(r.w + 3, minW); ctx.stroke(r.path);
      ctx.translate(-o, o);
    }
  }
  for (const r of list) { // casing (kerb / verge line)
    ctx.strokeStyle = r.cls === "pedestrian" ? "#b1a996" : bridges ? "#e9e5da" : PAL.casing;
    ctx.lineWidth = Math.max(r.w + (bridges ? 2.4 : 1.2), minW * 1.4);
    ctx.stroke(r.path);
  }
  const big = ppm > 0.9;
  for (const r of list) {
    const col = roadColor(r.cls);
    if (big && r.rank >= 5) { // white edge lines: paint white, then asphalt slightly narrower
      ctx.strokeStyle = PAL.mark; ctx.lineWidth = r.w - 0.5; ctx.stroke(r.path);
      ctx.strokeStyle = col; ctx.lineWidth = r.w - 0.5 - Math.max(0.3, 0.9 / ppm); ctx.stroke(r.path);
    } else {
      ctx.strokeStyle = col; ctx.lineWidth = Math.max(r.w, minW); ctx.stroke(r.path);
    }
  }
  if (ppm > 0.7) { // lane markings
    ctx.lineWidth = Math.max(0.15, 0.7 / ppm);
    ctx.lineCap = "butt";
    for (const r of list) {
      if (r.cls === "pedestrian" || r.cls === "service" || r.len < 25) continue;
      if (r.oneway && r.lanes < 2) continue;
      const yellow = !r.oneway && r.rank >= 2 && r.rank <= 6;
      ctx.strokeStyle = yellow ? PAL.markYellow : PAL.mark;
      ctx.setLineDash(r.oneway || r.rank < 4 ? [3, 6] : []);
      ctx.stroke(r.path);
    }
    ctx.setLineDash([]);
    ctx.lineCap = "round";
  }
}

function rails(ctx, A, T, top) {
  const ppm = T.ppm;
  for (const r of A.rails) {
    const tram = r.kind === "tram";
    const onTop = tram || r.bridge;
    if (onTop !== top || !hit(r.bb, T)) continue;
    if ((r.service === "yard" || r.service === "siding") && ppm < 0.25) continue;
    const g = r.kind === "monorail" ? 1.6 : tram ? 1.0 : 1.5;
    ctx.lineCap = "butt"; ctx.lineJoin = "round";
    if (!tram) {
      if (r.bridge) { ctx.strokeStyle = "#e3ddd0"; ctx.lineWidth = 7; ctx.stroke(r.path); }
      ctx.strokeStyle = r.kind === "monorail" ? "#cfd2d6" : PAL.ballast;
      ctx.lineWidth = Math.max(r.kind === "monorail" ? 2.2 : 3.4, 1.1 / ppm); ctx.stroke(r.path);
    }
    if (ppm > 2.5 && r.kind !== "monorail" && !tram) { // sleepers
      ctx.setLineDash([0.26, 0.4]);
      ctx.strokeStyle = PAL.sleeper; ctx.lineWidth = 2.5; ctx.stroke(r.path);
      ctx.setLineDash([]);
    }
    if (ppm > 0.9) { // two rails: dark stroke with a gauge-wide gap
      ctx.strokeStyle = PAL.rail; ctx.lineWidth = g + 0.16; ctx.stroke(r.path);
      ctx.strokeStyle = tram ? PAL.road.minor : PAL.ballast; ctx.lineWidth = g - 0.08; ctx.stroke(r.path);
    } else {
      ctx.strokeStyle = PAL.rail; ctx.lineWidth = Math.max(1.0, 0.7 / ppm); ctx.stroke(r.path);
    }
  }
}

function paintNight(ctx, A, T) {
  const ppm = T.ppm;
  ctx.fillStyle = "rgba(6,12,30,0.42)";
  ctx.fillRect(T.x0 - 1, T.y0 - 1, T.x1 - T.x0 + 2, T.y1 - T.y0 + 2);
  ctx.fillStyle = "rgba(4,10,28,0.35)";
  for (const w of A.water) if (hit(w.bb, T)) ctx.fill(w.path, "evenodd");
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  const minW = 0.9 / ppm;
  for (const r of A.roads) {
    if (r.rank < 1 || !hit(r.bb, T)) continue;
    if (r.w * ppm < 0.12 && r.rank < 5) continue;
    const k = r.rank >= 6 ? 1 : r.rank >= 4 ? 0.75 : 0.5;
    ctx.strokeStyle = `rgba(255,170,80,${0.16 * k})`; ctx.lineWidth = Math.max(r.w * 4, minW * 3); ctx.stroke(r.path);
    ctx.strokeStyle = `rgba(255,196,120,${0.55 * k})`; ctx.lineWidth = Math.max(r.w * 0.7, minW); ctx.stroke(r.path);
  }
  for (const b of A.buildings) {
    if ((b.seed & 3) === 0 || !hit(b.bb, T)) continue;
    ctx.fillStyle = (b.seed & 4) ? "rgba(255,214,150,0.22)" : "rgba(200,220,255,0.14)";
    ctx.fill(b.path);
  }
}

/** blurred water mask (local metres, north up), S x S px over [-half, half] */
export function paintMask(A, S) {
  const h = A.half;
  const c = mkCanvas(S, S);
  const g = c.getContext("2d");
  g.fillStyle = "#000"; g.fillRect(0, 0, S, S);
  const k = S / (2 * h);
  g.setTransform(k, 0, 0, -k, S / 2, S / 2);
  g.fillStyle = "#fff";
  for (const w of A.water) g.fill(w.path, "evenodd");
  g.strokeStyle = "#fff"; g.lineCap = "round"; g.lineJoin = "round";
  const pier = l => l.kind === "pier" || l.kind === "breakwater" || l.kind === "groyne";
  for (const l of A.lines) if (!l.tunnel && !pier(l)) { g.lineWidth = l.w; g.stroke(l.path); }
  g.strokeStyle = "#000";
  for (const l of A.lines) if (pier(l)) { g.lineWidth = l.w + 2; g.stroke(l.path); }
  const out = mkCanvas(S, S);
  const o = out.getContext("2d");
  o.filter = "blur(2.5px)";
  o.drawImage(c, 0, 0);
  return out.transferToImageBitmap();
}

function roadColor(cls) {
  const R = PAL.road;
  if (cls === "motorway" || cls === "motorway_link") return R.motorway;
  if (cls === "trunk" || cls === "trunk_link") return R.trunk;
  if (cls === "primary" || cls === "primary_link") return R.primary;
  if (cls === "secondary" || cls === "secondary_link") return R.secondary;
  if (cls === "tertiary" || cls === "tertiary_link") return R.tertiary;
  if (cls === "service") return R.service;
  if (cls === "pedestrian") return R.ped;
  return R.minor;
}

/** pattern -> world metres transform (pattern pixels are metres / scale) */
function setPattern(pat, angle, scale) {
  if (!pat.setTransform) return;
  const m = new DOMMatrix();
  m.rotateSelf(0, 0, angle * R2D);
  m.scaleSelf(pat._mpp * scale, pat._mpp * scale);
  pat.setTransform(m);
}

/** small tileable textures: trees, field furrows, mowing stripes, wetland reeds, parking bays */
function makePatterns() {
  const mk = (size, mpp, draw) => {
    const c = mkCanvas(size, size);
    const g = c.getContext("2d");
    draw(g, size);
    const p = g.createPattern(c, "repeat");
    p._mpp = mpp;
    return p;
  };
  const rnd = mulberry(7);
  const trees = mk(128, 40 / 128, (g, s) => {
    for (let i = 0; i < 26; i++) {
      const x = rnd() * s, y = rnd() * s, r = 7 + rnd() * 6;
      for (const [dx, dy] of [[0, 0], [s, 0], [-s, 0], [0, s], [0, -s]]) {
        g.fillStyle = "rgba(40,80,40,0.35)"; g.beginPath(); g.arc(x + dx + 2.5, y + dy + 2.5, r, 0, 7); g.fill();
        g.fillStyle = i % 3 ? "rgba(88,140,70,0.9)" : "rgba(104,156,78,0.9)"; g.beginPath(); g.arc(x + dx, y + dy, r, 0, 7); g.fill();
        g.fillStyle = "rgba(170,210,120,0.35)"; g.beginPath(); g.arc(x + dx - r * 0.3, y + dy - r * 0.3, r * 0.45, 0, 7); g.fill();
      }
    }
  });
  const stripes = mk(64, 50 / 64, (g, s) => {
    g.fillStyle = "rgba(255,255,255,0.07)"; g.fillRect(0, 0, s / 2, s);
    g.fillStyle = "rgba(30,60,10,0.05)"; g.fillRect(s / 2, 0, s / 2, s);
  });
  const furrows = mk(64, 24 / 64, (g, s) => {
    for (let x = 0; x < s; x += 8) { g.fillStyle = "rgba(120,100,40,0.10)"; g.fillRect(x, 0, 3, s); }
  });
  const reeds = mk(64, 24 / 64, (g, s) => {
    g.strokeStyle = "rgba(60,110,90,0.35)"; g.lineWidth = 2;
    for (let i = 0; i < 18; i++) { const x = rnd() * s, y = rnd() * s; g.beginPath(); g.moveTo(x - 5, y); g.lineTo(x + 5, y); g.stroke(); }
  });
  const scrub = mk(96, 30 / 96, (g, s) => {
    for (let i = 0; i < 22; i++) { const x = rnd() * s, y = rnd() * s, r = 3 + rnd() * 4; g.fillStyle = "rgba(100,130,70,0.45)"; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); }
  });
  const parking = mk(64, 20 / 64, (g, s) => {
    g.fillStyle = "rgba(255,255,255,0.55)";
    for (let x = 0; x < s; x += 8) { g.fillRect(x, 4, 1.4, 16); g.fillRect(x, 36, 1.4, 16); }
  });
  return { forest: trees, orchard: scrub, scrub, wetland: reeds, farmland: furrows, aerodrome: stripes, golf: stripes, pitch: stripes, park: stripes, grass: stripes, parking };
}

function mulberry(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
