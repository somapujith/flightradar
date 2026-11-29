// Builds one airport in 3D: runway pavement + painted markings (thresholds, designators,
// touchdown zone, aiming points, centreline), taxiways, aprons, terminals with lit
// windows, control tower, and the complete airfield lighting system with animation.
import * as Cesium from "cesium";
import { fromLocal, toLocal, clamp, D2R } from "../core/geo.js";
import { glowTexture, flareTexture, poolTexture } from "../render/textures.js";
import { SignAtlas, signGeometry, decalGeometry, signMaterial, arrowAngle } from "./signs.js";
import { Mesh, detailAppearance, detailPrimitive, rng, hash2 } from "./mesh.js";
import { addBuilding, addTower, detailPalette, prepRing } from "./buildings.js";
import { CarParks, SpatialIndex, trees } from "./ground.js";
import { apronPrimitive, standMarkings } from "./apron.js";
import { ilsFurniture, approachPoles, windsock, windsockSpots } from "./furniture.js";

const { Cartesian3, Color, GeometryInstance, ColorGeometryInstanceAttribute, NearFarScalar } = Cesium;
const GRAN = 4e-5;
// Layer heights (m above the ellipsoid). Separations of >=0.15 m keep the log-depth buffer from
// z-fighting between stacked pavement layers out to ~20 km while staying invisible up close.
const H = { grass: 0.055, grassEdge: 0.07, lot: 0.085, apron: 0.1, twyShoulder: 0.25, twy: 0.4, rwyShoulder: 0.55, twyMark: 0.7, pool: 0.85, rwy: 1.0, rwyMark: 1.2, light: 1.45 };

const DEFAULT_PALETTE = {
  asphalt: Color.fromBytes(46, 49, 54), asphaltLight: Color.fromBytes(62, 65, 70), shoulder: Color.fromBytes(70, 72, 72),
  twy: Color.fromBytes(58, 61, 66), apron: Color.fromBytes(118, 120, 122), white: Color.fromBytes(236, 238, 240),
  yellow: Color.fromBytes(240, 196, 40), roof: Color.fromBytes(150, 155, 162), hangarRoof: Color.fromBytes(170, 174, 178),
  tower: Color.fromBytes(205, 208, 212), unpaved: Color.fromBytes(96, 92, 70),
  wall: Color.fromBytes(186, 188, 190), glass: Color.fromBytes(46, 92, 128), hangarWall: Color.fromBytes(186, 190, 194),
  hangarGlass: Color.fromBytes(52, 70, 88), mast: Color.fromBytes(150, 154, 158), towerRoof: Color.fromBytes(120, 124, 130),
  towerMast: Color.fromBytes(200, 60, 50), cabWall: Color.fromBytes(60, 70, 78), cabGlass: Color.fromBytes(30, 60, 70),
  // building detail (facades, roofs, rooftop clutter)
  facadeLight: Color.fromBytes(222, 222, 216), facadeWarm: Color.fromBytes(206, 194, 172), concrete: Color.fromBytes(188, 184, 176),
  cladding: Color.fromBytes(176, 182, 188), claddingDark: Color.fromBytes(108, 118, 128), hangarDoor: Color.fromBytes(196, 200, 204),
  roofMembrane: Color.fromBytes(214, 216, 214), roofConcrete: Color.fromBytes(168, 166, 160), roofMetal: Color.fromBytes(150, 156, 162),
  roofGravel: Color.fromBytes(132, 128, 120), roofGreen: Color.fromBytes(98, 124, 70), solar: Color.fromBytes(30, 46, 86),
  skylight: Color.fromBytes(150, 182, 204), hvac: Color.fromBytes(196, 198, 200), parapetTrim: Color.fromBytes(84, 88, 94),
  // ground detail
  deck: Color.fromBytes(96, 98, 102), carPark: Color.fromBytes(70, 72, 76), grass: Color.fromBytes(96, 128, 68),
  grassEdge: Color.fromBytes(150, 176, 104), tree: Color.fromBytes(62, 98, 52), standRed: Color.fromBytes(214, 54, 44),
};
/** live palette (mutated by setAirportPalette); read at build time by every AirportScene */
const C = Object.fromEntries(Object.entries(DEFAULT_PALETTE).map(([k, v]) => [k, v.clone()]));
const SCENES = new Set();

/**
 * Re-colour every airport (pavement, markings, buildings, tower, masts). `overrides` maps palette
 * keys (see getAirportPalette()) to Cesium.Color or CSS colour strings; pass null to restore the
 * defaults. Existing scenes are rebuilt in place (async, ~1 s for a large airport); new ones use it.
 */
export function setAirportPalette(overrides) {
  const next = overrides ? { ...DEFAULT_PALETTE, ...overrides } : DEFAULT_PALETTE;
  let changed = false;
  for (const k of Object.keys(DEFAULT_PALETTE)) {
    const v = next[k];
    const col = v instanceof Color ? v : typeof v === "string" ? Color.fromCssColorString(v) : Array.isArray(v) ? new Color(...v) : DEFAULT_PALETTE[k];
    if (!Color.equals(col, C[k])) { C[k] = col.clone(); changed = true; }
  }
  if (changed) for (const sc of SCENES) sc.rebuild();
}
export function getAirportPalette() { return Object.fromEntries(Object.entries(C).map(([k, v]) => [k, v.toCssHexString()])); }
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
  L: [[0, 0, 1, 5], [0, 0, 3, 1]], R: [[0, 0, 1, 5], [0, 4, 2.4, 5], [2, 2.6, 3, 4.5], [0, 2, 2.4, 3], [1.3, 1.1, 2.3, 2.2], [2, 0, 3, 1.3]], C: [[0, 0, 1, 5], [0, 4, 3, 5], [0, 0, 3, 1]],
};

export class AirportScene {
  constructor(viewer, ap) {
    this.viewer = viewer;
    this.ap = ap;
    this.init();
    SCENES.add(this);
  }

  init() {
    const viewer = this.viewer;
    this.root = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    // NB: BlendOption.TRANSLUCENT draws in the *opaque* pass with alpha blending + depth writes, so a
    // glow drawn before the pavement punches see-through holes in it. The default two-pass mode is correct.
    this.lightsBB = this.root.add(new Cesium.BillboardCollection());
    this.layoutRoot = null;
    this.lights = []; // all lights {bb, cA, cB, along, rw, state, size}
    this.bidi = [];
    this.faced = []; // unidirectional layout lights {face:[nx,ny]}: lit only for viewers in front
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
    this.job = null;
    this.detail = null;
    this.alsPts = []; // elevated approach lights [x, y, h] (stanchions are drawn under them)
    this.wsPrim = null;
    this.buildRunways();
  }

  destroy() { SCENES.delete(this); this.job = null; this.viewer.scene.primitives.remove(this.root); }

  /** rebuild all geometry + lights (e.g. after a palette change), keeping the current layout */
  rebuild() {
    const layout = this.layout;
    this.viewer.scene.primitives.remove(this.root);
    this.init();
    if (layout) this.setLayout(layout);
  }

