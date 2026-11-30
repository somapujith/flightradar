// Builds one airport in 3D: runway pavement + painted markings (thresholds, designators,
// touchdown zone, aiming points, centreline), taxiways, aprons, terminals with lit
// windows, control tower, and the complete airfield lighting system with animation.
import * as Cesium from "cesium";
import { AIRPORT_PALETTE } from "./palette.js";
import { fromLocal, toLocal, clamp, D2R } from "../core/geo.js";
import { glowTexture, flareTexture, poolCanvas } from "../render/textures.js";
import { SignAtlas, signGeometry, decalGeometry, signMaterial, arrowAngle } from "./signs.js";
import { Mesh, detailAppearance, detailPrimitive, workerGeometry, GuardedPrimitive, CHUNK_VERTS, rng, hash2 } from "./mesh.js";
import { addBuilding, addTower, detailPalette, prepRing } from "./buildings.js";
import { CarParks, SpatialIndex, treesJob } from "./ground.js";
import { apronInstance, apronPrimitiveFrom, standMarkings } from "./apron.js";
import { ilsFurniture, approachPoles, windsock, windsockSpots } from "./furniture.js";
import { SurfaceFx, SURF, K as SK, detailUniforms } from "./surfaceFx.js";
import { dropStaleCommands } from "./staleCommands.js";
import { streamKeeper } from "./bbStream.js";

const { Cartesian3, Color, GeometryInstance, ColorGeometryInstanceAttribute, NearFarScalar } = Cesium;
const GRAN = 4e-5;
// Layer heights (m above the ellipsoid). Separations of >=0.15 m keep the log-depth buffer from
// z-fighting between stacked pavement layers out to ~20 km while staying invisible up close.
const H = { grass: 0.055, grassEdge: 0.07, lot: 0.085, apron: 0.1, twyShoulder: 0.25, twy: 0.4, rwyShoulder: 0.55, twyMark: 0.7, pool: 0.85, rwy: 1.0, rwyMark: 1.2, light: 1.45 };

const DEFAULT_PALETTE = Object.fromEntries(Object.entries(AIRPORT_PALETTE).map(([key, value]) => [key, Color.fromCssColorString(value)]));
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

// ------------------------------------------------------------------ shared frame budget
// Every scene's build work (runways, layout, signs, lights, building detail, lazy near-detail
// tiles) runs as generator jobs that share ONE main-thread budget per frame across all streamed-in
// scenes, plus a cap on how many new primitives may be created per frame. The frame is identified by
// the `now` timestamp AirportManager passes to every scene's update() in the same frame.
/** tunables: ms = main-thread ms per frame for all airport build jobs together; prims = new
 *  primitives per frame; nearKm / farKm = build / dispose radius of the near-detail tiles */
export const frameBudget = { ms: 6, maxMs: 14, prims: 1, nearKm: 5, farKm: 6.5 };
// owner: the nearest scene that still had build work last frame; it gets first call on the budget
// (other scenes only use what it leaves, so the airport in view never waits behind distant ones)
const FRAME = { t: NaN, deadline: 0, prims: 0, primCap: 1, owner: null, ownerRan: false, best: null, bestD: Infinity };
const WAIT = Symbol("wait"); // yielded by a job that cannot progress this frame (primitive cap)
function beginFrame(now) {
  if (now === FRAME.t) return;
  // slow frames (low fps) get proportionally more build time: ~20 % of the frame interval,
  // between frameBudget.ms and frameBudget.maxMs, so builds still finish in a few seconds
  const dt = Number.isFinite(FRAME.t) ? now - FRAME.t : 16;
  FRAME.t = now;
  const ms = Math.min(frameBudget.maxMs, Math.max(frameBudget.ms, 0.2 * dt));
  FRAME.deadline = performance.now() + ms;
  FRAME.prims = 0;
  FRAME.primCap = Math.max(frameBudget.prims, Math.min(3, Math.round(dt / 33)));
  FRAME.owner = FRAME.best && SCENES.has(FRAME.best) ? FRAME.best : null;
  FRAME.ownerRan = false;
  FRAME.best = null; FRAME.bestD = Infinity;
}
/** may scene sc spend build budget now? (priority to last frame's nearest scene with pending work) */
const mayWork = sc => !FRAME.owner || FRAME.owner === sc || FRAME.ownerRan;
const over = () => performance.now() > FRAME.deadline;
/** `airport:build` window event ({icao, phase: 'start' | 'done'}): 'done' fires once the sliced
 *  build (layout job + near-detail tiles within range) has actually completed */
function buildEvent(icao, phase) {
  try { globalThis.dispatchEvent?.(new CustomEvent("airport:build", { detail: { icao, phase } })); } catch { /* no DOM */ }
}

export class AirportScene {
  constructor(viewer, ap) {
    this.viewer = viewer;
    this.ap = ap;
    this.oldRoot = null;
    // weather on the surfaces (wet / snow pavement appearances, light reflections): kept across
    // palette rebuilds, driven by uniforms only
    this.fx = new SurfaceFx(this);
    this.init();
    SCENES.add(this);
  }

