// Builds one airport in 3D: runway pavement + painted markings (thresholds, designators,
// touchdown zone, aiming points, centreline), taxiways, aprons, terminals with lit
// windows, control tower, and the complete airfield lighting system with animation.
import * as Cesium from "cesium";
import { fromLocal, toLocal, clamp, D2R } from "../core/geo.js";
import { glowTexture, flareTexture, poolTexture } from "../render/textures.js";

const { Cartesian3, Color, GeometryInstance, ColorGeometryInstanceAttribute, NearFarScalar } = Cesium;
const GRAN = 4e-5;
const H = { apron: 0.05, twyShoulder: 0.08, twy: 0.12, twyMark: 0.2, pool: 0.24, rwyShoulder: 0.15, rwy: 0.28, rwyMark: 0.36, light: 0.55 };

const C = {
  asphalt: Color.fromBytes(46, 49, 54), asphaltLight: Color.fromBytes(62, 65, 70), shoulder: Color.fromBytes(78, 80, 78),
  twy: Color.fromBytes(58, 61, 66), apron: Color.fromBytes(118, 120, 122), white: Color.fromBytes(236, 238, 240),
  yellow: Color.fromBytes(240, 196, 40), roof: Color.fromBytes(150, 155, 162), hangarRoof: Color.fromBytes(170, 174, 178),
  tower: Color.fromBytes(205, 208, 212),
};
const L = {
  white: [1, 0.97, 0.88], yellow: [1, 0.78, 0.18], green: [0.18, 1, 0.42], red: [1, 0.12, 0.08], blue: [0.22, 0.45, 1],
  taxiGreen: [0.2, 1, 0.45], flood: [1, 0.86, 0.66], floodLed: [0.92, 0.95, 1], none: null,
};

// 3x5 stroke font for runway designators: rectangles [x0,y0,x1,y1]
const FONT = {
  0: [[0, 0, 3, 1], [0, 4, 3, 5], [0, 0, 1, 5], [2, 0, 3, 5]], 1: [[1, 0, 2, 5], [0.3, 3.6, 1, 4.4]],
  2: [[0, 4, 3, 5], [2, 2, 3, 5], [0, 2, 3, 3], [0, 0, 1, 3], [0, 0, 3, 1]], 3: [[0, 4, 3, 5], [0.6, 2, 3, 3], [0, 0, 3, 1], [2, 0, 3, 5]],
  4: [[0, 2, 1, 5], [0, 2, 3, 3], [2, 0, 3, 5]], 5: [[0, 4, 3, 5], [0, 2, 1, 5], [0, 2, 3, 3], [2, 0, 3, 3], [0, 0, 3, 1]],
  6: [[0, 0, 1, 5], [0, 4, 3, 5], [0, 2, 3, 3], [2, 0, 3, 3], [0, 0, 3, 1]], 7: [[0, 4, 3, 5], [2, 0, 3, 5]],
  8: [[0, 0, 1, 5], [2, 0, 3, 5], [0, 0, 3, 1], [0, 2, 3, 3], [0, 4, 3, 5]], 9: [[0, 2, 1, 5], [2, 0, 3, 5], [0, 4, 3, 5], [0, 2, 3, 3], [0, 0, 3, 1]],
  L: [[0, 0, 1, 5], [0, 0, 3, 1]], R: [[0, 0, 1, 5], [0, 4, 3, 5], [2, 2.6, 3, 5], [0, 2, 3, 3], [1.7, 0, 2.7, 2.2]], C: [[0, 0, 1, 5], [0, 4, 3, 5], [0, 0, 3, 1]],
};

function facadeMaterial(bands, wall, glass) {
  return new Cesium.Material({
    fabric: {
      uniforms: { wall, glass, warm: new Color(1, 0.84, 0.58, 1), night: 0, bands },
      source: `czm_material czm_getMaterial(czm_materialInput materialInput) {
        czm_material m = czm_getDefaultMaterial(materialInput);
        float t = materialInput.st.t;
        float s = materialInput.st.s;
        float b = fract(t * bands);
        float win = step(0.28, b) * step(b, 0.8) * step(0.05, t) * step(t, 0.95);
        m.diffuse = mix(wall.rgb, glass.rgb, win);
        m.specular = win * 0.45;
        m.shininess = 24.0;
        float lit = 0.35 + 0.65 * step(0.3, fract(sin(floor(s * 41.0) * 12.9898 + floor(t * bands) * 4.1) * 43758.5453));
        m.emission = warm.rgb * win * night * lit;
        return m;
      }`,
    },
  });
}