  // --------------------------------------------------------------- helpers
  cart(x, y, h) { const [lat, lon] = fromLocal(this.ap.lat, this.ap.lon, x, y); return Cartesian3.fromDegrees(lon, lat, h); }
  carts(pts, h = 0) { return pts.map(p => this.cart(p[0], p[1], h)); }
  // Geometry inputs are sanitised (NaN, duplicate, zero-area / spike points dropped): a single
  // degenerate OSM feature must never reach Cesium's geometry combiner, where it would throw
  // ("vector must be normalized") inside the render loop and stop rendering altogether.
  poly(pts, h, color) {
    const p = cleanRing(pts);
    if (!p) return null;
    return new GeometryInstance({
      geometry: new Cesium.PolygonGeometry({ polygonHierarchy: new Cesium.PolygonHierarchy(this.carts(p)), height: h, granularity: GRAN, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
      attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) },
    });
  }
  corridor(pts, w, h, color) {
    const p = cleanLine(pts, 0.5);
    if (!p || !(w > 0)) return null;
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
    const l = { bb, color, size, cA: opts.cA, cB: opts.cB, along: opts.along, rw: opts.rw, state: -1, alpha: opts.alpha ?? 1, x, y, h, layout: !!opts.layout, face: opts.face };
    this.lights.push(l);
    if (opts.cA !== undefined) this.bidi.push(l);
    else if (opts.face && !opts.flare) this.faced.push(l);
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
      surf.push(this.poly(rect(0, Lr, -w / 2, w / 2), H.rwy, rw.paved ? C.asphalt : C.unpaved));
      if (w >= 40 && rw.paved) shoulders.push(this.poly(rect(-60, Lr + 60, -w / 2 - 7.5, w / 2 + 7.5), H.rwyShoulder, C.shoulder));
      if (!rw.paved) return;
      // ---- markings for each direction (end-frame: x from that end's start, y left of its heading)
      const us = /^[KP]/.test(this.ap.icao);
      const zones = []; // [x0, x1] runway-frame ranges kept clear of centreline dashes
      for (const end of rw.ends) {
        const flip = end.key === "he";
        const E = (x, y) => (flip ? R(Lr - x, -y) : R(x, y));
        const erect = (x0, x1, y0, y1) => [E(x0, y0), E(x1, y0), E(x1, y1), E(x0, y1)];
        const thr = Math.min(end.disp || 0, Lr * 0.4);
        if (w >= 40) {
          // paved overrun / blast pad beyond the runway end: yellow chevrons pointing at the runway
          for (const d of [8, 24, 40]) {
            const hw = w / 2 + 4, tip = -d, back = -d - Math.min(hw * 0.6, 14);
            for (const s of [1, -1]) marks.push(this.poly([E(tip, 0), E(back, s * hw), E(back - 1.8, s * hw), E(tip - 2.6, 0)], H.rwyMark, C.yellow));
          }
        }
        // threshold piano keys (6 m in from the threshold, 30 m long, symmetric about the centreline)
        const nBars = w >= 60 ? 16 : w >= 45 ? 12 : w >= 30 ? 8 : w >= 23 ? 6 : 4;
        const barW = 1.8, gap = 1.8, half = nBars / 2;
        for (let i = 0; i < half; i++) {
          const y = 3 + i * (barW + gap);
          marks.push(this.poly(erect(thr + 6, thr + 36, y, y + barW), H.rwyMark, C.white));
          marks.push(this.poly(erect(thr + 6, thr + 36, -y - barW, -y), H.rwyMark, C.white));
        }
        if (thr > 0) {
          // displaced threshold: transverse bar + arrows along the centreline in the displaced area
          marks.push(this.poly(erect(thr - 3, thr, -w / 2 + 1, w / 2 - 1), H.rwyMark, C.white));
          for (let x = 20; x + 40 < thr - 10; x += 60) {
            marks.push(this.poly(erect(x, x + 30, -0.45, 0.45), H.rwyMark, C.white));
            marks.push(this.poly([E(x + 40, 0), E(x + 30, 2.2), E(x + 30, -2.2)], H.rwyMark, C.white));
          }
        }
        // designator (reads correctly for the pilot on approach to this end): two digits side by
        // side (tens digit on the pilot's left), the L/R/C letter between them and the threshold.
        const m = String(end.ident || "").toUpperCase().match(/^(\d{1,2})([LRC])?$/);
        let desEnd = thr + 36;
        if (m) {
          // ICAO paints a leading zero ("09"), the FAA does not ("9")
          const digits = us ? String(+m[1]) : m[1].padStart(2, "0");
          const letter = m[2];
          const spacing = 3, gw = Math.min(9.5, (w - 8 - spacing) / 2), gh = gw * 1.9;
          let x0 = thr + 48;
          if (letter) { this.glyph(marks, E, letter, x0, 0, gh, gw); x0 += gh + 6; }
          if (digits.length === 1) this.glyph(marks, E, digits[0], x0, 0, gh, gw);
          else {
            this.glyph(marks, E, digits[0], x0, gw / 2 + spacing / 2, gh, gw);  // +y = pilot's left
            this.glyph(marks, E, digits[1], x0, -(gw / 2 + spacing / 2), gh, gw);
          }
          desEnd = x0 + gh;
        }
        zones.push(flip ? [Lr - desEnd - 12, Lr] : [0, desEnd + 12]);
        if (thr > 0) zones.push(flip ? [Lr - thr - 4, Lr - thr + 4] : [thr - 4, thr + 4]);
        // aiming point + touchdown zone (ICAO pattern: aiming point at 400 m on runways >= 2400 m)
        if (Lr > 1300) {
          const aim = Lr - thr >= 2400 ? 400 : 300;
          const ay = Math.max(6, w * 0.3), aw = w >= 45 ? 10 : 6;
          marks.push(this.poly(erect(thr + aim, thr + aim + 45, ay, ay + aw), H.rwyMark, C.white));
          marks.push(this.poly(erect(thr + aim, thr + aim + 45, -ay - aw, -ay), H.rwyMark, C.white));
          const tdz = aim === 400 ? [[150, 3], [300, 3], [550, 2], [700, 2], [850, 1]] : [[150, 3], [450, 3], [600, 2], [750, 2], [900, 1]];
          for (const [d, nb] of tdz) {
            if (d + 30 > (Lr - thr) / 2) continue;
            for (let k = 0; k < nb; k++) {
              const y = ay + k * 3.2;
              marks.push(this.poly(erect(thr + d, thr + d + 22.5, y, y + 1.8), H.rwyMark, C.white));
              marks.push(this.poly(erect(thr + d, thr + d + 22.5, -y - 1.8, -y), H.rwyMark, C.white));
            }
          }
        }
      }
      // centreline dashes (36 m stripe / 24 m gap) between the designators + edge stripes
      const cw = w >= 45 ? 0.9 : 0.6;
      const clear = (x0, x1) => !zones.some(([z0, z1]) => x1 > z0 && x0 < z1);
      const cStart = Math.max(...zones.filter(z => z[0] === 0).map(z => z[1]), 0), cEnd = Math.min(...zones.filter(z => z[1] === Lr).map(z => z[0]), Lr);
      const span = cEnd - cStart, nDash = Math.max(0, Math.floor((span + 24) / 60));
      const off = cStart + (span - (nDash * 60 - 24)) / 2;
      for (let i = 0; i < nDash; i++) { const x = off + i * 60; if (clear(x, x + 36)) marks.push(this.poly(rect(x, x + 36, -cw / 2, cw / 2), H.rwyMark, C.white)); }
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
    const instrument = precision || rw.als === "malsr";
    const dLE = Math.min(rw.ends[0].disp || 0, Lr * 0.4), dHE = Math.min(rw.ends[1].disp || 0, Lr * 0.4);
    // cA = face seen by traffic moving LE->HE (camera on the LE side of the light), cB = the reverse.
    // Edge lights: white; the last 600 m (or third) of an instrument runway yellow (caution zone);
    // red toward the approach where they line a displaced threshold area.
    const caution = Math.min(600, Lr / 3);
    const nEdge = Math.max(2, Math.round(Lr / 60));
    for (let i = 0; i <= nEdge; i++) {
      const X = (Lr * i) / nEdge;
      const cA = X < dLE - 1 ? L.red : instrument && X > Lr - caution ? L.yellow : L.white;
      const cB = X > Lr - dHE + 1 ? L.red : instrument && X < caution ? L.yellow : L.white;
      for (const s of [1, -1]) at(X, s * (w / 2 + 1.5), H.light, null, 0.34, { cA, cB });
    }
    // threshold (green toward the approach) / runway end (red toward the runway) bars
    for (const end of rw.ends) {
      const isLE = end.key === "le";
      const disp = isLE ? dLE : dHE;
      const X = isLE ? disp : Lr - disp;
      const out = isLE ? -1 : 1; // outward from the runway at this end
      const wing = precision || disp > 0 ? 12 : 0;
      const face = (toApproach, toRunway) => (isLE ? { cA: toApproach, cB: toRunway } : { cA: toRunway, cB: toApproach });
      for (let y = -w / 2 - wing; y <= w / 2 + wing + 0.01; y += 3) {
        const inside = Math.abs(y) <= w / 2 + 0.1;
        // combined threshold/end light unless the threshold is displaced (then the end bar sits at the pavement end)
        at(X + out * 0.8, y, H.light, null, 0.42, { ...face(L.green, inside && disp <= 0 ? L.red : null), along: X });
        if (disp > 0 && inside) at(isLE ? 0.8 : Lr - 0.8, y, H.light, null, 0.42, { ...face(null, L.red), along: isLE ? 0 : Lr });
      }
      if (precision || ap.size === 3) {
        // touchdown zone barrettes (visible to landing traffic only), first 900 m
        for (let d = 30; d <= 900 && d < (Lr - dLE - dHE) / 2; d += 30) {
          const XX = X - out * d;
          for (const s of [1, -1]) for (let k = 0; k < 3; k++) at(XX, s * (11 + k * 1.5), H.light, null, 0.24, { ...face(L.white, null), along: XX });
        }
      }
      this.approachLights(rw, end, R, X, isLE);
    }
    // centreline lights: white, alternating red/white 900-300 m before the end, red for the last 300 m
    if (precision || w >= 45) {
      const n = Math.floor((Lr - 15) / 15);
      for (let i = 1; i < n; i++) {
        const X = i * 15;
        const col = rem => (rem < 300 ? L.red : rem < 900 ? (i % 2 ? L.red : L.white) : L.white);
        at(X, 0.6, H.light, null, 0.24, { cA: col(Lr - X), cB: col(X) });
      }
    }
  }

