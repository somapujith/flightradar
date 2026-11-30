// Apron detail: concrete slab-joint material on the apron polygons (texture coordinates in metres,
// aligned with each apron's dominant edge) and stand markings painted from layout.stands — red
// equipment-restraint boxes, white stand boundary / head / tail-of-stand lines, service-road lane
// lines in front of the stands and yellow stop marks. Markings are clipped to the apron and kept
// off buildings and taxiways.
import * as Cesium from "cesium";
import { rng, hash2 } from "./mesh.js";

const APRON_MATERIAL = `
float apjLines(float x, float p, float w) {
  float aa = max(fwidth(x), 1e-4);
  float d = abs(fract(x / p + 0.5) - 0.5) * p;
  float l = 1.0 - smoothstep(0.5 * w - 0.5 * aa, 0.5 * w + 0.5 * aa, d);
  return mix(l, w / p, clamp(aa * 1.5 / p, 0.0, 1.0));
}
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec2 p = materialInput.st;
  float aa = max(fwidth(p.x), fwidth(p.y));
  vec2 cell = floor(p / slab);
  float n = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
  float n2 = fract(sin(dot(floor(p / (slab * 5.0)), vec2(39.3468, 11.135))) * 24634.6345);
  float fade = clamp(1.0 - aa / (slab * 0.35), 0.0, 1.0);
  vec3 c = color.rgb * (1.0 + ((n - 0.5) * 0.055 * fade) + (n2 - 0.5) * 0.035);
  float j = max(apjLines(p.x, slab, 0.13), apjLines(p.y, slab, 0.13));
  float edge = max(apjLines(p.x, slab, 0.42), apjLines(p.y, slab, 0.42));
  // A pale, worn lip catches the light beside each recessed expansion joint. Grain fades
  // before its cells become sub-pixel; no per-slab geometry or shimmering distant noise.
  c += color.rgb * 0.045 * max(0.0, edge - j) * fade;
  vec2 grainCell = floor(p * 6.0);
  float grain = fract(sin(dot(grainCell, vec2(27.169, 91.137))) * 15731.743);
  c *= 1.0 + (grain - 0.5) * 0.018 * clamp(1.0 - aa * 8.0, 0.0, 1.0);
  c *= 1.0 - joint * j;
  m.diffuse = c;
  m.specular = 0.02;
  return m;
}`;

export function apronMaterial(color) {
  return new Cesium.Material({ fabric: { uniforms: { color, slab: 6.0, joint: 0.24 }, source: APRON_MATERIAL }, translucent: false });
}

/** one apron polygon with metre texture coordinates (joints aligned with its longest edge) -> GeometryInstance | null */
export function apronInstance(scene, ring, height, gran) {
  if (!ring || ring.length < 3) return null;
  let best = 0, ang = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L > best) { best = L; ang = Math.atan2(b[1] - a[1], b[0] - a[0]); }
  }
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const st = ring.map(([x, y]) => new Cesium.Cartesian2(x * ca + y * sa, -x * sa + y * ca));
  try {
    return new Cesium.GeometryInstance({
      geometry: new Cesium.PolygonGeometry({
        polygonHierarchy: new Cesium.PolygonHierarchy(scene.carts(ring)), height, granularity: gran,
        textureCoordinates: new Cesium.PolygonHierarchy(st),
        vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
      }),
    });
  } catch { return null; /* degenerate */ }
}

/** apron instances -> { material, primitive } (async, worker-built) or null. `appearance`: the
 *  weather-aware pavement appearance (surfaceFx, slab joints in its shader); default: the plain
 *  slab-joint material */
export function apronPrimitiveFrom(inst, color, appearance = null) {
  inst = inst.filter(Boolean);
  if (!inst.length) return null;
  const material = appearance ? null : apronMaterial(color);
  return {
    material,
    primitive: new Cesium.Primitive({
      geometryInstances: inst, appearance: appearance || new Cesium.MaterialAppearance({ material, translucent: false, closed: false, faceForward: true }),
      asynchronous: true, allowPicking: false, compressVertices: false, releaseGeometryInstances: true, shadows: Cesium.ShadowMode.RECEIVE_ONLY,
    }),
  };
}