export class AirportScene {
  constructor(viewer, ap) {
    this.viewer = viewer;
    this.ap = ap;
    this.root = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.lightsBB = this.root.add(new Cesium.BillboardCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
    this.layoutRoot = null;
    this.lights = []; // all lights {bb, cA, cB, along, rw, state, size}
    this.bidi = [];
    this.flashers = [];
    this.papis = [];
    this.wigwags = [];
    this.beacons = [];
    this.obstruction = [];
    this.materials = [];
    this.vis = -1;
    this.glow = glowTexture();
    this.flare = flareTexture();
    this.layout = null;
    this.buildRunways();
  }

  destroy() { this.viewer.scene.primitives.remove(this.root); }

  // --------------------------------------------------------------- helpers
  cart(x, y, h) { const [lat, lon] = fromLocal(this.ap.lat, this.ap.lon, x, y); return Cartesian3.fromDegrees(lon, lat, h); }
  carts(pts, h = 0) { return pts.map(p => this.cart(p[0], p[1], h)); }
  poly(pts, h, color) {
    if (pts.length < 3) return null;
    return new GeometryInstance({
      geometry: new Cesium.PolygonGeometry({ polygonHierarchy: new Cesium.PolygonHierarchy(this.carts(pts)), height: h, granularity: GRAN, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
      attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) },
    });
  }
  corridor(pts, w, h, color) {
    const p = [];
    for (const q of pts) if (!p.length || Math.hypot(p.at(-1)[0] - q[0], p.at(-1)[1] - q[1]) > 0.3) p.push(q);
    if (p.length < 2) return null;
    return new GeometryInstance({
      geometry: new Cesium.CorridorGeometry({ positions: this.carts(p), width: w, height: h, granularity: GRAN, cornerType: Cesium.CornerType.ROUNDED, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
      attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) },
    });
  }
  prim(instances, parent = this.root, opts = {}) {
    instances = instances.filter(Boolean);
    if (!instances.length) return null;
    return parent.add(new Cesium.Primitive({
      geometryInstances: instances,
      appearance: new Cesium.PerInstanceColorAppearance({ flat: false, translucent: false, closed: !!opts.closed }),
      asynchronous: true, allowPicking: false, releaseGeometryInstances: true,
      shadows: opts.shadows ?? Cesium.ShadowMode.RECEIVE_ONLY,
    }));
  }
  /** light in airport-local coords. cA/cB: colour seen from LE / HE side of runway `rw` (bidirectional) */
  light(x, y, h, color, size, opts = {}) {
    const pos = this.cart(x, y, h);
    const bb = this.lightsBB.add({
      position: pos, image: opts.flare ? this.flare : this.glow, scale: size,
      scaleByDistance: opts.sbd || SBD_RWY, translucencyByDistance: opts.tbd,
      disableDepthTestDistance: 0, eyeOffset: EYE, color: Color.TRANSPARENT,
    });
    const l = { bb, color, size, cA: opts.cA, cB: opts.cB, along: opts.along, rw: opts.rw, state: -1, alpha: opts.alpha ?? 1, x, y, h, layout: !!opts.layout };
    this.lights.push(l);
    if (opts.cA !== undefined) this.bidi.push(l);
    return l;
  }

  // --------------------------------------------------------------- runways
  buildRunways() {
    const surf = [], shoulders = [], marks = [];
    const big = this.ap.size >= 2;
    this.ap.runways.forEach((rw, ri) => {
      const Lr = rw.lenLocal, w = rw.widthM;
      const R = (X, Y) => [rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y];
      const rect = (x0, x1, y0, y1) => [R(x0, y0), R(x1, y0), R(x1, y1), R(x0, y1)];
      surf.push(this.poly(rect(0, Lr, -w / 2, w / 2), H.rwy, rw.paved ? C.asphalt : Color.fromBytes(96, 92, 70)));
      if (w >= 40 && rw.paved) shoulders.push(this.poly(rect(-60, Lr + 60, -w / 2 - 7.5, w / 2 + 7.5), H.rwyShoulder, C.shoulder));
      if (!rw.paved) return;
      // ---- markings for each direction (end-frame: x from that end's start, y left of its heading)
      for (const end of rw.ends) {
        const flip = end.key === "he";
        const E = (x, y) => (flip ? R(Lr - x, -y) : R(x, y));
        const erect = (x0, x1, y0, y1) => [E(x0, y0), E(x1, y0), E(x1, y1), E(x0, y1)];
        const thr = end.disp || 0;
        // threshold piano keys
        const nBars = w >= 60 ? 16 : w >= 45 ? 12 : w >= 30 ? 8 : w >= 23 ? 6 : 4;
        const barW = 1.8, gap = 1.8, half = nBars / 2;
        for (let i = 0; i < half; i++) {
          const y = 3 + i * (barW + gap);
          marks.push(this.poly(erect(thr + 6, thr + 36, y, y + barW), H.rwyMark, C.white));
          marks.push(this.poly(erect(thr + 6, thr + 36, -y - barW, -y), H.rwyMark, C.white));
        }
        if (thr > 0) marks.push(this.poly(erect(thr - 1.5, thr, -w / 2 + 1, w / 2 - 1), H.rwyMark, C.white));
        // designator: number + optional letter (letter nearer the threshold)
        const m = String(end.ident || "").toUpperCase().match(/^(\d{1,2})([LRC])?/);
        if (m) {
          const num = m[1].padStart(2, "0"), letter = m[2];
          const gh = 18, gw = 9.5, spacing = 3;
          let x0 = thr + 48;
          if (letter) { this.glyph(marks, E, letter, x0, 0, gh, gw); x0 += gh + 6; }
          this.glyph(marks, E, num[0], x0, -(gw / 2 + spacing / 2), gh, gw);
          this.glyph(marks, E, num[1], x0, gw / 2 + spacing / 2, gh, gw);
        }
        // aiming point + touchdown zone
        if (Lr > 1300) {
          const aim = Lr >= 2400 ? 400 : 300;
          const ay = Math.max(6, w * 0.3);
          marks.push(this.poly(erect(thr + aim, thr + aim + 45, ay, ay + (w >= 45 ? 10 : 6)), H.rwyMark, C.white));
          marks.push(this.poly(erect(thr + aim, thr + aim + 45, -ay - (w >= 45 ? 10 : 6), -ay), H.rwyMark, C.white));
          const tdz = [[150, 3], [450, 2], [600, 2], [750, 1], [900, 1]];
          for (const [d, nb] of tdz) {
            if (d + 30 > Lr / 2) continue;
            for (let k = 0; k < nb; k++) {
              const y = ay + k * 3.2;
              marks.push(this.poly(erect(thr + d, thr + d + 22.5, y, y + 1.8), H.rwyMark, C.white));
              marks.push(this.poly(erect(thr + d, thr + d + 22.5, -y - 1.8, -y), H.rwyMark, C.white));
            }
          }
        }
      }
      // centreline + edge stripes
      const cw = w >= 45 ? 0.9 : 0.6;
      for (let x = 110; x + 36 < Lr - 110; x += 60) marks.push(this.poly(rect(x, x + 36, -cw / 2, cw / 2), H.rwyMark, C.white));
      if (w >= 30) {
        marks.push(this.poly(rect(0, Lr, w / 2 - 1.8, w / 2 - 0.9), H.rwyMark, C.white));
        marks.push(this.poly(rect(0, Lr, -w / 2 + 0.9, -w / 2 + 1.8), H.rwyMark, C.white));
      }
      if (big || rw.lighted) this.runwayLights(rw, ri, R);
    });
    this.prim(shoulders);
    this.prim(surf);
    this.prim(marks);
  }

  glyph(out, E, ch, x0, yc, gh, gw) {
    const g = FONT[ch];
    if (!g) return;
    // glyph x grows to the pilot's right (= -y in end frame), glyph y grows along the runway
    for (const [a, b, c, d] of g) {
      const ya = yc + gw / 2 - (a / 3) * gw, yb = yc + gw / 2 - (c / 3) * gw;
      const xa = x0 + (b / 5) * gh, xb = x0 + (d / 5) * gh;
      out.push(this.poly([E(xa, ya), E(xb, ya), E(xb, yb), E(xa, yb)], H.rwyMark, C.white));
    }
  }

  runwayLights(rw, ri, R) {
    const Lr = rw.lenLocal, w = rw.widthM, ap = this.ap;
    const at = (X, Y, h, color, size, o = {}) => { const [x, y] = R(X, Y); return this.light(x, y, h, color, size, { ...o, rw, along: o.along ?? X }); };
    const precision = rw.als === "alsf2";
    // edge lights
    for (let X = 0; X <= Lr + 0.1; X += 60) {
      const xx = Math.min(X, Lr);
      const nearHE = xx > Lr - 600, nearLE = xx < 600;
      for (const s of [1, -1]) {
        at(xx, s * (w / 2 + 1.5), H.light, null, 0.34, { cA: nearHE && precision ? L.yellow : L.white, cB: nearLE && precision ? L.yellow : L.white });
      }
    }
    // threshold / end bars at both ends (green toward approach, red toward runway)
    for (const end of rw.ends) {
      const isLE = end.key === "le";
      const X = isLE ? end.disp : Lr - end.disp;
      const wing = precision ? 12 : 0;
      for (let y = -w / 2 - wing; y <= w / 2 + wing + 0.01; y += 3) {
        const inside = Math.abs(y) <= w / 2 + 0.1;
        at(X + (isLE ? -0.8 : 0.8), y, H.light, null, 0.42, { cA: isLE ? L.green : (inside ? L.red : null), cB: isLE ? (inside ? L.red : null) : L.green, along: X });
      }
      if (precision || ap.size === 3) {
        // touchdown zone barrettes (visible to landing traffic only)
        for (let d = 60; d <= 900 && d < Lr / 2; d += 30) {
          const XX = isLE ? X + d : X - d;
          for (const s of [1, -1]) for (let k = 0; k < 3; k++) {
            const y = s * (11 + k * 1.5);
            at(XX, y, H.light, null, 0.24, { cA: isLE ? L.white : null, cB: isLE ? null : L.white, along: XX });
          }
        }
      }
      this.approachLights(rw, end, R, X, isLE);
    }
    // centreline lights
    if (precision || w >= 45) {
      let i = 0;
      for (let X = 15; X < Lr - 10; X += 15, i++) {
        const remA = Lr - X, remB = X;
        const col = rem => (rem < 300 ? L.red : rem < 900 ? (i % 2 ? L.red : L.white) : L.white);
        at(X, 0.6, H.light, null, 0.24, { cA: col(remA), cB: col(remB) });
      }
    }
  }

  approachLights(rw, end, R, X0, isLE) {
    const dir = isLE ? -1 : 1; // outward from the threshold
    const vis = isLE ? { cA: true } : { cB: true };
    const at = (d, y, h, color, size, o = {}) => {
      const [x, yy] = R(X0 + dir * d, isLE ? y : -y);
      return this.light(x, yy, h, color, size, { ...o, rw, along: X0, cA: vis.cA ? color : null, cB: vis.cB ? color : null });
    };
    const flasher = (d, delay) => {
      const [x, y] = R(X0 + dir * d, 0);
      const l = this.light(x, y, H.light + 1.2, L.white, 1.1, { flare: true, rw, along: X0, cA: vis.cA ? [1, 1, 1] : null, cB: vis.cB ? [1, 1, 1] : null, alpha: 0 });
      l.flashDelay = delay;
      this.flashers.push(l);
    };
    const pole = d => H.light + 0.4 + d * 0.006;
    if (rw.als === "alsf2") {
      for (let d = 30; d <= 900; d += 30) for (let k = -2; k <= 2; k++) at(d, k * 1.05, pole(d), L.white, 0.42);
      for (const [d, y0, y1] of [[150, 4, 7.6], [300, 4, 15.5]]) for (let y = y0; y <= y1; y += 1.5) { at(d, y, pole(d), L.white, 0.4); at(d, -y, pole(d), L.white, 0.4); }
      for (let d = 30; d <= 270; d += 30) for (const s of [1, -1]) for (let k = 0; k < 3; k++) at(d, s * (11 + k * 1.5), pole(d), L.red, 0.36);
      let k = 0;
      for (let d = 900; d >= 330; d -= 30) flasher(d, (k++) * 0.024);
    } else if (rw.als === "malsr") {
      for (let d = 60; d <= 420; d += 60) for (let k = -2; k <= 2; k++) at(d, k * 1.05, pole(d), L.white, 0.4);
      for (let y = 4; y <= 10; y += 1.5) { at(300, y, pole(300), L.white, 0.38); at(300, -y, pole(300), L.white, 0.38); }
      let k = 0;
      for (let d = 720; d >= 480; d -= 60) flasher(d, (k++) * 0.04);
    } else if (rw.als === "reil") {
      for (const s of [1, -1]) {
        const [x, y] = R(X0, (isLE ? 1 : -1) * s * (rw.widthM / 2 + 12));
        const l = this.light(x, y, H.light + 0.6, L.white, 1.0, { flare: true, rw, along: X0, cA: vis.cA ? [1, 1, 1] : null, cB: vis.cB ? [1, 1, 1] : null, alpha: 0 });
        l.reil = true;
        this.flashers.push(l);
      }
    }
    // PAPI on the left of the landing direction
    if (rw.lighted || this.ap.size >= 2) {
      const dist = Math.min(320, rw.lenLocal * 0.18);
      const settings = [3.5, 3.17, 2.83, 2.5];
      for (let k = 0; k < 4; k++) {
        const yl = rw.widthM / 2 + 15 + k * 9;
        const [x, y] = R(X0 - dir * dist, isLE ? yl : -yl);
        const l = this.light(x, y, H.light + 0.5, L.white, 0.62, { flare: true, rw, along: X0, cA: vis.cA ? L.white : null, cB: vis.cB ? L.white : null });
        l.papi = { setting: settings[k], tx: x, ty: y, hx: isLE ? rw.u[0] : -rw.u[0], hy: isLE ? rw.u[1] : -rw.u[1] };
        this.papis.push(l);
      }
    }
  }

  // --------------------------------------------------------------- layout
  setLayout(layout) {
    if (this.layoutRoot) { this.root.remove(this.layoutRoot); this.layoutRoot = null; }
    // drop previous layout lights
    const keep = this.lights.filter(l => !l.layout);
    for (const l of this.lights) if (l.layout) this.lightsBB.remove(l.bb);
    this.lights = keep;
    this.bidi = this.bidi.filter(l => !l.layout);
    this.wigwags = []; this.beacons = []; this.obstruction = [];
    this.materials = [];
    this.layout = layout;
    this.vis = -1;
    const R = this.layoutRoot = this.root.add(new Cesium.PrimitiveCollection());
    const ap = this.ap;
    const rws = ap.runways;
    const onRunway = (x, y, pad = 6) => rws.some(rw => {
      const dx = x - rw.a[0], dy = y - rw.a[1];
      const al = dx * rw.u[0] + dy * rw.u[1], lat = dx * rw.v[0] + dy * rw.v[1];
      return al > -60 && al < rw.lenLocal + 60 && Math.abs(lat) < rw.widthM / 2 + pad;
    });
    // pavement
    this.prim(layout.aprons.map(a => this.poly(a, H.apron, C.apron)), R);
    const tw = layout.taxiways.filter(t => t.pts.length >= 2);
    this.prim(tw.filter(t => !t.lane).map(t => this.corridor(t.pts, t.w + 7, H.twyShoulder, C.shoulder)), R);
    this.prim(tw.map(t => this.corridor(t.pts, t.w, t.lane ? H.twy - 0.02 : H.twy, t.lane ? C.asphaltLight : C.twy)), R);
    const marks = tw.map(t => this.corridor(t.pts, 0.38, H.twyMark, C.yellow));
    for (const s of layout.stands) if (s.line) marks.push(this.corridor(s.line, 0.3, H.twyMark, C.yellow));
    for (const h of layout.holds) {
      const dir = nearestDir(tw, h.x, h.y);
      if (!dir) continue;
      const w = (dir.w || 22) / 2;
      for (const [o, ww] of [[-1.6, 0.3], [-1.0, 0.3], [0.6, 0.3], [1.2, 0.3]]) {
        marks.push(this.corridor([[h.x + dir.dx * o - dir.dy * w, h.y + dir.dy * o + dir.dx * w], [h.x + dir.dx * o + dir.dy * w, h.y + dir.dy * o - dir.dx * w]], ww, H.twyMark, C.yellow));
      }
    }
    this.prim(marks, R);
    // buildings: walls with window bands + roofs
    const walls = [], roofs = [];
    for (const b0 of layout.buildings) {
      const pts = [];
      for (const p of b0.pts) if (!pts.length || Math.hypot(pts.at(-1)[0] - p[0], pts.at(-1)[1] - p[1]) > 0.5) pts.push(p);
      if (pts.length > 3 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 0.5) pts.pop();
      if (pts.length < 3) continue;
      const b = { ...b0, pts };
      const ring = [...pts, pts[0]];
      const top = Math.max(4, b.h);
      try {
        walls.push(new GeometryInstance({
          geometry: new Cesium.WallGeometry({
            positions: this.carts(ring), maximumHeights: ring.map(() => top), minimumHeights: ring.map(() => 0.05),
            vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat, granularity: GRAN,
          }),
        }));
      } catch { /* degenerate footprint */ }
      roofs.push(this.poly(b.pts, top, b.kind === "hangar" ? C.hangarRoof : C.roof));
      if (top > 28) this.obstruction.push(this.light(...centroid(b.pts), top + 1, L.red, 0.45, { layout: true }));
    }
    if (walls.length) {
      const mat = facadeMaterial(4, Color.fromBytes(168, 172, 178), Color.fromBytes(40, 62, 84));
      this.materials.push(mat);
      R.add(new Cesium.Primitive({
        geometryInstances: walls, appearance: new Cesium.MaterialAppearance({ material: mat, faceForward: true, translucent: false, closed: false }),
        asynchronous: true, allowPicking: false, shadows: Cesium.ShadowMode.ENABLED,
      }));
    }
    this.prim(roofs, R, { shadows: Cesium.ShadowMode.ENABLED });
    // control tower(s)
    for (const t of layout.towers.slice(0, 2)) this.tower(t, R);
    // ---- lights
    for (const t of tw) {
      const lane = t.lane;
      if (lane && ap.size < 3) continue;
      samplePolyline(t.pts, lane ? 45 : 30, (x, y) => { if (!onRunway(x, y)) this.light(x, y, H.light, L.taxiGreen, 0.2, { sbd: SBD_TWY, tbd: TBD_TWY, layout: true }); });
      if (!lane) {
        const off = t.w / 2 + 1.2;
        samplePolyline(t.pts, 60, (x, y, dx, dy) => {
          for (const s of [1, -1]) {
            const ex = x - dy * off * s, ey = y + dx * off * s;
            if (!onRunway(ex, ey, 10)) this.light(ex, ey, H.light, L.blue, 0.22, { sbd: SBD_TWY, tbd: TBD_TWY, layout: true });
          }
        });
      }
    }
    for (const a of layout.aprons) {
      samplePolyline([...a, a[0]], 60, (x, y) => { if (!onRunway(x, y, 12)) this.light(x, y, H.light, L.blue, 0.2, { sbd: SBD_TWY, tbd: TBD_TWY, layout: true }); });
    }
    // stop bars + runway guard lights
    for (const h of layout.holds) {
      const dir = nearestDir(tw, h.x, h.y);
      if (!dir) continue;
      const w = (dir.w || 22) / 2;
      for (let o = -w + 1.5; o <= w - 1.5; o += 3) this.light(h.x + dir.dy * o, h.y - dir.dx * o, H.light, L.red, 0.3, { layout: true, sbd: SBD_TWY });
      for (const s of [1, -1]) {
        const l = this.light(h.x + dir.dy * (w + 3) * s - dir.dx * 3, h.y - dir.dx * (w + 3) * s - dir.dy * 3, H.light + 0.8, L.yellow, 0.5, { layout: true, flare: true });
        l.wig = s > 0 ? 0 : 0.5;
        this.wigwags.push(l);
      }
    }
    // apron floodlights + light pools
    const pools = [];
    const led = ap.size === 3;
    for (const a of layout.aprons) {
      for (const [x, y] of gridInPolygon(a, 125)) {
        if (onRunway(x, y, 40)) continue;
        this.light(x, y, 26, led ? L.floodLed : L.flood, 0.75, { layout: true, sbd: SBD_FLOOD });
        if (pools.length < 900) pools.push(new GeometryInstance({ geometry: new Cesium.EllipseGeometry({ center: this.cart(x, y, 0), semiMajorAxis: 70, semiMinorAxis: 70, height: H.pool, granularity: 0.02, vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }) }));
      }
    }
    if (pools.length) {
      this.poolMat = Cesium.Material.fromType("Image", { image: poolTexture(), color: new Color(...(led ? L.floodLed : L.flood), 0) });
      R.add(new Cesium.Primitive({ geometryInstances: pools, appearance: new Cesium.MaterialAppearance({ material: this.poolMat, translucent: true, flat: true }), asynchronous: true, allowPicking: false }));
    }
  }

  tower(t, parent) {
    const pos = this.cart(t.x, t.y, 0);
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(pos);
    const at = z => Cesium.Matrix4.multiplyByTranslation(enu, new Cartesian3(0, 0, z), new Cesium.Matrix4());
    const h = t.h, cabH = Math.max(5, h * 0.09), shaftR = Math.max(2.5, h * 0.055), cabR = Math.max(5.5, h * 0.11);
    const cyl = (len, rTop, rBot, z, color) => new GeometryInstance({
      geometry: new Cesium.CylinderGeometry({ length: len, topRadius: rTop, bottomRadius: rBot, slices: 24, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
      modelMatrix: at(z), attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) },
    });
    this.prim([
      cyl(h - cabH, shaftR, shaftR * 1.25, (h - cabH) / 2, C.tower),
      cyl(1.6, cabR * 1.05, cabR * 0.85, h - cabH - 0.8, C.tower),
      cyl(1.2, cabR * 0.7, cabR * 1.08, h + 0.6, Color.fromBytes(120, 124, 130)),
      cyl(6, 0.25, 0.25, h + 4.2, Color.fromBytes(200, 60, 50)),
    ], parent, { closed: true, shadows: Cesium.ShadowMode.ENABLED });
    const mat = facadeMaterial(1.0, Color.fromBytes(60, 70, 78), Color.fromBytes(30, 60, 70));
    mat.uniforms.warm = new Color(0.55, 1.0, 0.8, 1);
    this.materials.push(mat);
    parent.add(new Cesium.Primitive({
      geometryInstances: new GeometryInstance({ geometry: new Cesium.CylinderGeometry({ length: cabH, topRadius: cabR * 1.08, bottomRadius: cabR, slices: 24, vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }), modelMatrix: at(h - cabH / 2) }),
      appearance: new Cesium.MaterialAppearance({ material: mat, faceForward: true, closed: true }), asynchronous: true, allowPicking: false,
    }));
    this.obstruction.push(this.light(t.x, t.y, h + 7.4, L.red, 0.55, { layout: true, flare: true }));
    const b = this.light(t.x, t.y, h + 2.2, L.green, 1.3, { layout: true, flare: true, sbd: SBD_BEACON });
    b.beacon = true;
    this.beacons.push(b);
  }

  // --------------------------------------------------------------- animation
  update(now, camera, night) {
    const t = now / 1000;
    const vis = Math.round((0.22 + 0.78 * night) * 50) / 50;
    const camCarto = camera.positionCartographic;
    const [cx, cy] = toLocal(this.ap.lat, this.ap.lon, camCarto.latitude / D2R, camCarto.longitude / D2R);
    const camH = camCarto.height;
    const recolorAll = vis !== this.vis;
    this.vis = vis;
    for (const m of this.materials) m.uniforms.night = night;
    if (this.poolMat) this.poolMat.uniforms.color.alpha = clamp(night * 0.55, 0, 0.55);
    // bidirectional lights: which side of each runway end is the camera on?
    const rwAlong = new Map();
    for (const l of this.bidi) {
      let a = rwAlong.get(l.rw);
      if (a === undefined) { a = (cx - l.rw.a[0]) * l.rw.u[0] + (cy - l.rw.a[1]) * l.rw.u[1]; rwAlong.set(l.rw, a); }
      const st = a < l.along ? 0 : 1;
      if (st !== l.state || recolorAll) { l.state = st; this.applyColor(l, st ? l.cB : l.cA, vis); }
    }
    if (recolorAll) for (const l of this.lights) if (l.cA === undefined && !l.flashDelay && !l.papi) this.applyColor(l, l.color, vis);
    // sequenced flashers ("the rabbit"), twice per second; REILs synchronized
    for (const l of this.flashers) {
      const visible = (l.state ? l.cB : l.cA) != null;
      let on = 0;
      if (l.reil) { const p = t % 1.0; on = p < 0.06 ? 1 : 0; }
      else { const p = (t % 0.5) - l.flashDelay; on = p >= 0 && p < 0.05 ? 1 - p / 0.05 : 0; }
      if (!visible) on = 0;
      tmp.red = tmp.green = tmp.blue = 1; tmp.alpha = on * (0.55 + 0.45 * night);
      l.bb.color = tmp;
      l.bb.scale = l.size * (0.7 + 0.6 * on);
    }
    // PAPI: white above each unit's setting angle, red below
    for (const l of this.papis) {
      const p = l.papi;
      const dx = cx - p.tx, dy = cy - p.ty;
      const behind = -(dx * p.hx + dy * p.hy); // distance along approach (outward)
      const visible = behind > 30;
      const ang = Math.atan2(camH - 1, Math.max(1, Math.hypot(dx, dy))) / D2R;
      const k = clamp((ang - p.setting) / 0.12 + 0.5, 0, 1);
      tmp.red = 1; tmp.green = 0.12 + 0.86 * k; tmp.blue = 0.08 + 0.8 * k;
      tmp.alpha = visible ? 0.4 + 0.6 * vis : 0;
      l.bb.color = tmp;
    }
    for (const l of this.wigwags) {
      const on = ((t + l.wig) % 1.0) < 0.5 ? 1 : 0.06;
      tmp.red = 1; tmp.green = 0.78; tmp.blue = 0.18; tmp.alpha = on * vis;
      l.bb.color = tmp;
    }
    for (const l of this.obstruction) {
      const on = (t % 2) < 1.2 ? 1 : 0.15;
      tmp.red = 1; tmp.green = 0.1; tmp.blue = 0.06; tmp.alpha = on * (0.4 + 0.6 * night);
      l.bb.color = tmp;
    }
    // rotating beacon: alternating green / white beams sweep past the viewer (12 rpm)
    for (const l of this.beacons) {
      const az = Math.atan2(cx - l.x, cy - l.y);
      const rot = t * Math.PI * 2 * 0.2;
      const g = Math.max(0, Math.cos(rot - az)) ** 24, w = Math.max(0, Math.cos(rot + Math.PI - az)) ** 24;
      const s = g + w;
      tmp.red = (0.18 * g + 1 * w) / (s || 1); tmp.green = 1; tmp.blue = (0.42 * g + 1 * w) / (s || 1);
      tmp.alpha = clamp(0.08 + s, 0, 1) * (0.3 + 0.7 * night);
      l.bb.color = tmp;
      l.bb.scale = l.size * (0.5 + s * 1.2);
    }
  }

  applyColor(l, c, vis) {
    if (!c) { l.bb.show = false; return; }
    l.bb.show = true;
    tmp.red = c[0]; tmp.green = c[1]; tmp.blue = c[2]; tmp.alpha = clamp(vis * l.alpha, 0, 1);
    l.bb.color = tmp;
  }
}

const tmp = new Color();
const EYE = new Cartesian3(0, 0, -0.9);
const SBD_RWY = new NearFarScalar(150, 1.0, 26000, 0.2);
const SBD_TWY = new NearFarScalar(120, 1.0, 12000, 0.2);
const SBD_FLOOD = new NearFarScalar(200, 1.0, 30000, 0.25);
const SBD_BEACON = new NearFarScalar(300, 1.0, 40000, 0.5);
const TBD_TWY = new NearFarScalar(4000, 1.0, 16000, 0.0);

function samplePolyline(pts, spacing, fn) {
  let carry = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-6) continue;
    const dx = (x1 - x0) / len, dy = (y1 - y0) / len;
    let d = carry;
    for (; d < len; d += spacing) fn(x0 + dx * d, y0 + dy * d, dx, dy);
    carry = d - len;
  }
}