  init() {
    const viewer = this.viewer;
    this.root = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    // rebuild in progress (palette change): the new primitives stay hidden until the build is done
    this.hidden = this.oldRoot ? [] : null;
    this.swapPending = null;
    // NB: BlendOption.TRANSLUCENT draws in the *opaque* pass with alpha blending + depth writes, so a
    // glow drawn before the pavement punches see-through holes in it. The default two-pass mode is correct.
    this.lightsBB = this.track(this.root.add(new Cesium.BillboardCollection()));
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
    // light animation changes colour / scale every frame and show now and then: keep that set steady
    // so the collection does not re-create its vertex arrays on every show toggle (see bbStream.js)
    this.keepBB = streamKeeper(this.lightsBB, this.glow, this.cart(0, 0, H.light), ["show", "color", "scale"]);
    this.layout = null;
    this.job = null;
    this.fxJob = null;
    this.alsPts = []; // elevated approach lights [x, y, h] (stanchions are drawn under them)
    this.wsPrim = null;
    this.near = []; // near-detail chunks, built lazily per tile: {ch, x, y, prim}
    this.nearRoot = null;
    this.nearMesh = null;
    this.camLast = null;
    this.farState = false;
    this.rwAlong = new Float64Array(this.ap.runways.length);
    this.rwJob = this.buildRunways();
    this.job = this.rwJob;
  }

  destroy() {
    SCENES.delete(this);
    this.job = this.rwJob = this.fxJob = null;
    this.near = [];
    this.fx.destroy();
    const P = this.viewer.scene.primitives;
    if (this.oldRoot) { P.remove(this.oldRoot); this.oldRoot = null; }
    P.remove(this.root);
    // Cesium's per-pass command lists keep the last frames' DrawCommands (-> primitive -> appearance
    // uniforms -> SurfaceFx -> this scene) until they are overwritten, so a destroyed scene stays
    // reachable for a while: drop everything heavy it references (near-detail chunk data, layout,
    // light / billboard records) so that only this small shell lingers
    this.nearMesh = this.nearRoot = this.layoutRoot = this.root = this.lightsBB = this.keepBB = null;
    this.layout = this.detail = this.poolMat = this.wsPrim = this.hidden = null;
    this.lights = []; this.bidi = []; this.faced = []; this.flashers = []; this.papis = [];
    this.wigwags = []; this.beacons = []; this.obstruction = []; this.materials = [];
    this.alsPts = []; this.holds = null; this.wsSpots = null; this.signList = null;
    dropStaleCommands(this.viewer.scene);
  }

  /** rebuild all geometry + lights (e.g. after a palette change), keeping the current layout. The old
   *  primitives stay on screen until the (time-sliced) new build is complete, then swap (swapIn). */
  rebuild() {
    const layout = this.layout;
    if (this.oldRoot) this.viewer.scene.primitives.remove(this.root); // rebuild during a rebuild: drop the half-built one
    else this.oldRoot = this.root;
    this.init();
    if (layout) this.setLayout(layout);
  }

  /** hide p while a rebuild is in progress (it still loads: show only gates drawing) */
  track(p) {
    if (p && this.hidden) { p.show = false; this.hidden.push(p); }
    return p;
  }