  approachLights(rw, end, R, X0, isLE) {
    const dir = isLE ? -1 : 1; // outward from the threshold, along the extended centreline
    const vis = isLE ? { cA: true } : { cB: true };
    const at = (d, y, h, color, size, o = {}) => {
      const [x, yy] = R(X0 + dir * d, isLE ? y : -y);
      this.alsPts.push([x, yy, h]);
      return this.light(x, yy, h, color, size, { ...o, rw, along: X0, cA: vis.cA ? color : null, cB: vis.cB ? color : null });
    };
    const flasher = (d, delay) => {
      const [x, y] = R(X0 + dir * d, 0);
      this.alsPts.push([x, y, pole(d) + 0.6]);
      const l = this.light(x, y, pole(d) + 0.8, L.white, 0.8, { flare: true, rw, along: X0, cA: vis.cA ? [1, 1, 1] : null, cB: vis.cB ? [1, 1, 1] : null, alpha: 0 });
      l.flashDelay = delay;
      this.flashers.push(l);
    };
    const pole = d => H.light + 0.3 + d * 0.006;
    if (rw.als === "alsf2") {
      // ALSF-2: 5-light centreline barrettes every 30 m to 900 m, crossbars at 150/300 m,
      // red side-row barrettes over the inner 300 m, sequenced flashers from 330 m outward.
      for (let d = 30; d <= 900; d += 30) for (let k = -2; k <= 2; k++) at(d, k * 1.05, pole(d), L.white, 0.34);
      for (const [d, y0, y1] of [[150, 4, 7.6], [300, 4, 15.5]]) for (let y = y0; y <= y1; y += 1.5) { at(d, y, pole(d), L.white, 0.4); at(d, -y, pole(d), L.white, 0.4); }
      for (let d = 30; d <= 270; d += 30) for (const s of [1, -1]) for (let k = 0; k < 3; k++) at(d, s * (11 + k * 1.5), pole(d), L.red, 0.36);
      let k = 0;
      for (let d = 900; d >= 330; d -= 30) flasher(d, (k++) * 0.024); // outermost fires first: the "rabbit" runs toward the runway
    } else if (rw.als === "malsr") {
      // MALSR: steady barrettes every 60 m to 420 m, crossbar at 300 m, 5 sequenced flashers 480-720 m
      for (let d = 60; d <= 420; d += 60) for (let k = -2; k <= 2; k++) at(d, k * 1.05, pole(d), L.white, 0.34);
      for (let y = 4; y <= 10; y += 1.5) { at(300, y, pole(300), L.white, 0.38); at(300, -y, pole(300), L.white, 0.38); }
      let k = 0;
      for (let d = 720; d >= 480; d -= 60) flasher(d, (k++) * 0.04);
    } else if (rw.als === "reil") {
      for (const s of [1, -1]) {
        const [x, y] = R(X0, s * (rw.widthM / 2 + 12));
        const l = this.light(x, y, H.light + 0.6, L.white, 0.8, { flare: true, rw, along: X0, cA: vis.cA ? [1, 1, 1] : null, cB: vis.cB ? [1, 1, 1] : null, alpha: 0 });
        l.reil = true;
        this.flashers.push(l);
      }
    }
    // PAPI: 4 units on the left of the landing direction, abeam the ILS touchdown point.
    // Unit nearest the runway has the highest setting -> on a 3° path: 2 red (inner) + 2 white (outer).
    if (rw.lighted || this.ap.size >= 2) {
      const dist = Math.min(320, rw.lenLocal * 0.18);
      const settings = [3.5, 3.17, 2.83, 2.5];
      for (let k = 0; k < 4; k++) {
        const yl = rw.widthM / 2 + 15 + k * 9;
        const [x, y] = R(X0 - dir * dist, isLE ? yl : -yl);
        const l = this.light(x, y, H.light + 0.5, L.white, 0.45, { flare: true });
        l.papi = { setting: settings[k], tx: x, ty: y, h: H.light + 0.5, hx: isLE ? rw.u[0] : -rw.u[0], hy: isLE ? rw.u[1] : -rw.u[1] };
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
    this.faced = [];
    this.wigwags = []; this.beacons = []; this.obstruction = [];
    this.materials = [];
    this.poolMat = null;
    this.job = null;
    this.wsPrim = null;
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
    // pavement: aprons carry a slab-joint material (metre texture coordinates)
    const ap0 = apronPrimitive(this, layout.aprons.map(a => cleanRing(a)).filter(Boolean), C.apron, H.apron, GRAN);
    if (ap0) R.add(ap0.primitive);
    const tw = layout.taxiways.filter(t => t.pts.length >= 2);
    this.prim(tw.filter(t => !t.lane).map(t => this.corridor(t.pts, t.w + 7, H.twyShoulder, C.shoulder)), R);
    this.prim(tw.map(t => this.corridor(t.pts, t.w, t.lane ? H.twy - 0.08 : H.twy, t.lane ? C.asphaltLight : C.twy)), R);
    const marks = tw.map(t => this.corridor(t.pts, 0.45, H.twyMark, C.yellow));
    for (const s of layout.stands) if (s.line) marks.push(this.corridor(s.line, 0.3, H.twyMark, C.yellow));
    // holding positions: classify + orient (a = unit vector along the taxiway pointing at the runway)
    const nearestRwy = (x, y) => {
      let best = null;
      for (const rw of rws) {
        const dx = x - rw.a[0], dy = y - rw.a[1];
        const al = clamp(dx * rw.u[0] + dy * rw.u[1], 0, rw.lenLocal);
        const px = rw.a[0] + rw.u[0] * al, py = rw.a[1] + rw.u[1] * al, d = Math.hypot(px - x, py - y);
        if (!best || d < best.d) best = { d, nx: (px - x) / (d || 1), ny: (py - y) / (d || 1), rw };
      }
      return best;
    };
    const holds = this.holds = [];
    for (const h of layout.holds) {
      const dir = nearestDir(tw, h.x, h.y);
      if (!dir) continue;
      const nr = nearestRwy(h.x, h.y);
      const sg = nr ? Math.sign(dir.dx * nr.nx + dir.dy * nr.ny) || 1 : 1;
      const cat = h.cat === "ILS" ? "ils" : h.cat === "runway" || (!h.cat && nr && nr.d < 160) ? "runway" : "intermediate";
      holds.push({ x: h.x, y: h.y, ax: dir.dx * sg, ay: dir.dy * sg, hw: (dir.w || 22) / 2, cat, rw: nr?.rw, ref: dir.ref });
    }
    for (const h of holds) {
      const px = -h.ay, py = h.ax; // across the taxiway
      const P = (o, c) => [h.x + h.ax * o + px * c, h.y + h.ay * o + py * c];
      const bar = (o0, o1, c0, c1) => marks.push(this.poly([P(o0, c0), P(o1, c0), P(o1, c1), P(o0, c1)], H.twyMark, C.yellow));
      const dashed = o => { for (let c = -h.hw + 0.5; c + 0.9 <= h.hw - 0.3; c += 1.8) bar(o - 0.15, o + 0.15, c, c + 0.9); };
      if (h.cat === "runway") {
        // runway holding position: two solid lines (taxiway side) + two dashed lines (runway side)
        bar(-1.2, -0.9, -h.hw + 0.3, h.hw - 0.3); bar(-0.6, -0.3, -h.hw + 0.3, h.hw - 0.3);
        dashed(0.45); dashed(1.05);
      } else if (h.cat === "ils") {
        // ILS critical area hold: ladder
        bar(-1.05, -0.75, -h.hw + 0.3, h.hw - 0.3); bar(0.75, 1.05, -h.hw + 0.3, h.hw - 0.3);
        for (let c = -h.hw + 1; c <= h.hw - 1; c += 3) bar(-0.75, 0.75, c - 0.15, c + 0.15);
      } else dashed(0);
    }
    // stand lead-in lines + stop bars where OSM has no painted line; apron edge lines
    for (const st of layout.stands) {
      if (st.line || st.hdg == null) continue;
      const f = [Math.sin(st.hdg * D2R), Math.cos(st.hdg * D2R)];
      const A = [st.x - f[0] * 48, st.y - f[1] * 48], B = [st.x + f[0] * 8, st.y + f[1] * 8];
      marks.push(this.corridor([A, B], 0.3, H.twyMark, C.yellow));
      marks.push(this.corridor([[B[0] - f[1] * 2.2, B[1] + f[0] * 2.2], [B[0] + f[1] * 2.2, B[1] - f[0] * 2.2]], 0.45, H.twyMark, C.yellow));
    }
    const pavedTw = pavementIndex(tw, []);
    for (const a of layout.aprons) {
      let run = [];
      const flush = () => { if (run.length >= 2) marks.push(this.corridor(run, 0.25, H.twyMark, C.yellow)); run = []; };
      samplePolyline([...a, a[0]], 8, (x, y) => { if (pavedTw(x, y, 1) || onRunway(x, y, 30)) flush(); else run.push([x, y]); });
      flush();
    }
    this.prim(marks, R);
    this.buildSigns(layout, tw, holds, R, onRunway);
    // buildings, towers, roof clutter, stand markings, car parks, trees, grass: built incrementally
    // over the next frames (see stepJob) so a big hub never stalls the render loop
    this.job = this.detailJob(layout, R, tw, onRunway);
    // ---- lights
    const paved = pavementIndex(tw, layout.aprons);
    for (const t of tw) {
      const lane = t.lane;
      if (lane && ap.size < 3) continue;
      let n = 0;
      samplePolyline(t.pts, lane ? 45 : 30, (x, y) => {
        if (onRunway(x, y)) return;
        // lead-on/off lights inside the runway strip alternate green/yellow
        const col = !lane && onRunway(x, y, 75) && (n++ % 2) ? L.yellow : L.taxiGreen;
        this.light(x, y, H.light, col, 0.24, { sbd: SBD_TWYC, tbd: TBD_TWYC, layout: true });
      });
      // lead-off lights on the runway: rapid-exit centrelines curving off the runway centreline
      if (!lane) {
        let k = 0;
        samplePolyline(t.pts, 15, (x, y, dx, dy) => {
          const rw = rws.find(r => { const ex = x - r.a[0], ey = y - r.a[1], al = ex * r.u[0] + ey * r.u[1], la = ex * r.v[0] + ey * r.v[1]; return al > 0 && al < r.lenLocal && Math.abs(la) < r.widthM / 2 + 1 && Math.abs(la) > 3; });
          if (!rw || Math.abs(dx * rw.u[0] + dy * rw.u[1]) < 0.7) return; // only shallow (rapid exit) angles
          this.light(x, y, H.light, (k++ % 2) ? L.yellow : L.taxiGreen, 0.22, { sbd: SBD_TWYC, tbd: TBD_TWYC, layout: true });
        });
      }
      if (!lane) {
        const off = t.w / 2 + 1.2;
        samplePolyline(t.pts, 60, (x, y, dx, dy) => {
          for (const s of [1, -1]) {
            const ex = x - dy * off * s, ey = y + dx * off * s;
            if (!onRunway(ex, ey, 10) && !paved(ex, ey, 0.6)) this.light(ex, ey, H.light, L.blue, 0.22, { sbd: SBD_TWY, tbd: TBD_TWY, layout: true });
          }
        });
      }
    }
    for (const a of layout.aprons) {
      samplePolyline([...a, a[0]], 60, (x, y) => { if (!onRunway(x, y, 12) && !paved(x, y, 3, a)) this.light(x, y, H.light, L.blue, 0.2, { sbd: SBD_TWY, tbd: TBD_TWY, layout: true }); });
    }
    // stop bars (red, unidirectional toward traffic approaching the runway) + elevated runway guard
    // lights (wig-wags) at runway holds; three yellow lights at intermediate holding positions
    for (const h of holds) {
      const px = -h.ay, py = h.ax, face = [-h.ax, -h.ay];
      if (h.cat === "intermediate") {
        for (const c of [-1.5, 0, 1.5]) this.light(h.x + px * c, h.y + py * c, H.light, L.yellow, 0.2, { layout: true, sbd: SBD_TWY, tbd: TBD_TWY, face });
        continue;
      }
      const n = Math.max(2, Math.round((h.hw * 2 - 3) / 3));
      for (let i = 0; i <= n; i++) {
        const c = -h.hw + 1.5 + (i * (h.hw * 2 - 3)) / n;
        this.light(h.x - h.ax * 0.3 + px * c, h.y - h.ay * 0.3 + py * c, H.light, L.red, 0.26, { layout: true, sbd: SBD_TWY, tbd: TBD_TWY, face });
      }
      if (h.cat !== "runway") continue;
      for (const s of [1, -1]) {
        const l = this.light(h.x - h.ax * 3 + px * (h.hw + 3) * s, h.y - h.ay * 3 + py * (h.hw + 3) * s, H.light + 0.8, L.yellow, 0.4, { layout: true, flare: true, sbd: SBD_TWY, tbd: TBD_TWY });
        l.wig = s > 0 ? 0 : 0.5;
        l.face = face;
        this.wigwags.push(l);
      }
    }
    // apron floodlights + light pools
    const pools = [];
    const led = ap.size === 3;
    const masts = [];
    const mastCol = ColorGeometryInstanceAttribute.fromColor(C.mast);
    for (const a of layout.aprons) {
      for (const [x, y] of gridInPolygon(a, 125)) {
        if (onRunway(x, y, 40)) continue;
        const fl = this.light(x, y, 25.6, led ? L.floodLed : L.flood, 0.75, { layout: true, sbd: SBD_FLOOD });
        fl.flood = true;
        if (masts.length < 1200) {
          const enu = Cesium.Transforms.eastNorthUpToFixedFrame(this.cart(x, y, 0));
          masts.push(new GeometryInstance({ geometry: MAST_GEOM, modelMatrix: Cesium.Matrix4.multiplyByTranslation(enu, new Cartesian3(0, 0, 12.5), new Cesium.Matrix4()), attributes: { color: mastCol } }));
          masts.push(new GeometryInstance({ geometry: HEAD_GEOM, modelMatrix: Cesium.Matrix4.multiplyByTranslation(enu, new Cartesian3(0, 0, 25.5), new Cesium.Matrix4()), attributes: { color: mastCol } }));
        }
        if (pools.length < 900) pools.push(new GeometryInstance({ geometry: new Cesium.EllipseGeometry({ center: this.cart(x, y, 0), semiMajorAxis: 70, semiMinorAxis: 70, height: H.pool, granularity: 0.02, vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }) }));
      }
    }
    this.prim(masts, R, { closed: true, shadows: Cesium.ShadowMode.ENABLED });
    if (pools.length) {
      this.poolMat = Cesium.Material.fromType("Image", { image: poolTexture(), color: new Color(...(led ? L.floodLed : L.flood), 0) });
      R.add(new Cesium.Primitive({ geometryInstances: pools, appearance: new Cesium.MaterialAppearance({ material: this.poolMat, translucent: true, flat: true }), asynchronous: true, allowPicking: false }));
    }
  }

  // --------------------------------------------------------------- building / ground detail
  /** generator: builds all static detail into merged meshes, yielding often; primitives are
   *  created one per step. Layers: body (buildings + tower, always drawn), near (roof clutter,
   *  doors, lamps, cars, trees; < 3.5 km), marks (stand markings; < 7 km), grass + lot surfaces. */
  *detailJob(layout, R, tw, onRunway) {
    const t0 = performance.now();
    const stats = this.detailStats = { buildings: 0, lots: 0, cars: 0, trees: 0, stands: 0, verts: {}, prims: 0, ms: 0 };
    const P = detailPalette(C);
    const cart = (x, y, h) => this.cart(x, y, h);
    const M = new Mesh(cart), N = new Mesh(cart), K = new Mesh(cart);
    // spatial indexes
    const aIdx = new SpatialIndex(150), bIdx = new SpatialIndex(100), blk = new SpatialIndex(100);
    for (const a of layout.aprons) aIdx.addPoly(a);
    const rings = [];
    for (const b of layout.buildings) {
      if (b.outline || b.kind === "tower" && b.part) continue;
      const r = prepRing(b.pts);
      if (r && !(b.minH > 2)) { bIdx.addPoly(r, b); rings.push(r); }
    }
    for (const t of tw) if (!t.lane) for (let i = 0; i < t.pts.length - 1; i++) blk.addSeg(t.pts[i][0], t.pts[i][1], t.pts[i + 1][0], t.pts[i + 1][1], t.w / 2 + 1.5);
    const apronCentroids = layout.aprons.map(a => centroid(a));
    const apronDir = (x, y) => {
      let best = null, bd = 700;
      for (const [ax, ay] of apronCentroids) { const d = Math.hypot(ax - x, ay - y); if (d < bd) { bd = d; best = [ax - x, ay - y]; } }
      return best;
    };
    const parks = new CarParks(N, P, bIdx, stats, this.ap.size === 3 ? 3200 : 1800);
    const ctx = { P, stats, apronDir, lot: (ring, z, seed, deck, under) => parks.lot(ring, z, seed, deck, under) };
    yield;
    // control tower(s)
    this.jobPhase = "towers";
    for (const t of layout.towers.slice(0, 2)) {
      if (!Number.isFinite(t.x) || !Number.isFinite(t.y)) continue;
      const top = t.parts ? t.h + 1 : addTower(M, N, t, P);
      this.obstruction.push(this.light(t.x, t.y, top + 6.8, L.red, 0.55, { layout: true, flare: true }));
      const bcn = this.light(t.x, t.y, top + 2.0, L.green, 0.9, { layout: true, flare: true, sbd: SBD_BEACON });
      bcn.beacon = true;
      this.beacons.push(bcn);
    }
    // airfield furniture: ILS localizer arrays / glideslopes / shelters, approach-light stanchions
    try {
      const clear = (x, y) => !!bIdx.hit(x, y) || !!blk.hit(x, y) || !!aIdx.hit(x, y) || onRunway(x, y, 40);
      Object.assign(stats, ilsFurniture(M, N, this.ap, clear));
      approachPoles(N, this.alsPts);
    } catch (e) { console.warn("[airport] furniture", e); }
    this.wsSpots = windsockSpots(this.ap, layout);
    this.buildWindsocks(R);
    // buildings
    this.jobPhase = "buildings";
    let k = 0;
    for (const b of layout.buildings) {
      try { addBuilding(M, N, b, ctx); } catch (e) { if (!this._bWarn) { this._bWarn = true; console.warn("[airport] building", e); } }
      if (!b.outline && b.h > 28 && b.kind !== "tower") this.obstruction.push(this.light(...centroid(b.pts), b.h + 1, L.red, 0.45, { layout: true }));
      if (++k % 25 === 0) yield;
    }
    yield;
    // stand markings
    this.jobPhase = "marks";
    const mq = {
      P, onApron: (x, y) => !!aIdx.hit(x, y),
      blocked: (x, y) => !!bIdx.hit(x, y) || !!blk.hit(x, y) || onRunway(x, y, 20),
    };
    for (let i0 = 0; i0 < layout.stands.length; i0 += 40) {
      try { standMarkings(K, layout.stands, mq, stats, i0, i0 + 40); } catch (e) { console.warn("[airport] stand markings", e); break; }
      yield;
    }
    this.jobPhase = "lots";
    // car parks (surface lots; multi-storey decks come from their buildings)
    k = 0;
    const lots = (layout.parking || []).map(p => ({ p, d: Math.hypot(...centroid(p.pts)) })).sort((a, b) => a.d - b.d).map(e => e.p);
    for (const p of lots) {
      if (p.t === "multi-storey" || p.t === "rooftop") continue;
      try { parks.lot(p.pts, 0, hash2(p.id || 0, k)); } catch (e) { if (!this._pWarn) { this._pWarn = true; console.warn("[airport] car park", e); } }
      if (++k % 8 === 0) yield;
    }
    // trees
    this.jobPhase = "trees";
    try { trees(N, layout, P, stats, bIdx); } catch (e) { console.warn("[airport] trees", e); }
    yield;
    this.jobPhase = "ground";
    // flat ground polygons: grass islands (+ light edge) and car-park asphalt
    const ground = [], edges = [];
    for (const g of layout.grass || []) {
      const ring = cleanRing(g);
      if (!ring) continue;
      ground.push(this.poly(ring, H.grass, C.grass));
      edges.push(this.corridor([...ring, ring[0]], 2.4, H.grassEdge, C.grassEdge));
    }
    for (const ring of parks.surfaces) ground.push(this.poly(ring, H.lot, C.carPark));
    if (ground.length) this.prim(ground, R);
    if (edges.length) this.prim(edges, R);
    // detail primitives
    this.jobPhase = "meshes";
    stats.verts = { body: M.verts, near: N.verts, marks: K.verts };
    if (!this.detail) this.detail = detailAppearance(C.glass);
    this.materials.push(this.detail.material);
    const SH = Cesium.ShadowMode;
    const layers = [[M, null, SH.CAST_ONLY], [N, [0, 3500], SH.ENABLED], [K, [0, 7000], SH.RECEIVE_ONLY]];
    for (const [mesh, ddc, shadows] of layers) {
      if (mesh.empty) continue;
      yield* mesh.build(ddc, group => { R.add(detailPrimitive(group, this.detail.appearance, shadows)); stats.prims++; }, 90000);
    }
    this.vis = -1; // colour the lights created above
    stats.ms = Math.round(performance.now() - t0);
  }

  /** windsocks (own small primitive: rebuilt when the reported wind changes) */
  buildWindsocks(parent = this.layoutRoot) {
    if (!parent || !this.wsSpots?.length) return;
    const wind = globalThis.__radar?.ctx?.sim?.ops?.peek?.(this.ap.icao)?.wind;
    this.wsWind = { dir: Number.isFinite(wind?.dir) ? wind.dir : 240, spd: Number.isFinite(wind?.spd) ? wind.spd : 8 };
    const W = new Mesh((x, y, h) => this.cart(x, y, h));
    for (const [x, y] of this.wsSpots.slice(0, 24)) windsock(W, x, y, this.wsWind.dir, this.wsWind.spd);
    if (!this.detail) this.detail = detailAppearance(C.glass);
    const groups = W.instances([0, 6000]);
    if (this.wsPrim && !this.wsPrim.isDestroyed()) parent.remove(this.wsPrim);
    this.wsPrim = groups.length ? parent.add(detailPrimitive(groups[0], this.detail.appearance, Cesium.ShadowMode.ENABLED)) : null;
  }

  checkWind(now) {
    if (!this.wsPrim || now - (this.wsCheck || 0) < 10000) return;
    this.wsCheck = now;
    const w = globalThis.__radar?.ctx?.sim?.ops?.peek?.(this.ap.icao)?.wind;
    if (!w || !Number.isFinite(w.dir)) return;
    const dd = Math.abs(((w.dir - this.wsWind.dir) % 360 + 540) % 360 - 180);
    if (dd > 15 || Math.abs((w.spd || 0) - this.wsWind.spd) > 5) this.buildWindsocks();
  }

  /** advance the detail job within a small time budget (called every frame) */
  stepJob(budget = 7) {
    const t0 = performance.now();
    try {
      while (this.job && performance.now() - t0 < budget) {
        const r = this.job.next();
        if (r.done) { this.job = null; break; }
      }
      if (this.detailStats) { const ds = this.detailStats, dt = performance.now() - t0; ds.phases = ds.phases || {}; ds.phases[this.jobPhase] = Math.round((ds.phases[this.jobPhase] || 0) + dt); ds.cpu = Math.round((ds.cpu || 0) + dt); this.detailStats.maxStep = Math.max(this.detailStats.maxStep || 0, Math.round(performance.now() - t0)); }
    } catch (e) {
      this.job = null;
      if (!this._jobWarn) { this._jobWarn = true; console.warn("[airport] detail build failed", e); }
    }
  }

  // --------------------------------------------------------------- signs
  /** taxiway location/direction signs at junctions, mandatory signs at runway holds, distance-
   *  remaining signs along runways, painted stand numbers. One atlas + 2 primitives per airport. */
  buildSigns(layout, tw, holds, parent, onRunway) {
    const atlas = new SignAtlas();
    const signs = [], decals = [];
    const HGT = 1.5, Z0 = 0.6;
    let kind = "hold";
    const add = (x, y, f, front, back) => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !(Math.hypot(f[0], f[1]) > 0.5)) return;
      const uf = front && atlas.add(front), ub = back && atlas.add(back);
      if (!uf && !ub) return;
      const len = Math.max(uf ? uf.aspect : 0, ub ? ub.aspect : 0) * HGT;
      signs.push({ x, y, f, len, uf, ub, kind });
    };
    // runway holding position signs (left side of the taxiway, facing traffic approaching the runway)
    const rwName = (h) => {
      const rw = h.rw; if (!rw) return null;
      const px = -h.ay, py = h.ax;
      return px * rw.u[0] + py * rw.u[1] > 0 ? `${rw.he}-${rw.le}` : `${rw.le}-${rw.he}`;
    };
    for (const h of holds) {
      if (h.cat === "intermediate") continue;
      const name = rwName(h);
      if (!name) continue;
      const px = -h.ay, py = h.ax, off = h.hw + 9;
      const front = [{ text: h.cat === "ils" ? `${name} ILS` : name, style: "mand" }];
      if (h.ref) front.push({ text: h.ref, style: "loc" });
      add(h.x - h.ax * 2 + px * off, h.y - h.ay * 2 + py * off, [-h.ax, -h.ay], front, h.ref ? [{ text: h.ref, style: "loc" }] : null);
    }
    kind = "junction";
    // junctions between differently named taxiways -> location + direction sign arrays
    const named = tw.filter(t => !t.lane && t.ref && t.ref.length <= 4);
    const nodes = new Map();
    for (const t of named) t.pts.forEach((p, i) => {
      const k = `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
      if (!nodes.has(k)) nodes.set(k, []);
      nodes.get(k).push({ t, i });
    });
    const done = [];
    let junctions = 0;
    for (const [, list] of nodes) {
      const refs = new Set(list.map(e => e.t.ref));
      if (refs.size < 2 || junctions > 260) continue;
      const J = list[0].t.pts[list[0].i];
      if (onRunway(J[0], J[1], 60)) continue;
      // branches leaving the junction: {ref, dir}
      const br = [];
      for (const { t, i } of list) for (const j of [i - 1, i + 1]) {
        const q = walk(t.pts, i, j < i ? -1 : 1, 25);
        const ql = q && Math.hypot(q[0] - J[0], q[1] - J[1]);
        if (ql > 1) br.push({ ref: t.ref, dx: (q[0] - J[0]) / ql, dy: (q[1] - J[1]) / ql, t, i, step: j < i ? -1 : 1, w: t.w });
      }
      junctions++;
      for (const b of br) {
        // traffic arriving along branch b (travelling toward J): sign 35 m before J on its left
        const pos = walk(b.t.pts, b.i, b.step, 38);
        if (!pos) continue;
        const ax = -b.dx, ay = -b.dy; // direction of travel
        const lx = -ay, ly = ax, off = (b.w || 22) / 2 + 7;
        const sx = pos[0] + lx * off, sy = pos[1] + ly * off;
        if (done.some(d => Math.hypot(d[0] - sx, d[1] - sy) < 25) || onRunway(sx, sy, 40)) continue;
        const dirs = [];
        for (const o of br) {
          if (o === b || o.ref === b.ref) continue;
          const ang = arrowAngle(ax, ay, o.dx, o.dy);
          if (!dirs.some(d => d.ref === o.ref && d.arrow === ang)) dirs.push({ ref: o.ref, arrow: ang });
        }
        if (!dirs.length) continue;
        dirs.sort((p, q) => p.arrow - q.arrow);
        const left = dirs.filter(d => d.arrow < 0), right = dirs.filter(d => d.arrow >= 0);
        const panels = [...left.map(d => ({ text: d.ref, style: "dir", arrow: d.arrow })), { text: b.ref, style: "loc" }, ...right.map(d => ({ text: d.ref, style: "dir", arrow: d.arrow }))];
        done.push([sx, sy]);
        add(sx, sy, [-ax, -ay], panels.slice(0, 5), [{ text: b.ref, style: "loc" }]);
      }
    }
    kind = "distance";
    // distance remaining (thousands of feet) every 1000 ft along the left of the LE->HE direction
    for (const rw of this.ap.runways) {
      if (!rw.paved || rw.lenLocal < 1200 || !(this.ap.size >= 2 || rw.lighted)) continue;
      const FT1000 = 304.8;
      for (let k = 1; k * FT1000 < rw.lenLocal - 50; k++) {
        const X = k * FT1000, toHE = Math.floor((rw.lenLocal - X) / FT1000 + 0.05), toLE = k;
        const off = rw.widthM / 2 + 24;
        const x = rw.a[0] + rw.u[0] * X + rw.v[0] * off, y = rw.a[1] + rw.u[1] * X + rw.v[1] * off;
        add(x, y, [-rw.u[0], -rw.u[1]], toHE > 0 ? [{ text: String(toHE), style: "dist" }] : null, toLE > 0 ? [{ text: String(toLE), style: "dist" }] : null);
      }
    }
    // painted stand numbers at the start of each lead-in line
    for (const st of layout.stands) {
      if (!st.ref || st.hdg == null || String(st.ref).length > 5) continue;
      const uv = atlas.add([{ text: String(st.ref), style: "paint" }]);
      if (!uv) break;
      const f = [Math.sin(st.hdg * D2R), Math.cos(st.hdg * D2R)];
      if (!Number.isFinite(f[0]) || !Number.isFinite(st.x) || !Number.isFinite(st.y)) continue;
      decals.push({ x: st.x - f[0] * 30, y: st.y - f[1] * 30, f, uv });
    }
    if (!signs.length && !decals.length) return;
    const url = atlas.url();
    const ddc = new Cesium.DistanceDisplayConditionGeometryInstanceAttribute(0, 3200);
    const signInst = signs.flatMap(sg => {
      const pos = this.cart(sg.x, sg.y, 0);
      // panel + a dark frangible mount underneath it (so the sign stands on the grass, not floats)
      return [signGeometry(pos, sg.f, sg.len, HGT, Z0, sg.uf, sg.ub, atlas.body), signGeometry(pos, sg.f, sg.len * 0.8, Z0 + 0.05, -0.05, null, null, atlas.body, 0.12)];
    }).filter(Boolean)
      .map(g => new GeometryInstance({ geometry: g, attributes: { distanceDisplayCondition: ddc } }));
    const decalInst = decals.map(d => decalGeometry(this.cart(d.x, d.y, 0), d.f, 3.2 * d.uv.aspect, 3.2, d.uv, H.twyMark + 0.04)).filter(Boolean)
      .map(g => new GeometryInstance({ geometry: g, attributes: { distanceDisplayCondition: ddc } }));
    if (signInst.length) {
      const mat = signMaterial(url);
      this.materials.push(mat);
      parent.add(new Cesium.Primitive({
        geometryInstances: signInst,
        appearance: new Cesium.MaterialAppearance({ material: mat, translucent: false, closed: false, faceForward: true }),
        asynchronous: false, allowPicking: false, shadows: Cesium.ShadowMode.CAST_ONLY,
      }));
    }
    if (decalInst.length) {
      parent.add(new Cesium.Primitive({
        geometryInstances: decalInst,
        appearance: new Cesium.MaterialAppearance({ material: signMaterial(url, true), translucent: true, flat: true }),
        asynchronous: false, allowPicking: false,
      }));
    }
    this.signCount = signs.length;
    this.signList = signs.map(({ x, y, f, kind }) => ({ x, y, f, kind }));
    this.signStats = { decals: decals.length, faces: atlas.count, atlasFill: +(atlas.y / atlas.canvas.height).toFixed(2) };
    for (const sg of signs) this.signStats[sg.kind] = (this.signStats[sg.kind] || 0) + 1;
  }

  // --------------------------------------------------------------- animation
  update(now, camera, night) {
    if (this.job) this.stepJob();
    else this.checkWind(now);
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
    if (recolorAll) {
      // apron floodlights are switched on at dusk; airfield lighting stays faintly visible by day
      const visFlood = Math.round((0.05 + 0.95 * night) * 50) / 50;
      for (const l of this.lights) if (l.cA === undefined && !l.papi && !l.face) this.applyColor(l, l.color, l.flood ? visFlood : vis);
    }
    for (const l of this.faced) {
      const st = (cx - l.x) * l.face[0] + (cy - l.y) * l.face[1] > 0 ? 1 : 0;
      if (st !== l.state || recolorAll) { l.state = st; this.applyColor(l, st ? l.color : null, vis); }
    }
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
    // PAPI: white above each unit's setting angle, red below; the beam is ~±15° wide in azimuth
    for (const l of this.papis) {
      const p = l.papi;
      const dx = cx - p.tx, dy = cy - p.ty;
      const ahead = -(dx * p.hx + dy * p.hy); // distance out along the approach
      const side = Math.abs(dx * p.hy - dy * p.hx);
      const az = Math.atan2(side, Math.max(ahead, 1e-3)) / D2R;
      const beam = ahead > 20 ? clamp((16 - az) / 6, 0, 1) : 0;
      const ang = Math.atan2(camH - p.h, Math.max(1, Math.hypot(dx, dy))) / D2R;
      const k = clamp((ang - p.setting) / 0.1 + 0.5, 0, 1);
      tmp.red = 1; tmp.green = 0.12 + 0.86 * k; tmp.blue = 0.08 + 0.8 * k;
      tmp.alpha = beam * (0.45 + 0.55 * vis);
      l.bb.show = beam > 0;
      l.bb.color = tmp;
    }
    for (const l of this.wigwags) {
      const facing = (cx - l.x) * l.face[0] + (cy - l.y) * l.face[1] > 0;
      const on = !facing ? 0 : ((t + l.wig) % 1.0) < 0.5 ? 1 : 0.06;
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
      l.bb.scale = l.size * (0.45 + s * 0.9);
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
const MAST_GEOM = new Cesium.CylinderGeometry({ length: 25, topRadius: 0.22, bottomRadius: 0.4, slices: 6, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT });
const HEAD_GEOM = new Cesium.BoxGeometry({ minimum: new Cartesian3(-1.6, -0.5, -0.6), maximum: new Cartesian3(1.6, 0.5, 0.6), vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT });
const EYE = new Cartesian3(0, 0, -2.0); // pull sprites toward the camera so the ground/pavement never clips them into half-discs
const SBD_RWY = new NearFarScalar(250, 1.0, 9000, 0.32);
const SBD_TWY = new NearFarScalar(150, 1.0, 6000, 0.35);
const SBD_FLOOD = new NearFarScalar(300, 1.0, 20000, 0.3);
const SBD_BEACON = new NearFarScalar(300, 1.0, 40000, 0.5);
const TBD_TWY = new NearFarScalar(4000, 1.0, 16000, 0.0);
const SBD_TWYC = new NearFarScalar(150, 1.0, 8000, 0.5); // taxiway centreline: stays legible as green lines from a high oblique view
const TBD_TWYC = new NearFarScalar(7000, 1.0, 24000, 0.2);

/** polyline without NaNs, near-duplicate points (< minSeg m) or hairpin reversals; null if < 2 points */
function cleanLine(pts, minSeg = 0.5) {
  const p = [];
  for (const q of pts) {
    if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) continue;
    if (p.length && Math.hypot(p.at(-1)[0] - q[0], p.at(-1)[1] - q[1]) < minSeg) continue;
    if (p.length >= 2) {
      const [a, b] = [p.at(-2), p.at(-1)];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = q[0] - b[0], vy = q[1] - b[1];
      if ((ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy)) < -0.97) { p.pop(); if (p.length && Math.hypot(p.at(-1)[0] - q[0], p.at(-1)[1] - q[1]) < minSeg) continue; }
    }
    p.push(q);
  }
  return p.length >= 2 ? p : null;
}

/** polygon ring cleaned like cleanLine (closing duplicate removed), null if degenerate / ~zero area */
function cleanRing(pts) {
  const p = cleanLine(pts, 0.05);
  if (!p) return null;
  if (p.length > 3 && Math.hypot(p[0][0] - p.at(-1)[0], p[0][1] - p.at(-1)[1]) < 0.05) p.pop();
  if (p.length < 3) return null;
  let area = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) area += (p[j][0] + p[i][0]) * (p[j][1] - p[i][1]);
  return Math.abs(area) / 2 > 0.05 ? p : null;
}

/** point `dist` metres along polyline pts from vertex i, walking in direction step (+1/-1), or null */
function walk(pts, i, step, dist) {
  let j = i, left = dist;
  while (j + step >= 0 && j + step < pts.length) {
    const a = pts[j], b = pts[j + step], d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d >= left) return [a[0] + (b[0] - a[0]) * (left / d), a[1] + (b[1] - a[1]) * (left / d)];
    left -= d; j += step;
  }
  return null;
}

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
      if (d < bd) { bd = d; const l = Math.sqrt(L2); best = { dx: dx / l, dy: dy / l, w: t.w, ref: t.ref }; }
    }
  }
  return best;
}

/** fast "is this point on pavement" test (taxiway corridors + apron polygons) for edge-light culling */
function pavementIndex(tws, aprons) {
  const CELL = 80, grid = new Map();
  const key = (i, j) => i * 100003 + j;
  const put = (x0, y0, x1, y1, item) => {
    for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++) {
      const k = key(i, j);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(item);
    }
  };
  for (const t of tws) for (let i = 0; i < t.pts.length - 1; i++) {
    const [ax, ay] = t.pts[i], [bx, by] = t.pts[i + 1], r = t.w / 2;
    put(Math.min(ax, bx) - r, Math.min(ay, by) - r, Math.max(ax, bx) + r, Math.max(ay, by) + r, { seg: [ax, ay, bx, by], r });
  }
  for (const a of aprons) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of a) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    if ((x1 - x0) * (y1 - y0) < 4e7) put(x0, y0, x1, y1, { poly: a });
  }
  return (x, y, margin = 0.5, skipPoly = null) => {
    const cell = grid.get(key(Math.floor(x / CELL), Math.floor(y / CELL)));
    if (!cell) return false;
    for (const it of cell) {
      if (it.seg) {
        const [ax, ay, bx, by] = it.seg, dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const f = L2 > 1e-9 ? clamp(((x - ax) * dx + (y - ay) * dy) / L2, 0, 1) : 0;
        if (Math.hypot(ax + dx * f - x, ay + dy * f - y) < it.r - margin) return true;
      } else if (it.poly !== skipPoly && pointInPoly(x, y, it.poly)) {
        if (!skipPoly) return true;
        // apron-edge light: only cull when well inside the neighbouring apron
        const p = it.poly; let inner = true;
        for (const [ox, oy] of [[margin, 0], [-margin, 0], [0, margin], [0, -margin]]) if (!pointInPoly(x + ox, y + oy, p)) { inner = false; break; }
        if (inner) return true;
      }
    }
    return false;
  };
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