function nearestDir(tws, x, y) {
  let best = null, bd = 60;
  for (const t of tws) {
    for (let i = 0; i < t.pts.length - 1; i++) {
      const [x0, y0] = t.pts[i], [x1, y1] = t.pts[i + 1];
      const dx = x1 - x0, dy = y1 - y0, L2 = dx * dx + dy * dy;
      if (L2 < 1e-6) continue;
      const f = clamp(((x - x0) * dx + (y - y0) * dy) / L2, 0, 1);
      const d = Math.hypot(x0 + dx * f - x, y0 + dy * f - y);
      if (d < bd) { bd = d; const l = Math.sqrt(L2); best = { dx: dx / l, dy: dy / l, w: t.w }; }
    }
  }
  return best;
}

function centroid(pts) {
  let x = 0, y = 0;
  for (const p of pts) { x += p[0]; y += p[1]; }
  return [x / pts.length, y / pts.length];
}

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function gridInPolygon(poly, step) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of poly) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const out = [];
  if ((x1 - x0) * (y1 - y0) > 2.5e7) step *= 1.6;
  for (let x = x0 + step / 2; x < x1; x += step) for (let y = y0 + step / 2; y < y1; y += step) if (pointInPoly(x, y, poly)) out.push([x, y]);
  return out;
}