  swapIn() {
    this.swapPending = null;
    if (!this.oldRoot) return;
    for (const p of this.hidden || []) if (!p.isDestroyed?.()) p.show = true;
    this.hidden = null;
    this.viewer.scene.primitives.remove(this.oldRoot);
    this.oldRoot = null;
    this.fx.releaseOld();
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
  /** per-instance-colour Primitive (async, worker-built) or null when there is nothing to draw */
  makePrim(instances, opts = {}) {
    instances = instances.filter(Boolean);
    if (!instances.length) return null;
    return new Cesium.Primitive({
      geometryInstances: instances,
      // surfaces with a kind get the weather-aware pavement appearance (wet / snow, see surfaceFx)
      appearance: opts.kind != null && this.fx.on ? this.fx.appearance(opts.kind) : new Cesium.PerInstanceColorAppearance({ flat: false, translucent: false, closed: !!opts.closed }),
      asynchronous: true, allowPicking: false, releaseGeometryInstances: true,
      shadows: opts.shadows ?? Cesium.ShadowMode.RECEIVE_ONLY,
    });
  }
  prim(instances, parent = this.root, opts = {}) {
    const p = this.makePrim(instances, opts);
    return p ? parent.add(this.track(p)) : null;
  }
  /** job step: add a primitive (or the result of a factory) to parent, honouring the per-frame cap */
  *addPrim(parent, make) {
    while (FRAME.prims >= FRAME.primCap) yield WAIT;
    const p = typeof make === "function" ? make() : make;
    if (!p) return null;
    FRAME.prims++;
    if (this.detailStats) this.detailStats.prims++;
    return parent.add(this.track(p));
  }
  /** light in airport-local coords. cA/cB: colour seen from LE / HE side of runway `rw` (bidirectional) */
  light(x, y, h, color, size, opts = {}) {
    // a NaN position would poison the billboard collection's bounding volume (NaN near/far planes ->
    // "Invalid array length" in Cesium's View): such a light gets a detached stand-in
    const pos = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(h) ? this.cart(x, y, h) : null;
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return { bb: {}, color, size, x: 0, y: 0, h: 0, face: opts.face, state: -1, alpha: 0, ri: -1 };
    const bb = this.lightsBB.add({
      position: pos, image: opts.flare ? this.flare : this.glow, scale: size,
      scaleByDistance: opts.sbd || SBD_RWY, translucencyByDistance: opts.tbd,
      disableDepthTestDistance: 0, eyeOffset: EYE, color: Color.TRANSPARENT,
    });
    const l = { bb, color, size, cA: opts.cA, cB: opts.cB, along: opts.along, rw: opts.rw, ri: opts.rw ? this.ap.runways.indexOf(opts.rw) : -1, state: -1, alpha: opts.alpha ?? 1, x, y, h, layout: !!opts.layout, face: opts.face };
    this.lights.push(l);
    if (opts.cA !== undefined) this.bidi.push(l);
    else if (opts.face && !opts.flare) this.faced.push(l);
    return l;
  }

  // --------------------------------------------------------------- runways
  /** job: runway pavement + markings + runway / approach lighting (one runway per slice) */
  *buildRunways() {
    const surf = [], shoulders = [], marks = [];
    const big = this.ap.size >= 2;
    const rws = this.ap.runways;
    for (let ri = 0; ri < rws.length; ri++) {
      if (over()) yield;
      const rw = rws[ri];
      const Lr = rw.lenLocal, w = rw.widthM;
      const R = (X, Y) => [rw.a[0] + rw.u[0] * X + rw.v[0] * Y, rw.a[1] + rw.u[1] * X + rw.v[1] * Y];
      const rect = (x0, x1, y0, y1) => [R(x0, y0), R(x1, y0), R(x1, y1), R(x0, y1)];
      surf.push(this.poly(rect(0, Lr, -w / 2, w / 2), H.rwy, rw.paved ? C.asphalt : C.unpaved));
      if (w >= 40 && rw.paved) shoulders.push(this.poly(rect(-60, Lr + 60, -w / 2 - 7.5, w / 2 + 7.5), H.rwyShoulder, C.shoulder));
      if (!rw.paved) continue;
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
      if (big || rw.lighted) { if (over()) yield; this.runwayLights(rw, ri, R); }
    }
    this.vis = -1; // colour the runway lights
    yield* this.addPrim(this.root, () => this.makePrim(shoulders, { kind: SK.rwyShoulder }));
    yield* this.addPrim(this.root, () => this.makePrim(surf, { kind: SK.rwy }));
    yield* this.addPrim(this.root, () => this.makePrim(marks, { kind: SK.rwyMark }));
    this.rwJob = null;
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
  /** install a layout: cheap synchronous teardown of the previous one, then the whole build runs as
   *  a time-sliced job (see layoutJob / stepJob) */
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
    this.wsPrim = null;
    this.near = []; this.nearRoot = null; this.nearMesh = null; this.nearDropped = null; this.farSince = 0;
    this.fxJob = null;
    this.layout = layout;
    this.vis = -1;
    this.camLast = null;
    const R = this.layoutRoot = this.root.add(new Cesium.PrimitiveCollection());
    this.job = this.layoutJob(layout, R);
    this.buildPhase = "start";
    buildEvent(this.ap.icao, "start");
  }

  /** job (runs after the build is done, never delays the airport:build 'done' event): the pavement
   *  mask (paved / runway / edge distance: puddles, snow rims, streak masking), then the mirrored
   *  light streaks on wet pavement (added last: they blend over everything opaque) */
  *fxBuild(layout, R) {
    const t0 = performance.now();
    try { yield* this.fx.maskJob(layout, over); } catch (e) { console.warn("[airport] pavement mask", e); }
    try { yield* this.fx.reflJob(this.lights, R, (p, make) => this.addPrim(p, make), over); } catch (e) { console.warn("[airport] reflections", e); }
    if (this.detailStats) this.detailStats.fxMs = Math.round(performance.now() - t0);
  }

  /** advance the weather-surface job within the shared frame budget */
  stepFx(now) {
    beginFrame(now);
    if (!this.fxJob || over()) return;
    const t0 = performance.now();
    try {
      while (this.fxJob && !over()) {
        const r = this.fxJob.next();
        if (r.done) { this.fxJob = null; this.vis = -1; break; }
        if (r.value === WAIT) break;
      }
    } catch (e) {
      this.fxJob = null;
      console.warn("[airport] surface fx build failed", e);
    }
    if (this.detailStats) this.detailStats.fxCpu = Math.round((this.detailStats.fxCpu || 0) + performance.now() - t0);
  }

  /** true until the layout build (job + near-detail tiles in range) has finished */
  get building() { return this.buildPhase === "start"; }

  /** job: pavement, markings, airfield lights, signs, floodlights, then building / ground detail */
  *layoutJob(layout, R) {
    if (this.rwJob) yield* this.rwJob;
    const t0 = performance.now();
    this.detailStats = { buildings: 0, lots: 0, cars: 0, trees: 0, stands: 0, verts: {}, prims: 0, ms: 0, phases: {}, cpu: 0, maxStep: 0 };
    this.jobPhase = "pavement";
    const ap = this.ap;
    const rws = ap.runways;
    const onRunway = (x, y, pad = 6) => rws.some(rw => {
      const dx = x - rw.a[0], dy = y - rw.a[1];
      const al = dx * rw.u[0] + dy * rw.u[1], lat = dx * rw.v[0] + dy * rw.v[1];
      return al > -60 && al < rw.lenLocal + 60 && Math.abs(lat) < rw.widthM / 2 + pad;
    });
    // pavement: aprons carry a slab-joint material (metre texture coordinates)
    const apInst = [];
    for (const a of layout.aprons) {
      const ring = cleanRing(a);
      if (ring) apInst.push(apronInstance(this, ring, H.apron, GRAN));
      if (over()) yield;
    }
    yield* this.addPrim(R, () => apronPrimitiveFrom(apInst, C.apron, this.fx.on ? this.fx.appearance(SK.apron, { apron: true, color: C.apron }) : null)?.primitive);
    const tw = layout.taxiways.filter(t => t.pts.length >= 2);
    let list = [];
    for (const t of tw) { if (!t.lane) list.push(this.corridor(t.pts, t.w + 7, H.twyShoulder, C.shoulder)); if (over()) yield; }
    yield* this.addPrim(R, () => this.makePrim(list, { kind: SK.twyShoulder }));
    list = [];
    for (const t of tw) { list.push(this.corridor(t.pts, t.w, t.lane ? H.twy - 0.08 : H.twy, t.lane ? C.asphaltLight : C.twy)); if (over()) yield; }
    yield* this.addPrim(R, () => this.makePrim(list, { kind: SK.twy }));
    list = null;
    // ---- painted markings
    this.jobPhase = "markings";
    const marks = [];
    for (const t of tw) { marks.push(this.corridor(t.pts, 0.45, H.twyMark, C.yellow)); if (over()) yield; }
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
      if (over()) yield;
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
      if (over()) yield;
    }
    // stand lead-in lines + stop bars where OSM has no painted line; apron edge lines
    for (const st of layout.stands) {
      if (st.line || st.hdg == null) continue;
      const f = [Math.sin(st.hdg * D2R), Math.cos(st.hdg * D2R)];
      const A = [st.x - f[0] * 12, st.y - f[1] * 12], B = [st.x + f[0] * 8, st.y + f[1] * 8];
      marks.push(this.corridor([A, B], 0.3, H.twyMark, C.yellow));
      marks.push(this.corridor([[B[0] - f[1] * 2.2, B[1] + f[0] * 2.2], [B[0] + f[1] * 2.2, B[1] - f[0] * 2.2]], 0.45, H.twyMark, C.yellow));
    }
    if (over()) yield;
    const pavedTw = pavementIndex(tw, []);
    for (const a of layout.aprons) {
      if (over()) yield;
      let run = [];
      const flush = () => { if (run.length >= 2) marks.push(this.corridor(run, 0.25, H.twyMark, C.yellow)); run = []; };
      samplePolyline([...a, a[0]], 8, (x, y) => { if (pavedTw(x, y, 1) || onRunway(x, y, 30)) flush(); else run.push([x, y]); });
      flush();
    }
    yield* this.addPrim(R, () => this.makePrim(marks, { kind: SK.twyMark }));
    // ---- lights
    this.jobPhase = "lights";
    if (over()) yield;
    const paved = pavementIndex(tw, layout.aprons);
    for (const t of tw) {
      if (over()) yield;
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
      if (over()) yield;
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
    this.vis = -1; // colour what exists so far
    // ---- signs
    yield* this.signsJob(layout, tw, holds, R, onRunway);
    // ---- apron floodlights + light pools
    this.jobPhase = "flood";
    const pools = [];
    const led = ap.size === 3;
    const masts = [];
    const mastCol = ColorGeometryInstanceAttribute.fromColor(C.mast);
    for (const a of layout.aprons) {
      if (over()) yield;
      for (const [x, y] of gridInPolygon(a, 125)) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || onRunway(x, y, 40)) continue;
        const fl = this.light(x, y, 25.6, led ? L.floodLed : L.flood, 0.22, { layout: true, sbd: SBD_FLOOD });
        fl.flood = true;
        if (masts.length < 1200) {
          const enu = Cesium.Transforms.eastNorthUpToFixedFrame(this.cart(x, y, 0));
          masts.push(new GeometryInstance({ geometry: MAST_GEOM, modelMatrix: Cesium.Matrix4.multiplyByTranslation(enu, new Cartesian3(0, 0, 12.5), new Cesium.Matrix4()), attributes: { color: mastCol } }));
          masts.push(new GeometryInstance({ geometry: HEAD_GEOM, modelMatrix: Cesium.Matrix4.multiplyByTranslation(enu, new Cartesian3(0, 0, 25.5), new Cesium.Matrix4()), attributes: { color: mastCol } }));
        }
        if (pools.length < 900) pools.push(new GeometryInstance({ geometry: new Cesium.EllipseGeometry({ center: this.cart(x, y, 0), semiMajorAxis: 70, semiMinorAxis: 70, height: H.pool, granularity: 0.02, vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }) }));
      }
    }
    this.vis = -1;
    yield* this.addPrim(R, () => this.makePrim(masts, { closed: true, shadows: Cesium.ShadowMode.ENABLED }));
    if (pools.length) {
      // the pool sprite goes in as its canvas: a URL string uniform is re-parsed every frame by Cesium
      this.poolMat = Cesium.Material.fromType("Image", { image: poolCanvas(), color: new Color(...(led ? L.floodLed : L.flood), 0) });
      yield* this.addPrim(R, () => new Cesium.Primitive({ geometryInstances: pools, appearance: new Cesium.MaterialAppearance({ material: this.poolMat, translucent: true, flat: true }), asynchronous: true, allowPicking: false }));
    }
    // ---- buildings, towers, roof clutter, stand markings, car parks, trees, grass
    yield* this.detailJob(layout, R, tw, onRunway);
    this.detailStats.ms = Math.round(performance.now() - t0);
    // weather surfaces (pavement mask, light streaks): built after the airport is done (stepFx)
    this.fxJob = this.fx.on ? this.fxBuild(layout, R) : null;
  }

  // --------------------------------------------------------------- building / ground detail
  /** job: builds all static detail into merged meshes. Layers: body (buildings + tower, always
   *  drawn), near (roof clutter, doors, lamps, cars, trees; < 3.5 km; primitives built lazily per
   *  tile when the camera comes within frameBudget.nearKm, see updateNear), marks (stand
   *  markings; < 7 km), grass + lot surfaces. */
  *detailJob(layout, R, tw, onRunway) {
    const stats = this.detailStats;
    const P = detailPalette(C);
    // the near mesh outlives this job (lazy per-tile primitives): its cart() must not be a closure
    // of this generator, or it keeps the job's whole scope (spatial indexes, ground instances, the
    // layout job's marks...) alive as long as the scene
    const cart = this.cartFn ||= sceneCart(this);
    const M = new Mesh(cart), N = new Mesh(cart), K = new Mesh(cart);
    this.jobPhase = "index";
    // spatial indexes
    const aIdx = new SpatialIndex(150), bIdx = new SpatialIndex(100), blk = new SpatialIndex(100);
    for (const a of layout.aprons) aIdx.addPoly(a);
    const rings = [];
    for (const b of layout.buildings) {
      if (b.outline || b.kind === "tower" && b.part) continue;
      const r = prepRing(b.pts);
      if (r && !(b.minH > 2)) { bIdx.addPoly(r, b); rings.push(r); }
      if (over()) yield;
    }
    for (const t of tw) if (!t.lane) for (let i = 0; i < t.pts.length - 1; i++) blk.addSeg(t.pts[i][0], t.pts[i][1], t.pts[i + 1][0], t.pts[i + 1][1], t.w / 2 + 1.5);
    const apronCentroids = layout.aprons.map(a => centroid(a));
    const apronDir = (x, y) => {
      let best = null, bd = 700;
      for (const [ax, ay] of apronCentroids) { const d = Math.hypot(ax - x, ay - y); if (d < bd) { bd = d; best = [ax - x, ay - y]; } }
      return best;
    };
    const parks = new CarParks(N, P, bIdx, stats, this.ap.size === 3 ? 3200 : 1800);
    const floods = [];
    const ctx = { P, stats, apronDir, floods: this.fx.on ? floods : null, onApron: this.fx.on ? (x, y) => !!aIdx.hit(x, y) : null, lot: (ring, z, seed, deck, under) => parks.lot(ring, z, seed, deck, under) };
    if (over()) yield;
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
    if (over()) yield;
    // buildings
    this.jobPhase = "buildings";
    for (const b of layout.buildings) {
      const tb = performance.now();
      try { addBuilding(M, N, b, ctx); } catch (e) { if (!this._bWarn) { this._bWarn = true; console.warn("[airport] building", e); } }
      const db = performance.now() - tb;
      if (db > (stats.slowB?.ms || 0)) stats.slowB = { ms: Math.round(db), id: b.id, n: b.pts?.length, b: b.b, kind: b.kind };
      if (!b.outline && b.h > 28 && b.kind !== "tower") { const [bx, by] = centroid(b.pts || []); this.obstruction.push(this.light(bx, by, b.h + 1, L.red, 0.45, { layout: true })); }
      if (over()) yield;
    }
    // hangar apron floodlights (lamps above the doors): glow + a light pool in front of the door
    const hpools = [];
    for (const f of floods.slice(0, 400)) {
      if (!Number.isFinite(f.x + f.y + f.z + f.px + f.py)) continue;
      const fl = this.light(f.x, f.y, f.z, L.flood, 0.17, { layout: true, sbd: SBD_FLOOD });
      fl.flood = true;
      hpools.push(new GeometryInstance({ geometry: new Cesium.EllipseGeometry({ center: this.cart(f.px, f.py, 0), semiMajorAxis: 24, semiMinorAxis: 24, height: H.pool, granularity: 0.03, vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }) }));
    }
    stats.hangarFloods = hpools.length;
    if (hpools.length) {
      if (!this.poolMat) this.poolMat = Cesium.Material.fromType("Image", { image: poolCanvas(), color: new Color(...L.flood, 0) });
      yield* this.addPrim(R, () => new Cesium.Primitive({ geometryInstances: hpools, appearance: new Cesium.MaterialAppearance({ material: this.poolMat, translucent: true, flat: true }), asynchronous: true, allowPicking: false }));
    }
    this.vis = -1;
    // stand markings
    this.jobPhase = "marks";
    const mq = {
      P, onApron: (x, y) => !!aIdx.hit(x, y),
      blocked: (x, y) => !!bIdx.hit(x, y) || !!blk.hit(x, y) || onRunway(x, y, 20),
    };
    for (let i0 = 0; i0 < layout.stands.length; i0 += 6) {
      try { standMarkings(K, layout.stands, mq, stats, i0, i0 + 6); } catch (e) { console.warn("[airport] stand markings", e); break; }
      if (over()) yield;
    }
    this.jobPhase = "lots";
    // car parks (surface lots; multi-storey decks come from their buildings)
    let k = 0;
    const lots = (layout.parking || []).map(p => ({ p, d: Math.hypot(...centroid(p.pts)) })).sort((a, b) => a.d - b.d).map(e => e.p);
    for (const p of lots) {
      if (p.t === "multi-storey" || p.t === "rooftop") continue;
      try { yield* parks.lotJob(p.pts, 0, hash2(p.id || 0, k), false, false, over); } catch (e) { if (!this._pWarn) { this._pWarn = true; console.warn("[airport] car park", e); } }
      k++;
      if (over()) yield;
    }
    // trees
    this.jobPhase = "trees";
    try { yield* treesJob(N, layout, P, stats, bIdx, 4000, over); } catch (e) { console.warn("[airport] trees", e); }
    this.jobPhase = "ground";
    // flat ground polygons: grass islands (+ light edge) and car-park asphalt
    const ground = [], edges = [], lotPolys = [];
    for (const g of layout.grass || []) {
      const ring = cleanRing(g);
      if (!ring) continue;
      ground.push(this.poly(ring, H.grass, C.grass));
      edges.push(this.corridor([...ring, ring[0]], 2.4, H.grassEdge, C.grassEdge));
      if (over()) yield;
    }
    for (const ring of parks.surfaces) { lotPolys.push(this.poly(ring, H.lot, C.carPark)); if (over()) yield; }
    yield* this.addPrim(R, () => this.makePrim(ground, { kind: SK.grass }));
    yield* this.addPrim(R, () => this.makePrim(edges, { kind: SK.grassEdge }));
    yield* this.addPrim(R, () => this.makePrim(lotPolys, { kind: SK.lot }));
    // detail primitives
    this.jobPhase = "meshes";
    stats.verts = { body: M.verts, near: N.verts, marks: K.verts };
    if (!this.detail) this.detail = detailAppearance(C.glass, detailUniforms(this.fx));
    else this.detail.material.uniforms.glass = C.glass.clone(); // palette change
    this.materials.push(this.detail.material);
    const SH = Cesium.ShadowMode;
    if (!M.empty) yield* this.meshPrims(M, null, SH.CAST_ONLY, R);
    if (!K.empty) yield* this.meshPrims(K, [0, 7000], SH.RECEIVE_ONLY, R);
    // near layer: keep the compact chunk data, build primitives per tile on demand (updateNear)
    this.nearRoot = R.add(new Cesium.PrimitiveCollection());
    this.nearMesh = N;
    for (const ch of N.chunks()) {
      ch.compact();
      this.near.push({ ch, x: ch.tile.ox, y: ch.tile.oy, prim: null });
      if (over()) yield;
    }
    stats.nearChunks = this.near.length;
    stats.nearKB = Math.round(this.near.reduce((s, e) => s + e.ch.bytes, 0) / 1024);
    this.vis = -1; // colour the lights created above
  }

  /** job step: mesh -> primitives of <= CHUNK_VERTS vertices, one new primitive per frame at most */
  *meshPrims(mesh, ddc, shadows, R) {
    const groups = [];
    const flush = function* (self) {
      while (groups.length) { const g = groups.shift(); yield* self.addPrim(R, () => detailPrimitive(g, self.detail.appearance, shadows)); }
    };
    for (const _ of mesh.build(ddc, g => groups.push(g), CHUNK_VERTS)) {
      yield* flush(this);
      if (over()) yield;
    }
    yield* flush(this);
  }

  /** near-detail tiles: build when the camera is within nearKm of the tile centre, dispose beyond farKm */
  updateNear(cx, cy, camH, work = true) {
    if (!this.near.length || !this.nearRoot || !this.detail) return false;
    const inR = frameBudget.nearKm * 1000, outR = frameBudget.farKm * 1000;
    let wanted = false;
    for (const e of this.near) {
      const d = Math.hypot(e.x - cx, e.y - cy, camH);
      if (!e.prim) {
        if (d > inR || e.dead) continue;
        wanted = true;
        if (!work || FRAME.prims >= FRAME.primCap || over()) continue;
        const inst = this.nearMesh.instance(e.ch, [0, 3500]);
        if (!inst) { e.dead = true; continue; }
        e.prim = this.nearRoot.add(this.track(detailPrimitive([inst], this.detail.appearance, Cesium.ShadowMode.ENABLED)));
        FRAME.prims++;
        if (this.detailStats) this.detailStats.nearBuilt = (this.detailStats.nearBuilt || 0) + 1;
      } else if (d > outR) {
        this.nearRoot.remove(e.prim);
        e.prim = null;
      }
    }
    return wanted;
  }

  /** Near-detail chunk data is the scene's biggest CPU-side allocation (~1.3 MB per tile, tens of MB
   *  at a hub). A scene that is not the focused airport and whose near tiles are all disposed (camera
   *  far away) drops it; coming back within reach rebuilds the scene (old geometry stays on screen
   *  until the rebuild swaps in, see rebuild), so the detail returns exactly as before. */
  dropNear(now, cx, cy, camH) {
    if (this.keepNear || !this.near.length || this.oldRoot || this.hidden) { this.farSince = 0; return; }
    if (now - (this.nearCheck || 0) < 1000) return;
    this.nearCheck = now;
    const far = frameBudget.farKm * 1000 * 1.5;
    for (const e of this.near) if (e.prim || Math.hypot(e.x - cx, e.y - cy, camH) < far) { this.farSince = 0; return; }
    if (!this.farSince) { this.farSince = now; return; }
    if (now - this.farSince < 8000) return;
    const pts = new Float64Array(this.near.length * 2);
    this.near.forEach((e, i) => { pts[i * 2] = e.x; pts[i * 2 + 1] = e.y; });
    this.nearDropped = pts;
    this.near = [];
    this.nearMesh = null;
    this.farSince = 0;
    if (this.detailStats) this.detailStats.nearDropped = (this.detailStats.nearDropped || 0) + 1;
  }

  restoreNear(cx, cy, camH) {
    const pts = this.nearDropped, R = frameBudget.nearKm * 1000 * 1.3;
    let d = Infinity;
    for (let i = 0; i < pts.length; i += 2) d = Math.min(d, Math.hypot(pts[i] - cx, pts[i + 1] - cy, camH));
    if (d > R && !(this.keepNear && d < R * 3)) return;
    this.nearDropped = null;
    if (this.layout) this.rebuild();
  }

  /** windsocks (own small primitive: rebuilt when the reported wind changes) */
  buildWindsocks(parent = this.layoutRoot) {
    if (!parent || !this.wsSpots?.length) return;
    const wind = globalThis.__radar?.ctx?.sim?.ops?.peek?.(this.ap.icao)?.wind;
    this.wsWind = { dir: Number.isFinite(wind?.dir) ? wind.dir : 240, spd: Number.isFinite(wind?.spd) ? wind.spd : 8 };
    const W = new Mesh(this.cartFn ||= sceneCart(this));
    for (const [x, y] of this.wsSpots.slice(0, 24)) windsock(W, x, y, this.wsWind.dir, this.wsWind.spd);
    if (!this.detail) this.detail = detailAppearance(C.glass, detailUniforms(this.fx));
    const groups = W.instances([0, 6000]);
    if (this.wsPrim && !this.wsPrim.isDestroyed()) parent.remove(this.wsPrim);
    this.wsPrim = groups.length ? parent.add(this.track(detailPrimitive(groups.flat(), this.detail.appearance, Cesium.ShadowMode.ENABLED))) : null;
  }

  checkWind(now) {
    if (!this.wsPrim || now - (this.wsCheck || 0) < 10000) return;
    this.wsCheck = now;
    const w = globalThis.__radar?.ctx?.sim?.ops?.peek?.(this.ap.icao)?.wind;
    if (!w || !Number.isFinite(w.dir)) return;
    const dd = Math.abs(((w.dir - this.wsWind.dir) % 360 + 540) % 360 - 180);
    if (dd > 15 || Math.abs((w.spd || 0) - this.wsWind.spd) > 5) this.buildWindsocks();
  }

  /** advance the build job within the shared per-frame budget (called every frame) */
  stepJob(now = performance.now()) {
    beginFrame(now);
    if (!this.job || over()) return;
    const t0 = performance.now();
    try {
      while (this.job && !over()) {
        const r = this.job.next();
        if (r.done) { this.job = null; this.jobDone(); break; }
        if (r.value === WAIT) break;
      }
    } catch (e) {
      this.job = null;
      if (!this._jobWarn) { this._jobWarn = true; console.warn("[airport] detail build failed", e); }
      this.jobDone();
    }
    const ds = this.detailStats;
    if (ds) {
      const dt = performance.now() - t0;
      ds.phases[this.jobPhase] = Math.round((ds.phases[this.jobPhase] || 0) + dt);
      ds.cpu = Math.round(ds.cpu + dt);
      if (dt > ds.maxStep) { ds.maxStep = Math.round(dt); ds.maxStepPhase = this.jobPhase; }
    }
  }

  jobDone() {
    this.vis = -1;
    if (this.oldRoot) this.swapPending = performance.now();
  }

  // --------------------------------------------------------------- signs
  /** job: taxiway location/direction signs at junctions, mandatory signs at runway holds, distance-
   *  remaining signs along runways, painted stand numbers. One atlas + 2 primitives per airport. */
  *signsJob(layout, tw, holds, parent, onRunway) {
    this.jobPhase = "signs";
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
      if (over()) yield;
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
    if (over()) yield;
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
      if (over()) yield;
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
      if (over()) yield;
    }
    // painted stand numbers at the start of each lead-in line
    for (const st of layout.stands) {
      if (!st.ref || st.hdg == null || String(st.ref).length > 5) continue;
      const uv = atlas.add([{ text: String(st.ref), style: "paint" }]);
      if (!uv) break;
      const f = [Math.sin(st.hdg * D2R), Math.cos(st.hdg * D2R)];
      if (!Number.isFinite(f[0]) || !Number.isFinite(st.x) || !Number.isFinite(st.y)) continue;
      decals.push({ x: st.x - f[0] * 30, y: st.y - f[1] * 30, f, uv });
      if (over()) yield;
    }
    this.signCount = signs.length;
    this.signList = signs.map(({ x, y, f, kind }) => ({ x, y, f, kind }));
    this.signStats = { decals: decals.length, faces: atlas.count, atlasFill: +(atlas.y / atlas.h0).toFixed(2) };
    for (const sg of signs) this.signStats[sg.kind] = (this.signStats[sg.kind] || 0) + 1;
    if (!signs.length && !decals.length) return;
    // the atlas goes to the material as a canvas: no PNG encode, and no per-frame URL re-parse
    const image = atlas.image();
    if (over()) yield;
    const ddc = new Cesium.DistanceDisplayConditionGeometryInstanceAttribute(0, 3200);
    const inst = g => (g ? new GeometryInstance({ geometry: workerGeometry(g), attributes: { distanceDisplayCondition: ddc } }) : null);
    const signInst = [];
    for (const sg of signs) {
      const pos = this.cart(sg.x, sg.y, 0);
      // panel + a dark frangible mount underneath it (so the sign stands on the grass, not floats)
      signInst.push(inst(signGeometry(pos, sg.f, sg.len, HGT, Z0, sg.uf, sg.ub, atlas.body)), inst(signGeometry(pos, sg.f, sg.len * 0.8, Z0 + 0.05, -0.05, null, null, atlas.body, 0.12)));
      if (over()) yield;
    }
    const decalInst = [];
    for (const d of decals) { decalInst.push(inst(decalGeometry(this.cart(d.x, d.y, 0), d.f, 3.2 * d.uv.aspect, 3.2, d.uv, H.twyMark + 0.04))); if (over()) yield; }
    const si = signInst.filter(Boolean), di = decalInst.filter(Boolean);
    if (si.length) {
      const mat = signMaterial(image);
      this.materials.push(mat);
      yield* this.addPrim(parent, () => new GuardedPrimitive({
        geometryInstances: si,
        appearance: new Cesium.MaterialAppearance({ material: mat, translucent: false, closed: false, faceForward: true }),
        allowPicking: false, shadows: Cesium.ShadowMode.CAST_ONLY,
      }));
    }
    if (di.length) {
      yield* this.addPrim(parent, () => new GuardedPrimitive({
        geometryInstances: di,
        appearance: new Cesium.MaterialAppearance({ material: signMaterial(image, true), translucent: true, flat: true }),
        allowPicking: false,
      }));
    }
  }

  // --------------------------------------------------------------- animation
  update(now, camera, night) {
    beginFrame(now);
    this.keepBB?.();
    const camCarto = camera.positionCartographic;
    const [cx, cy] = toLocal(this.ap.lat, this.ap.lon, camCarto.latitude / D2R, camCarto.longitude / D2R);
    const camH = camCarto.height;
    // build work (layout job, then lazy near-detail tiles) within the shared frame budget
    const work = mayWork(this);
    let pending = !!this.job;
    if (this.job) { if (work) this.stepJob(now); }
    else {
      this.checkWind(now);
      if (this.nearDropped) this.restoreNear(cx, cy, camH);
      pending = this.updateNear(cx, cy, camH, work);
      if (!pending && !this.nearDropped) this.dropNear(now, cx, cy, camH);
      if (!pending && this.fxJob && work) this.stepFx(now);
    }
    if (FRAME.owner === this) FRAME.ownerRan = true;
    if (this.buildPhase === "start" && !this.job && !pending) { this.buildPhase = "done"; buildEvent(this.ap.icao, "done"); }
    if (pending || this.job) {
      const d = Math.hypot(cx, cy, camH);
      if (d < FRAME.bestD) { FRAME.bestD = d; FRAME.best = this; }
    }
    const t = now / 1000;
    const vis = Math.round((0.22 + 0.78 * night) * 50) / 50;
    if (this.swapPending != null && (allReady(this.root) || performance.now() - this.swapPending > 5000)) this.swapIn();
    const recolorAll = vis !== this.vis;
    this.vis = vis;
    for (const m of this.materials) m.uniforms.night = night;
    // floodlight pools: a wet surface reflects specularly (the streaks), its diffuse pool dims
    if (this.poolMat) this.poolMat.uniforms.color.alpha = clamp(night * 0.16, 0, 0.16) * (1 - 0.35 * SURF.wet);
    const fx = this.fx, rf = fx.lightData ? fx : null;
    fx.update(Math.hypot(cx, cy, camH));
    // camera-side dependent lights (bidirectional runway lights, unidirectional stop bars) only
    // change state when the camera moves: re-evaluate after > 5 m of travel or a recolour
    const cl = this.camLast;
    const moved = !cl || Math.abs(cx - cl[0]) > 5 || Math.abs(cy - cl[1]) > 5;
    if (moved) { if (cl) { cl[0] = cx; cl[1] = cy; } else this.camLast = [cx, cy]; }
    if (moved || recolorAll) {
      // which side of each runway end is the camera on?
      const rws = this.ap.runways, ra = this.rwAlong;
      for (let i = 0; i < rws.length; i++) { const rw = rws[i]; ra[i] = (cx - rw.a[0]) * rw.u[0] + (cy - rw.a[1]) * rw.u[1]; }
      for (const l of this.bidi) {
        const a = l.ri >= 0 ? ra[l.ri] : (cx - l.rw.a[0]) * l.rw.u[0] + (cy - l.rw.a[1]) * l.rw.u[1];
        const st = a < l.along ? 0 : 1;
        if (st !== l.state || recolorAll) { l.state = st; this.applyColor(l, st ? l.cB : l.cA, vis); }
      }
      for (const l of this.faced) {
        const st = (cx - l.x) * l.face[0] + (cy - l.y) * l.face[1] > 0 ? 1 : 0;
        if (st !== l.state || recolorAll) { l.state = st; this.applyColor(l, st ? l.color : null, vis); }
      }
    }
    if (recolorAll) {
      // apron floodlights are switched on at dusk; airfield lighting stays faintly visible by day
      const visFlood = Math.round((0.05 + 0.95 * night) * 50) / 50;
      for (const l of this.lights) if (l.cA === undefined && !l.papi && !l.face) this.applyColor(l, l.color, l.flood ? visFlood : vis);
    }
    // time-animated lights: not worth animating from beyond ~45 km (sub-pixel); flashers go dark
    if (Math.hypot(cx, cy, camH) > 45000) {
      if (!this.farState) {
        this.farState = true;
        for (const l of this.flashers) { tmp.red = tmp.green = tmp.blue = 1; tmp.alpha = 0; l.bb.color = tmp; rf?.setLight(l, 1, 1, 1, 0); }
        for (const l of this.papis) { l.bb.show = false; rf?.setLight(l, 0, 0, 0, 0); }
      }
      return;
    }
    this.farState = false;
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
      rf?.setLight(l, 1, 1, 1, tmp.alpha);
    }
    // PAPI: white above each unit's setting angle, red below; the beam is ~±15° wide in azimuth
    for (const l of this.papis) {
      const p = l.papi;
      if (!p) continue;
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
      rf?.setLight(l, tmp.red, tmp.green, tmp.blue, beam > 0 ? tmp.alpha : 0);
    }
    for (const l of this.wigwags) {
      const facing = (cx - l.x) * l.face[0] + (cy - l.y) * l.face[1] > 0;
      const on = !facing ? 0 : ((t + l.wig) % 1.0) < 0.5 ? 1 : 0.06;
      tmp.red = 1; tmp.green = 0.78; tmp.blue = 0.18; tmp.alpha = on * vis;
      l.bb.color = tmp;
      rf?.setLight(l, 1, 0.78, 0.18, tmp.alpha);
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
    if (!c) { l.bb.show = false; this.fx.setLight(l, 0, 0, 0, 0); return; }
    l.bb.show = true;
    tmp.red = c[0]; tmp.green = c[1]; tmp.blue = c[2]; tmp.alpha = clamp(vis * l.alpha, 0, 1);
    l.bb.color = tmp;
    this.fx.setLight(l, c[0], c[1], c[2], tmp.alpha);
  }
}

AirportScene.frameBudget = frameBudget;

const tmp = new Color();
/** sc.cart as a closure over nothing but the scene (see detailJob) */
function sceneCart(sc) { return (x, y, h) => sc.cart(x, y, h); }

/** every (guarded) primitive below col has finished loading */
function allReady(col) {
  for (let i = 0; i < col.length; i++) {
    const p = col.get(i);
    if (!p) continue;
    if (p instanceof Cesium.PrimitiveCollection) { if (!allReady(p)) return false; }
    else if ((p instanceof Cesium.Primitive || p instanceof GuardedPrimitive) && !p.ready) return false;
  }
  return true;
}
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