/** apron polygons with metre texture coordinates -> one Primitive (async, worker-built) */
export function apronPrimitive(scene, rings, color, height, gran) {
  return apronPrimitiveFrom(rings.map(r => apronInstance(scene, r, height, gran)), color);
}

/**
 * Stand markings into mesh K. q: { onApron(x,y), blocked(x,y) (building or runway/taxiway), P }
 */
export function standMarkings(K, stands, q, stats, from = 0, to = Infinity) {
  const P = q.P;
  const zW = 0.66, zR = 0.74, zY = 0.7;
  const white = P.white, red = P.standRed, yellow = P.yellow;
  const ok = (x, y) => q.onApron(x, y) && !q.blocked(x, y);
  // Test the painted footprint, not only its centre: the wide service lane must not
  // cover a building corner or taxiway that lies inside one of its edges.
  const clear = (ax, ay, bx, by, width) => {
    const dx = bx - ax, dy = by - ay, length = Math.hypot(dx, dy);
    if (!(length > 0)) return false;
    const lx = -dy / length, ly = dx / length;
    const along = Math.max(1, Math.ceil(length)), across = Math.max(2, Math.ceil(width) * 2);
    for (let i = 0; i <= along; i++) {
      const x = ax + dx * i / along, y = ay + dy * i / along;
      for (let j = 0; j <= across; j++) {
        const side = width * (j / across - 0.5);
        if (!ok(x + lx * side, y + ly * side)) return false;
      }
    }
    return true;
  };
  // Clip short pieces conservatively across their full width, merging adjacent clear pieces.
  const line = (ax, ay, bx, by, w, z, c, dash = 0, gap = 0) => {
    const L = Math.hypot(bx - ax, by - ay);
    if (!(L > 0.3)) return;
    const dx = (bx - ax) / L, dy = (by - ay) / L;
    if (dash > 0) {
      for (let d = 0; d < L; d += dash + gap) {
        const e = Math.min(L, d + dash), m = (d + e) / 2;
        if (clear(ax + dx * d, ay + dy * d, ax + dx * e, ay + dy * e, w)) { K.at(ax + dx * m, ay + dy * m); K.seg(ax + dx * d, ay + dy * d, ax + dx * e, ay + dy * e, w, z, c); }
      }
      return;
    }
    const step = 2;
    let s0 = -1;
    const flush = e => { if (s0 >= 0 && e - s0 > 0.2) { const m = (s0 + e) / 2; K.at(ax + dx * m, ay + dy * m); K.seg(ax + dx * s0, ay + dy * s0, ax + dx * e, ay + dy * e, w, z, c); } s0 = -1; };
    for (let d = 0; d < L; d += step) {
      const e = Math.min(L, d + step), m = (d + e) / 2;
      if (clear(ax + dx * d, ay + dy * d, ax + dx * e, ay + dy * e, w)) { if (s0 < 0) s0 = d; } else flush(d);
    }
    flush(L);
  };
  const box = (cx, cy, fx, fy, a, b, w, z, c, hatch) => {
    const lx = -fy, ly = fx;
    const P4 = [[-a, -b], [a, -b], [a, b], [-a, b]].map(([s, t]) => [cx + fx * s + lx * t, cy + fy * s + ly * t]);
    if (!P4.every(([x, y]) => ok(x, y))) return false;
    for (let k = 0; k < 4; k++) { const [x0, y0] = P4[k], [x1, y1] = P4[(k + 1) % 4]; line(x0, y0, x1, y1, w, z, c); }
    let stripe = 0;
    if (hatch) for (let c0 = -(a + b) + 1.2; c0 < a + b - 1.2; c0 += 1.25) {
      // 45-degree hatch: s = t + c0, clipped to the box
      const t0 = Math.max(-b, -a - c0), t1 = Math.min(b, a - c0);
      if (t1 - t0 < 0.4) continue;
      const x0 = cx + fx * (t0 + c0) + lx * t0, y0 = cy + fy * (t0 + c0) + ly * t0;
      const x1 = cx + fx * (t1 + c0) + lx * t1, y1 = cy + fy * (t1 + c0) + ly * t1;
      line(x0, y0, x1, y1, 0.32, z + 0.01, stripe++ % 2 ? white : c);
    }
    return true;
  };
  const list = stands.filter(s => s.hdg != null && Number.isFinite(s.x) && Number.isFinite(s.y));
  let n = 0;
  for (let si = from; si < Math.min(to, list.length); si++) {
    const s = list[si];
    // A node-only stand has an inferred heading, not surveyed bay boundaries.
    // Avoid painting speculative safety boxes and service roads across the apron.
    if (!s.line) continue;
    const f = [Math.sin(s.hdg * Math.PI / 180), Math.cos(s.hdg * Math.PI / 180)], l = [-f[1], f[0]];
    // half stand width from the nearest side-by-side neighbour
    let hw = 27;
    for (const o of list) {
      if (o === s) continue;
      const dx = o.x - s.x, dy = o.y - s.y;
      if (Math.abs(dx) > 140 || Math.abs(dy) > 140) continue;
      const lat = Math.abs(dx * l[0] + dy * l[1]), al = Math.abs(dx * f[0] + dy * f[1]);
      if (al < 30 && lat > 8) hw = Math.min(hw, lat / 2);
    }
    hw = Math.max(11, Math.min(hw, 40));
    const Lac = Math.max(24, Math.min(hw * 1.55, 70));
    const r = rng(hash2(s.x, s.y));
    const A = (al, lt) => [s.x + f[0] * al + l[0] * lt, s.y + f[1] * al + l[1] * lt];
    const head = 9 + Math.min(6, hw * 0.15);
    // stand boundaries (shared with the neighbours: identical lines overlap invisibly)
    for (const sd of [1, -1]) { const [ax, ay] = A(head, sd * hw), [bx, by] = A(-Lac - 4, sd * hw); line(ax, ay, bx, by, 0.3, zW, white); }
    // head-of-stand (equipment restraint) line + tail-of-stand clearance line (dashed)
    { const [ax, ay] = A(head, -hw), [bx, by] = A(head, hw); line(ax, ay, bx, by, 0.35, zW, white); }
    { const [ax, ay] = A(-Lac - 4, -hw), [bx, by] = A(-Lac - 4, hw); line(ax, ay, bx, by, 0.3, zW, white, 2, 2); }
    // service road in front of the stand head: edge lines + dashed centre line
    for (const [d, dash] of [[head + 1.5, 0], [head + 5.0, 3], [head + 8.5, 0]]) {
      const [ax, ay] = A(d, -hw), [bx, by] = A(d, hw);
      line(ax, ay, bx, by, 0.25, zW, white, dash, dash);
    }
    // red equipment restraint / parking boxes beside the nose, one hatched (no-parking) box
    const side = r() < 0.5 ? 1 : -1;
    box(...A(head - 4.5, side * hw * 0.58), f[0], f[1], 3.2, 3.2, 0.7, zR, red, false);
    box(...A(head - 4.5, -side * hw * 0.62), f[0], f[1], 2.6, 3.8, 0.6, zR, red, true);
    if (hw > 20) box(...A(-Lac * 0.45, side * (hw - 4.5)), f[0], f[1], 2.2, 2.2, 0.6, zR, red, false);
    // stop marks: main bar + two short type bars (yellow) on the lead-in
    for (const [al, half] of [[0, 2.2], [-3.5, 1.3], [-7, 1.3]]) {
      const [cx, cy] = A(al, 0);
      line(cx - l[0] * half, cy - l[1] * half, cx + l[0] * half, cy + l[1] * half, 0.5, zY + 0.01, yellow);
    }
    n++;
  }
  stats.stands = (stats.stands || 0) + n;
}
