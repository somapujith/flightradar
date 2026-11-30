// GroundFX: a living apron around the REAL (live) traffic at the airports near the camera.
// Every live aircraft resting on a stand gets a turnaround (chocks, cones, GPU, belt loaders,
// baggage train, catering high-loader, fuel truck, lavatory truck, crew), the stand's jet bridge
// swings out and docks at its forward-left door, and when the live track starts moving backwards
// a pushback tug pushes it with wing walkers alongside. Night adds rotating amber beacons,
// head/tail lights and lit marshalling wands.
// Rendering: pooled Primitives whose modelMatrix is updated per frame (allocation-free in the hot
// loop) for anything that moves; one instanced batch Primitive per turnaround for the static
// props + crew (per-instance show flags) and per area for the bridge rotundas. Everything is
// LOD'd by camera distance and scaled with the shared quality tier (src/core/quality.js).
import * as Cesium from "cesium";
import { kindDef, bridgeStatic, vehicleDef } from "./vehicles.js";
import { Frame } from "./paths.js";
import { geomOf, roadOf, ServiceVisit } from "./routes.js";
import { LiveAc, REST_GS, holdHeading, matchStand, standAhead } from "./live.js";
import { Turn, Marshaller, FollowMe } from "./turn.js";
import { glowTexture } from "../render/textures.js";
import { PropLibrary } from "./props.js";
import { LightPools } from "./lightpool.js";
import { quality } from "../core/quality.js";

const {
  Cartesian3, Matrix3, Matrix4, HeadingPitchRoll, Transforms, Ellipsoid, Color, Primitive, GeometryInstance,
  BoxGeometry, CylinderGeometry, PerInstanceColorAppearance, ColorGeometryInstanceAttribute, ShowGeometryInstanceAttribute, ShadowMode,
} = Cesium;

const D2R = Math.PI / 180, R2D = 180 / Math.PI, R_EARTH = 6371008.8;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const norm360 = a => ((a % 360) + 360) % 360;
const angDiff = (a, b) => ((b - a) % 360 + 540) % 360 - 180;
const ease = x => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/** per quality tier (0 low .. 3 ultra) */
const TIERS = [
  { maxVehicles: 16, maxSmall: 4, maxBridges: 14, bodyRange: 900, personRange: 250, bridgeRange: 1100, batchRange: 0, maxBatches: 0, shadowRange: 0, plan: 0, pools: 0, maxLights: 40, lightRange: 1500 },
  { maxVehicles: 36, maxSmall: 12, maxBridges: 22, bodyRange: 1400, personRange: 450, bridgeRange: 1500, batchRange: 600, maxBatches: 10, shadowRange: 180, plan: 1, pools: 6, maxLights: 90, lightRange: 2200 },
  { maxVehicles: 64, maxSmall: 24, maxBridges: 32, bodyRange: 1900, personRange: 750, bridgeRange: 2000, batchRange: 900, maxBatches: 18, shadowRange: 350, plan: 2, pools: 16, maxLights: 170, lightRange: 2800 },
  { maxVehicles: 110, maxSmall: 40, maxBridges: 44, bodyRange: 2400, personRange: 1000, bridgeRange: 2500, batchRange: 1200, maxBatches: 32, shadowRange: 700, plan: 3, pools: 28, maxLights: 280, lightRange: 3600 },
];

export const CFG = {
  maxVehicles: 64, maxSmall: 24, maxBridges: 32,
  bodyRange: 1900, personRange: 750, lightRange: 2800, maxLights: 170, bridgeRange: 2000, batchRange: 900, maxBatches: 18, shadowRange: 350, plan: 2,
  activeCamH: 7000, activeDist: 9500,
  createPerFrame: 4, batchPerFrame: 1, z: 0.16, props: true, zr: 4.4, followMe: 14, // % of taxiing arrivals led by a follow-me car
};
const SMALL = new Set(["person", "headset", "marshaller", "cone"]);

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const standKey = s => `${Math.round(s.x)}_${Math.round(s.y)}`;

// ------------------------------------------------------------------ geometry -> Primitive
// Part transforms (and an optional placement `pre`) are baked into the vertices here (normals
// re-normalised and validated); every instance keeps an identity modelMatrix, so Cesium keeps the
// geometry in local space and never has to re-derive normals; vertex compression (oct-encoding,
// which throws on bad normals and stops the whole render loop) is disabled. Degenerate parts are
// dropped instead of reaching the renderer.
const m3 = new Matrix3(), m3b = new Matrix3(), m4 = new Matrix4(), v3 = new Cartesian3(), n3 = new Cartesian3(), nm3 = new Matrix3();
function bakedGeometry(p, pre) {
  const vf = PerInstanceColorAppearance.VERTEX_FORMAT;
  let geom;
  if (p[0] === "b") {
    const [, cx, cy, cz, lx, ly, lz, , pitch = 0, yaw = 0] = p;
    if (![cx, cy, cz, lx, ly, lz, pitch, yaw].every(Number.isFinite) || lx <= 0 || ly <= 0 || lz <= 0) return null;
    geom = BoxGeometry.createGeometry(BoxGeometry.fromDimensions({ dimensions: new Cartesian3(lx, ly, lz), vertexFormat: vf }));
    Matrix3.fromRotationZ(yaw * D2R, m3);
    Matrix3.multiply(m3, Matrix3.fromRotationY(-pitch * D2R, m3b), m3);
    v3.x = cx; v3.y = cy; v3.z = cz;
  } else {
    const [, cx, cy, cz, radius, length, , axis, top = radius] = p;
    if (![cx, cy, cz, radius, length, top].every(Number.isFinite) || radius <= 0 || length <= 0 || top < 0) return null;
    geom = CylinderGeometry.createGeometry(new CylinderGeometry({ length, topRadius: top, bottomRadius: radius, slices: 12, vertexFormat: vf }));
    if (axis === "y") Matrix3.fromRotationX(Math.PI / 2, m3);
    else if (axis === "x") Matrix3.fromRotationY(Math.PI / 2, m3);
    else Matrix3.clone(Matrix3.IDENTITY, m3);
    v3.x = cx; v3.y = cy; v3.z = cz;
  }
  if (!geom?.attributes?.position) return null;
  Matrix4.fromRotationTranslation(m3, v3, m4);
  if (pre) { Matrix4.multiplyTransformation(pre, m4, m4); Matrix3.multiply(Matrix4.getMatrix3(pre, nm3), m3, m3); }
  const pos = geom.attributes.position.values, nrm = geom.attributes.normal?.values;
  for (let i = 0; i < pos.length; i += 3) {
    v3.x = pos[i]; v3.y = pos[i + 1]; v3.z = pos[i + 2];
    Matrix4.multiplyByPoint(m4, v3, v3);
    if (!Number.isFinite(v3.x + v3.y + v3.z)) return null;
    pos[i] = v3.x; pos[i + 1] = v3.y; pos[i + 2] = v3.z;
    if (nrm) {
      n3.x = nrm[i]; n3.y = nrm[i + 1]; n3.z = nrm[i + 2];
      Matrix3.multiplyByVector(m3, n3, n3);
      const l = Math.hypot(n3.x, n3.y, n3.z);
      if (l > 1e-6 && Number.isFinite(l)) { nrm[i] = n3.x / l; nrm[i + 1] = n3.y / l; nrm[i + 2] = n3.z / l; }
      else { nrm[i] = 0; nrm[i + 1] = 0; nrm[i + 2] = 1; }
    }
  }
  geom.boundingSphere = Cesium.BoundingSphere.fromVertices(pos);
  return geom;
}
const colorCache = new Map();
const colorOf = css => {
  let c = colorCache.get(css);
  if (!c) { c = Color.fromCssColorString(css) || Color.WHITE; colorCache.set(css, c); }
  return c;
};
function partInstances(parts, id, pre, out = [], showFlag) {
  for (const p of parts) {
    const geometry = bakedGeometry(p, pre);
    if (!geometry) continue;
    const attributes = { color: ColorGeometryInstanceAttribute.fromColor(colorOf(p[0] === "b" ? p[7] : p[6])) };
    if (showFlag !== undefined) attributes.show = new ShowGeometryInstanceAttribute(showFlag);
    out.push(new GeometryInstance({ geometry, id, modelMatrix: Matrix4.IDENTITY, attributes }));
  }
  return out;
}

let APPEARANCE = null;
function makePrimitive(instances, pick, shadows = true) {
  APPEARANCE ||= new PerInstanceColorAppearance({ flat: false, translucent: false, closed: true });
  const p = new Primitive({
    geometryInstances: instances, appearance: APPEARANCE, asynchronous: false, allowPicking: !!pick,
    compressVertices: false, releaseGeometryInstances: true, shadows: shadows ? ShadowMode.ENABLED : ShadowMode.DISABLED, show: false,
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
  });
  p._gfx = true;
  return p;
}

/** placement matrix for an item at (a, c) in a frame (x = a forward, y = -c), turned by rel (deg cw) */
function itemMatrix(a, c, rel, out) {
  Matrix3.fromRotationZ(-rel * D2R, m3b);
  v3.x = a; v3.y = -c; v3.z = 0;
  return Matrix4.fromRotationTranslation(m3b, v3, out);
}

/** true when every element of a 4x4 matrix is finite (never hand Cesium a NaN transform) */
function finiteM(m) { for (let i = 0; i < 16; i++) if (!Number.isFinite(m[i])) return false; return true; }

/** nearest crossing of a ray with the edges of a set of polygons -> {d, x, y, nx, ny} (normal faces the ray origin) */
function rayPolys(polys, x, y, hdg, maxD) {
  const h = hdg * D2R, dx = Math.sin(h), dy = Math.cos(h);
  let best = null, bd = maxD;
  for (const pts of polys) {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % n];
      const ex = x2 - x1, ey = y2 - y1;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-9) continue;
      const qx = x1 - x, qy = y1 - y;
      const tRay = (qx * ey - qy * ex) / den, u = (qx * dy - qy * dx) / den;
      if (tRay <= 0.01 || tRay >= bd || u < 0 || u > 1) continue;
      const l = Math.hypot(ex, ey) || 1;
      let nx = -ey / l, ny = ex / l;
      if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; }
      bd = tRay; best = { d: tRay, x: x + dx * tRay, y: y + dy * tRay, nx, ny };
    }
  }
  return best;
}
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ------------------------------------------------------------------ main system
export class GroundFX {
  constructor(R) {
    this.R = R;
    this.ctx = R.ctx;
    this.viewer = R.viewer;
    this.scene = R.viewer.scene;
    this.root = this.scene.primitives.add(new Cesium.PrimitiveCollection());
    // Our primitives are updated inside Cesium's render loop, where an exception would stop rendering
    // for the whole app: contain it, hide the add-on's geometry and report once instead.
    const rootUpdate = this.root.update;
    this.root.update = frameState => {
      try { rootUpdate.call(this.root, frameState); } catch (e) {
        this.root.show = false; this.off.render = true;
        console.warn("[groundfx] render error — ground vehicles hidden:", String(e?.stack || e));
      }
    };
    this.statics = this.root.add(new Cesium.PrimitiveCollection());
    this.bb = this.root.add(new Cesium.BillboardCollection({ scene: this.scene }));
    this.lp = new LightPools(this.root.add(new Cesium.PrimitiveCollection()));
    this.glow = glowTexture();
    this.lights = [];
    this.lightsUsed = 0;
    this.enabled = true;
    this.airports = new Map();
    this.pools = new Map();
    this.assigned = new Map();
    this.frame = 0;
    this.lastScan = 0;
    this.scanId = 0;
    this.cands = [];
    this.nCand = 0;
    this.far = []; this.nFar = 0;
    this.bCands = [];
    this.nB = 0;
    this.sortFn = (a, b) => a.d - b.d;
    this.stats = { airports: 0, live: 0, parked: 0, pushing: 0, turns: 0, visits: 0, vehicles: 0, crew: 0, bridges: 0, bridgesDocked: 0, batches: 0, slots: 0, ms: 0, lights: 0 };
    this.defs = {};
    this.off = {}; // sub-features switched off after an error
    this.scanErrors = 0;
    this.geoms = new Map();
    this.props = new PropLibrary();
    this.props.load().catch(() => {});
    // scratch (no allocations per frame)
    this._p = new Cartesian3(); this._hpr = new HeadingPitchRoll(); this._m = new Matrix4(); this._l = new Matrix4();
    this._t = new Cartesian3(); this._s = new Cartesian3(1, 1, 1); this._r3 = new Matrix3(); this._c = new Color();
    this._pose = { x: 0, y: 0, h: 0, moving: false, s: 0, drift: false };
    this._show = new Uint8Array(1);
    this.tier = -1;
    this.batchCut = 0; this.visitCut = 0;
    this.applyTier(quality.tier);
    this.offQ = quality.on(t => this.applyTier(t));
  }

  applyTier(t) {
    t = clamp(t | 0, 0, 3);
    if (t === this.tier) return;
    this.tier = t;
    Object.assign(CFG, TIERS[t]);
  }

  setEnabled(on) {
    this.enabled = on;
    this.root.show = on && !this.off.render;
    if (!on) { this.releaseAll(); this.releaseLive(); }
  }

  destroy() { this.offQ?.(); this.releaseLive(); this.scene.primitives.remove(this.root); }

  // ---------------------------------------------------------------- per-airport records
  activeAirports(now) {
    const cam = this.scene.camera.positionCartographic;
    const camLat = cam.latitude * R2D, camLon = cam.longitude * R2D, camH = cam.height;
    const mgr = this.ctx.apMgr;
    const want = new Set();
    if (camH < CFG.activeCamH && mgr?.scenes) {
      for (const [icao, sc] of mgr.scenes) {
        if (!sc.scene?.layout) continue;
        const ap = sc.ap;
        const dy = (camLat - ap.lat) * D2R * R_EARTH, dx = (camLon - ap.lon) * D2R * R_EARTH * Math.cos(ap.lat * D2R);
        if (Math.hypot(dx, dy) < CFG.activeDist) want.add(icao);
      }
    }
    for (const icao of want) {
      const sc = mgr.scenes.get(icao);
      const layout = sc.scene.layout;
      let rec = this.airports.get(icao);
      if (!rec || rec.layout !== layout) { if (rec) this.dropRecord(rec); rec = this.buildRecord(sc.ap, layout); this.airports.set(icao, rec); }
      rec.lastWanted = now;
    }
    for (const [icao, rec] of this.airports) if (!want.has(icao) && now - rec.lastWanted > 4000) { this.dropRecord(rec); this.airports.delete(icao); }
  }

  buildRecord(ap, layout) {
    const rec = {
      ap, icao: ap.icao, layout, turns: new Map(), live: new Map(), standList: [], bridges: [], parkedAt: new Map(),
      cosLat: Math.cos(ap.lat * D2R), cam: { x: 0, y: 0, h: 0 }, lastWanted: 0, terms: [], cells: null, facade: new Map(),
    };
    rec.standList = (layout.stands || []).filter(s => Number.isFinite(s.x) && Number.isFinite(s.y));
    rec.terms = (layout.buildings || []).filter(b => b.kind === "terminal" && b.pts?.length >= 3).map(b => b.pts);
    try { this.planBridges(rec); } catch (e) { this.fail("bridges", e); }
    return rec;
  }

  dropRecord(rec) {
    for (const lv of rec.live.values()) holdHeading(lv.ac, null);
    for (const tr of rec.turns.values()) this.dropBatch(tr);
    if (rec.cells) for (const c of rec.cells) if (c.prim) this.statics.remove(c.prim);
    rec.cells = null;
    for (const br of rec.bridges) { this.dropDock(br); br.restIds = null; br.restOn = undefined; }
  }

  /** distance from (x, y) along hdg to a terminal facade (cached per stand) */
  facadeAhead(rec, x, y, hdg, maxD = 80) { return rayPolys(rec.terms, x, y, hdg, maxD); }

  // ---------------------------------------------------------------- jet bridges
  /** one apron-drive bridge per contact stand: rotunda beside the facade, ahead-left of the nose */
  planBridges(rec) {
    const nominal = geomOf(this.fleetMeta("narrow"), "narrow");
    if (!nominal || !rec.terms.length) return;
    const zr = CFG.zr;
    for (const s of rec.standList) {
      if (s.hdg == null || s.remote) continue;
      const hit = this.facadeAhead(rec, s.x, s.y, s.hdg, 70);
      if (!hit || hit.d < 9) continue;
      const F = new Frame(s.x, s.y, s.hdg);
      // nominal cab target: stand point = nose-wheel stop; L1 door ~1.4 m behind it, cab 2.1 m off the skin
      const door = { a: nominal.doorA - nominal.noseGearA, c: -(nominal.r + 0.2 + 2.1) };
      const cL = clamp(4.4 + (hit.d - 2.7) * 0.85, 9, 22);
      let Rx = hit.x + hit.nx * 3.8 - F.rx * cL, Ry = hit.y + hit.ny * 3.8 - F.ry * cL;
      if (rec.terms.some(p => pointInPoly(Rx, Ry, p))) continue;
      if (rec.bridges.some(b => Math.hypot(b.Rx - Rx, b.Ry - Ry) < 11)) continue;
      // fixed link back to the facade (behind the rotunda)
      const backH = Math.atan2(-hit.nx, -hit.ny) * R2D;
      const back = this.facadeAhead(rec, Rx, Ry, backH, 14);
      const link = back ? Math.max(0, back.d - 2.2) : 0;
      const Cx = F.px(door.a, door.c), Cy = F.py(door.a, door.c);
      const span = Math.hypot(Cx - Rx, Cy - Ry);
      if (span < 8 || span > 44) continue;
      const o0 = 2.35, Lo = clamp(span * 0.42, 5, 17);
      const az = Math.atan2(Cx - Rx, Cy - Ry) * R2D;
      const br = {
        key: `br${standKey(s)}`, stand: s, Rx, Ry, zr, link, linkH: backH, o0, Lo,
        minLen: o0 + Lo + 1.2, maxLen: o0 + Lo * 2.15 + 0.8,
        // parked: retracted, swung a little toward the facade, cab facing the stand
        rest: { az, len: o0 + Lo + 1.6, z: zr - 0.9, cab: norm360(s.hdg + 90) },
        turn: null, seed: hash(standKey(s)) % 1000, cell: null, p: 0, moving: false,
      };
      rec.bridges.push(br);
    }
    // stand -> nearest bridge (MARS stands share one)
    rec.bridgeOf = new Map();
    for (const s of rec.standList) {
      let best = null, bd = 20;
      for (const br of rec.bridges) { const d = Math.hypot(br.stand.x - s.x, br.stand.y - s.y); if (d < bd) { bd = d; best = br; } }
      if (best) rec.bridgeOf.set(s, best);
    }
  }

  fleetMeta(key) {
    const fleet = this.ctx.fleet;
    return fleet?.[`web:${key}`] || fleet?.[key] || null;
  }

  /** aircraft geometry for a live entry (the model actually drawn, else its category) */
  geomFor(e) {
    const layer = this.ctx.layer;
    let key = e.model?._type;
    if (!key) { try { key = layer?.modelKeyFor?.(e.ac); } catch { key = null; } }
    key ||= "narrow";
    let g = this.geoms.get(key);
    if (g === undefined) {
      const meta = this.ctx.fleet?.[key] || this.fleetMeta(e.ac?.category) || this.fleetMeta("narrow");
      g = geomOf(meta, key);
      this.geoms.set(key, g);
    }
    return g;
  }

  /** bridge pose (az, len, z, cab) for docking progress p (0 rest .. 1 docked) */
  bridgePose(br, tr, p, out) {
    const r = br.rest;
    if (!tr || p <= 0) { out.az = r.az; out.len = r.len; out.z = r.z; out.cab = r.cab; return out; }
    const tg = this.dockTarget(br, tr, this._tg || (this._tg = {}));
    if (!tg) { out.az = r.az; out.len = r.len; out.z = r.z; out.cab = r.cab; return out; }
    const kA = ease(p / 0.45), kL = ease((p - 0.3) / 0.6), kZ = ease((p - 0.1) / 0.7), kC = ease((p - 0.72) / 0.28);
    out.az = norm360(r.az + angDiff(r.az, tg.az) * kA);
    out.len = r.len + (tg.len - r.len) * kL;
    out.z = r.z + (tg.z - r.z) * kZ;
    out.cab = norm360(r.cab + angDiff(r.cab, tg.cab) * kC);
    return out;
  }

  /** docked pose for a turn's aircraft (park frame + drift), or null if out of reach */
  dockTarget(br, tr, out) {
    const g = tr.g, s = tr.lv.s || 1, F = tr.F;
    const a = g.doorA * s, c = -(g.r * s + 0.2 + 2.1);
    const cx = F.px(a, c) + tr.drift.x, cy = F.py(a, c) + tr.drift.y;
    const dx = cx - br.Rx, dy = cy - br.Ry, len = Math.hypot(dx, dy);
    if (len < br.minLen - 0.8 || len > br.maxLen + 0.8) return null;
    // the rotunda must be ahead of the door and outboard of the left side (no tunnel through the nose)
    const ra = (br.Rx - F.x) * F.fx + (br.Ry - F.y) * F.fy, rc = (br.Rx - F.x) * F.rx + (br.Ry - F.y) * F.ry;
    if (ra < a - 3 || rc > -(g.r * s + 2.5)) return null;
    // + the paved-surface lift the aircraft layer stands the model on (entry.fx.surfaceM, ~0.1 m at stands)
    const surf = Number.isFinite(tr.lv.e?.fx?.surfaceM) ? tr.lv.e.fx.surfaceM : 0;
    out.az = Math.atan2(dx, dy) * R2D; out.len = len; out.z = clamp(g.doorZ * s + surf, 1.4, 7.2); out.cab = norm360(F.hdg + 90);
    return out;
  }

  /** docking progress of a bridge at t */
  bridgeProgress(br, t) {
    const tr = br.turn;
    if (!tr || !tr.dockOk) return 0;
    const kD = tr.tDock === -Infinity ? 1 : clamp((t - tr.tDock) / 22, 0, 1);
    if (t < tr.tUndock) return kD;
    const k0 = tr.tDock === -Infinity ? 1 : clamp((tr.tUndock - tr.tDock) / 22, 0, 1);
    return k0 * (1 - clamp((t - tr.tUndock) / 14, 0, 1));
  }

  // ---------------------------------------------------------------- scanning (1 Hz)
  scan(now) {
    this.activeAirports(now);
    const t = now / 1000;
    const id = ++this.scanId;
    let live = 0, parked = 0, pushing = 0, turns = 0, visits = 0;
    for (const rec of this.airports.values()) {
      this.scanLive(rec, t, id);
      this.frameLive(rec, t); // also while the camera is too high for the per-frame pass
      // turnarounds that are over
      for (const [k, tr] of rec.turns) {
        if (t > tr.tEnd) { this.dropBatch(tr); rec.turns.delete(k); continue; }
        turns++; visits += tr.visits.length;
      }
      // bridges <- turn at their stand (latest wins; an undocking one keeps it until retracted)
      for (const br of rec.bridges) if (br.turn && (br.turn.tEnd < t || (t > br.turn.tUndock + 16))) br.turn = null;
      for (const tr of rec.turns.values()) {
        const br = tr.stand && rec.bridgeOf?.get(tr.stand);
        if (!br || br.turn === tr || t > tr.tUndock + 16) continue;
        if (!br.turn || br.turn.tp < tr.tp) {
          br.turn = tr;
          tr.dockOk = !!this.dockTarget(br, tr, {});
        }
      }
      for (const lv of rec.live.values()) { live++; if (lv.state === "park") parked++; else if (lv.state === "push") pushing++; }
    }
    Object.assign(this.stats, { airports: this.airports.size, live, parked, pushing, turns, visits });
  }

  /** live (ADS-B) aircraft on the ground near this airport: state machine at 1 Hz */
  scanLive(rec, t, id) {
    const entries = this.ctx.layer?.entries;
    if (!entries) return;
    for (const e of entries.values()) {
      const ac = e.ac;
      if (!ac || ac.kind === "sim" || !e.gnd || !Number.isFinite(e.lat)) continue;
      const x = (e.lon - rec.ap.lon) * D2R * R_EARTH * rec.cosLat, y = (e.lat - rec.ap.lat) * D2R * R_EARTH;
      if (Math.abs(x) > 6000 || Math.abs(y) > 6000) continue;
      let lv = rec.live.get(ac.id);
      if (!lv) { lv = new LiveAc(ac.id); rec.live.set(ac.id, lv); }
      lv.ac = ac; lv.e = e; lv.seen = id;
      if (!lv.read(rec)) continue;
      lv.g ||= this.geomFor(e);
      if (!lv.g) continue;
      this.stepLive(rec, lv, t);
    }
    for (const [k, lv] of rec.live) {
      if (lv.seen === id) continue;
      // gone from the feed or airborne: whatever served it leaves
      lv.turn?.onLeave(t);
      if (lv.state === "push") lv.turn?.onPushEnd(t);
      this.endPark(rec, lv);
      holdHeading(lv.ac, null);
      rec.live.delete(k);
    }
  }

  stepLive(rec, lv, t) {
    const still = lv.gs < REST_GS;
    switch (lv.state) {
      case "new": case "taxi": case "hold": {
        if (lv.state === "new") lv.setState(still ? "hold" : "taxi", t);
        if (!still) { lv.tStill = null; lv.first = false; if (lv.state === "hold") lv.setState("taxi", t); }
        else lv.tStill ??= t;
        // a follow-me car leads some taxiing arrivals (not departures fresh off a pushback)
        if (!lv.fm && !lv.fromPush && lv.gs > 2 && lv.gs < 12 && CFG.plan >= 1 && (hash(lv.id) % 100) < CFG.followMe && t - (lv.fmDone || 0) > 600) {
          const dx = lv.x - rec.cam.x, dy = lv.y - rec.cam.y;
          if (dx * dx + dy * dy < 2500 * 2500) lv.fm = new FollowMe(`fm${lv.id}`, lv, t);
        }
        if (lv.fm && !lv.fm.path && (lv.marsh || lv.gs > 16 || still && t - lv.tStill > 20 || t - lv.fm.t0 > 360)) { lv.fm.peel(t); lv.fmDone = t; }
        // arriving: marshaller at the free stand straight ahead
        if (!still && lv.gs < 9) {
          const st = standAhead(rec, lv);
          if (st) {
            if (!lv.marsh || lv.marsh.stand !== st) { lv.marsh = new Marshaller(`m${lv.id}`, st, lv.g, this.standFacade(rec, st)); lv.marsh.stand = st; }
            lv.marsh.t1 = Infinity; lv.marsh.lost = t;
          } else if (lv.marsh && lv.marsh.t1 === Infinity && t - lv.marsh.lost > 4) lv.marsh.t1 = t + 2;
        }
        if (still && (lv.first || t - lv.tStill >= 2.5) && lv.state !== "park") {
          const st = matchStand(rec, lv);
          if (st) this.enterPark(rec, lv, st, t);
          else if (lv.state !== "hold") lv.setState("hold", t);
        }
        break;
      }
      case "out":
        if (Math.hypot(lv.x - lv.park.x, lv.y - lv.park.y) > 250 || t - lv.tState > 240) { holdHeading(lv.ac, null); lv.park = null; lv.setState("taxi", t); }
        break;
    }
    if (lv.marsh && t > lv.marsh.t1) lv.marsh = null;
  }

  standFacade(rec, s) {
    if (s.hdg == null) return Infinity;
    let f = rec.facade.get(s);
    if (f === undefined) { const hit = this.facadeAhead(rec, s.x, s.y, s.hdg, 70); f = hit ? hit.d : Infinity; rec.facade.set(s, f); }
    return f;
  }

  enterPark(rec, lv, st, t) {
    const observed = !lv.first;
    lv.park = { x: lv.x, y: lv.y, hdg: lv.hdg, stand: st, t };
    lv.setState("park", t);
    lv.lx = NaN;
    holdHeading(lv.ac, lv.hdg);
    rec.parkedAt.set(st, lv);
    if (lv.marsh) lv.marsh.t1 = t + 15;
    // service road along the facade ahead of the nose (between the nose and the terminal)
    const g = lv.g;
    const hit = this.facadeAhead(rec, lv.x, lv.y, lv.hdg, g.noseA + 45);
    const facadeA = hit ? hit.d : Infinity;
    // (never closer than 3 m to the facade, even when the drawn nose almost touches it)
    const aRoad = Number.isFinite(facadeA) ? Math.min(clamp(facadeA - 5.5, g.noseA + 4.5, roadOf(g)), facadeA - 3) : roadOf(g);
    let tr;
    const hour = (((t + (this.ctx.env?.offsetHours || 0) * 3600) / 3600 + rec.ap.lon / 15) % 24 + 24) % 24; // local solar time (honours the time preview)
    try { tr = new Turn(lv, st, { tier: CFG.plan, aRoad, facadeA, observed, t, overnight: hour >= 0.5 && hour < 5 }); } catch (e) {
      if (!this.warnedTurn) { this.warnedTurn = true; console.warn("[groundfx] turnaround skipped for", lv.id, String(e?.stack || e)); }
      return;
    }
    lv.turn = tr;
    rec.turns.set(tr.id, tr);
  }

  endPark(rec, lv) {
    if (lv.park?.stand && rec.parkedAt.get(lv.park.stand) === lv) rec.parkedAt.delete(lv.park.stand);
  }

  /** per frame: parked / pushing aircraft follow their drawn pose (drift, pushback, departure) */
  frameLive(rec, t) {
    for (const lv of rec.live.values()) {
      const st = lv.state;
      if (lv.fm && !lv.fm.path) {
        if (lv.e && this.ctx.layer?.entries?.get(lv.id) === lv.e && lv.read(rec)) lv.fm.step(lv, t);
        else lv.fm.peel(t);
      }
      if (st !== "park" && st !== "push" && st !== "pushed") continue;
      if (!lv.e || this.ctx.layer?.entries?.get(lv.id) !== lv.e || !lv.read(rec)) continue;
      const P = lv.park, tr = lv.turn;
      if (st === "park") {
        const dx = lv.x - P.x, dy = lv.y - P.y, d = Math.hypot(dx, dy);
        // moving off the stand: reported speed + a few metres, or clearly displaced (ADS-B ground
        // positions jitter by a few metres without any speed: that alone is not a departure)
        if ((d > 3.5 && lv.gs > 0.3) || d > 9) {
          const h = P.hdg * D2R, dot = (dx * Math.sin(h) + dy * Math.cos(h)) / d;
          this.endPark(rec, lv);
          if (dot < 0.3) {
            lv.setState("push", t);
            lv.fromPush = true;
            lv.push = { t0: t, x0: P.x, y0: P.y, nose: P.hdg, slow: 0, fwd: 0 };
            lv.lx = NaN;
            holdHeading(lv.ac, P.hdg);
            tr?.onPush(t);
          } else {
            lv.setState("out", t);
            holdHeading(lv.ac, null);
            tr?.onLeave(t);
          }
        } else if (tr && tr.tPush === Infinity && tr.tLeave === Infinity && d < 4) {
          // small ADS-B position drift while parked: everything stays attached to the aircraft
          tr.drift.x = dx; tr.drift.y = dy; tr.drift.on = d > 0.05;
        }
        continue;
      }
      // pushing back / just pushed: hold the nose heading against the reversed track
      lv.track(t);
      const pu = lv.push, dt = Math.min(0.1, Math.max(0, t - (pu.lt || t)));
      pu.lt = t;
      const sp = Math.hypot(lv.vx, lv.vy), h = pu.nose * D2R;
      const vf = lv.vx * Math.sin(h) + lv.vy * Math.cos(h);
      const n0 = pu.nose;
      if (sp > 0.3 && vf < 0) {
        const target = Math.atan2(-lv.vx, -lv.vy) * R2D;
        pu.nose = norm360(pu.nose + clamp(angDiff(pu.nose, target), -6 * dt, 6 * dt));
      }
      if (dt > 0) pu.rate = (pu.rate || 0) + ((angDiff(n0, pu.nose) / dt) - (pu.rate || 0)) * Math.min(1, dt * 2);
      holdHeading(lv.ac, pu.nose);
      lv.hdg = pu.nose;
      pu.fwd = vf > 0.6 ? pu.fwd + dt : 0;
      pu.slow = sp < 0.2 ? pu.slow + dt : 0;
      const dist = Math.hypot(lv.x - pu.x0, lv.y - pu.y0);
      if (st === "push") {
        if ((dist > 8 && (pu.slow > 2.5 || pu.fwd > 1)) || dist > 160 || t - pu.t0 > 360) {
          lv.setState("pushed", t);
          tr?.onPushEnd(t);
        }
      } else if (pu.fwd > 1 || t - lv.tState > 300) {
        // taxiing away under its own power: the reported track is the heading again
        lv.setState("out", t);
        holdHeading(lv.ac, null);
      }
    }
  }

  // ---------------------------------------------------------------- pools
  acquire(kind, livery) {
    const lkey = kind + livery;
    let pool = this.pools.get(lkey);
    if (!pool) { pool = { free: [], n: 0 }; this.pools.set(lkey, pool); }
    if (pool.free.length) return pool.free.pop();
    if (this.created >= CFG.createPerFrame) return null;
    this.created++;
    const slot = this.createSlot(kind, livery);
    pool.n++;
    slot.pool = pool;
    this.stats.slots++;
    return slot;
  }

  createSlot(kind, livery) {
    const def = vehicleDef(kind, livery, this.stats.slots);
    const slot = { kind, livery, def, prims: [], M: new Matrix4(), frame: 0, key: null, last: { x: NaN, y: NaN, h: NaN, z: NaN, lift: NaN }, model: null, shadow: true };
    const prop = CFG.props ? this.props.modelFor(kind) : null;
    // pick id: clicking a vehicle shows what it is doing (see describe())
    slot.pickId = { type: "groundfx", slot };
    const procedural = () => { slot.def = def; for (const parts of def.groups) slot.prims.push(this.root.add(makePrimitive(partInstances(parts, slot.pickId), true, !SMALL.has(kind)))); };
    if (prop) {
      // glTF prop (loads asynchronously; nothing is drawn for this slot until it is ready)
      slot.prop = prop;
      slot.def = { lights: prop.lights };
      prop.create(m => {
        if (!m) { slot.prop = null; procedural(); }
        else { slot.model = this.root.add(m); m.show = false; m.id = slot.pickId; }
        slot.last.x = NaN; // force a re-place
      });
    } else procedural();
    return slot;
  }

  release(slot) {
    for (const p of slot.prims) p.show = false;
    if (slot.model) slot.model.show = false;
    slot.key = null; slot.visit = null; slot.bridge = null;
    slot.last.x = NaN;
    slot.pool.free.push(slot);
  }

  releaseAll() {
    this.lp?.hideAll();
    for (const slot of this.assigned.values()) this.release(slot);
    this.assigned.clear();
    for (let i = 0; i < this.lightsUsed; i++) this.lights[i].show = false;
    this.lightsUsed = 0;
    for (const rec of this.airports.values()) {
      for (const tr of rec.turns.values()) if (tr.batch) tr.batch.prim.show = false;
      if (rec.cells) for (const c of rec.cells) if (c.prim) c.prim.show = false;
      for (const br of rec.bridges) if (br.dock) br.dock.prim.show = false;
    }
  }

  /** give every live track its own heading back (add-on off / airports dropped) */
  releaseLive() {
    for (const rec of this.airports.values()) for (const lv of rec.live.values()) holdHeading(lv.ac, null);
    for (const rec of this.airports.values()) this.dropRecord(rec);
    this.airports.clear();
  }

  // ---------------------------------------------------------------- frame update
  update(now) {
    if (!this.enabled) return;
    const p0 = performance.now();
    if (now - this.lastScan > 1000) {
      this.lastScan = now;
      try { this.scan(now); this.scanErrors = 0; } catch (e) {
        // transient errors: log once, keep trying; give up on scanning only if it keeps failing
        if (!this.scanWarned) { this.scanWarned = true; console.warn("[groundfx] scan error:", String(e?.stack || e)); }
        if (++this.scanErrors > 20) { this.releaseLive(); this.fail("scan", e); this.lastScan = Infinity; }
      }
    }
    this.frame++;
    this.created = 0; this.batchesBuilt = 0;
    const t = now / 1000;
    const night = this.ctx.env?.night ?? 0;
    const cam = this.scene.camera.positionCartographic;
    const camLat = cam.latitude * R2D, camLon = cam.longitude * R2D, camH = cam.height;
    this.nCand = 0; this.nB = 0; this.nFar = 0;
    let nBatch = 0;
    // which turnarounds get routed vehicles / prop batches: re-picked twice a second, and at once
    // after a camera jump (no half-second of empty aprons after flying somewhere)
    const camera = this.scene.camera, cw = camera.positionWC, cd = camera.directionWC;
    const lc = this._lastCutCam || (this._lastCutCam = new Cartesian3(NaN, 0, 0)), ld = this._lastCutDir || (this._lastCutDir = new Cartesian3());
    if (now - (this.lastCut || 0) > 500 || !(Cartesian3.distanceSquared(cw, lc) < 3600) || Cartesian3.dot(cd, ld) < 0.996) {
      this.lastCut = now; Cartesian3.clone(cw, lc); Cartesian3.clone(cd, ld);
      // only what is in (or near) the view competes for the vehicle / batch / bridge budgets
      const cv = camera.frustum.computeCullingVolume(cw, cd, camera.upWC);
      const bs = this._bs || (this._bs = new Cesium.BoundingSphere());
      for (const rec of this.airports.values()) {
        const cx = (camLon - rec.ap.lon) * D2R * R_EARTH * rec.cosLat, cy = (camLat - rec.ap.lat) * D2R * R_EARTH;
        for (const tr of rec.turns.values()) {
          const dx = tr.F.x - cx, dy = tr.F.y - cy; tr.camD = Math.sqrt(dx * dx + dy * dy + camH * camH);
          tr.wc ||= this.worldAt(rec, tr.F.x, tr.F.y, 3, new Cartesian3());
          Cartesian3.clone(tr.wc, bs.center); bs.radius = 70 + tr.g.L * 0.6;
          tr.inView = cv.computeVisibility(bs) !== Cesium.Intersect.OUTSIDE;
        }
        for (const br of rec.bridges) {
          br.wc ||= this.worldAt(rec, br.Rx, br.Ry, 4, new Cartesian3());
          Cartesian3.clone(br.wc, bs.center); bs.radius = 45;
          br.inView = cv.computeVisibility(bs) !== Cesium.Intersect.OUTSIDE;
        }
      }
      this.pickBatchCut();
    }
    if (this.airports.size && camH < CFG.activeCamH + 2000) {
      for (const rec of this.airports.values()) {
        const c = rec.cam;
        c.x = (camLon - rec.ap.lon) * D2R * R_EARTH * rec.cosLat; c.y = (camLat - rec.ap.lat) * D2R * R_EARTH; c.h = camH;
        try { this.frameLive(rec, t); } catch (e) { this.fail("live", e); }
        if (!this.off.vehicles) {
          try {
            for (const tr of rec.turns.values()) {
              const dx = tr.F.x - c.x, dy = tr.F.y - c.y, d = Math.sqrt(dx * dx + dy * dy + c.h * c.h);
              tr.camD = d;
              // inflated (far) aircraft models: the services would sit inside them; by day nothing
              // beyond the model range is worth evaluating (at night the beacons still are)
              const vis = d < this.visitCut && tr.inView && (tr.lv.s || 1) < 1.06 && !!tr.lv.e?.model; // no services around an aircraft drawn as an icon
              if (vis) { for (const v of tr.visits) if (t >= v.t0 && t <= v.t1) this.evalVisit(rec, tr, v, t); }
              else if (night > 0.25 && d < CFG.lightRange) this.farTurn(rec, tr, t, d);
              if (!this.off.batches) nBatch += this.updateBatch(rec, tr, t, vis && d < this.batchCut);
            }
            for (const lv of rec.live.values()) {
              if (lv.marsh && t <= lv.marsh.t1) { this.curVisit = lv.marsh; this.curTurn = null; lv.marsh.pose(t, this._pose); this.pushCand(rec, lv.marsh.keys[0], "marshaller", 0, this._pose.x, this._pose.y, this._pose.h, false, 0, c); }
              const fm = lv.fm;
              if (fm) {
                if (t > fm.t1) { lv.fm = null; continue; }
                this.curVisit = fm; this.curTurn = null; fm.pose(t, this._pose);
                this.pushCand(rec, fm.keys[0], "car", 0, this._pose.x, this._pose.y, this._pose.h, this._pose.moving, 0, c);
              }
            }
          } catch (e) { this.fail("vehicles", e); }
        }
        if (!this.off.bridges) {
          for (const br of rec.bridges) {
            const dx = br.Rx - c.x, dy = br.Ry - c.y;
            const d = Math.sqrt(dx * dx + dy * dy + camH * camH);
            if (d > CFG.bridgeRange) continue;
            const b = this.bCands[this.nB] || (this.bCands[this.nB] = { br: null, rec: null, d: 0, k: 0 });
            // out-of-view bridges sort last: they only get parts while the budget lasts
            b.br = br; b.rec = rec; b.d = d; b.k = br.inView === false ? d + 1e5 : d; this.nB++;
          }
          try { this.updateStatics(rec, c); } catch (e) { this.fail("bridges", e); }
        }
      }
    }
    const P = this.prof, q0 = P ? performance.now() : 0;
    const frame = this.frame;
    let li = 0;
    this.lp.begin();
    this.poolMax = night > 0.2 && !this.off.pools ? CFG.pools : 0;
    if (!this.off.vehicles) { try { li = this.drawVehicles(t, night, frame); } catch (e) { this.fail("vehicles", e); } }
    const q1 = P ? performance.now() : 0;
    if (!this.off.bridges) { try { li = this.drawBridges(t, frame, night, li); } catch (e) { this.fail("bridges", e); } }
    if (this.nFar && !this.off.vehicles) { try { li = this.farBeacons(t, night, li); } catch (e) { this.fail("vehicles", e); } }
    try { this.lp.end(); } catch (e) { this.fail("pools", e); }
    if (P) { const q2 = performance.now(); P.eval = (P.eval || 0) + (q0 - p0); P.veh = (P.veh || 0) + (q1 - q0); P.br = (P.br || 0) + (q2 - q1); P.n = (P.n || 0) + 1; P.cands = this.nCand; }
    // release slots not used this frame
    for (const [key, slot] of this.assigned) if (slot.frame !== frame) { this.release(slot); this.assigned.delete(key); }
    for (let i = li; i < this.lightsUsed; i++) this.lights[i].show = false;
    this.lightsUsed = li;
    this.stats.lights = li;
    this.stats.batches = nBatch;
    this.stats.ms = this.stats.ms * 0.95 + (performance.now() - p0) * 0.05;
  }

  /** a sub-feature threw: log once and switch it off (an add-on error must never break the app) */
  fail(name, e) {
    if (this.off[name]) return;
    this.off[name] = true;
    console.warn(`[groundfx] ${name} disabled after error:`, String(e?.stack || e));
  }

  drawVehicles(t, night, frame) {
    const view = sliceView(this.cands, this.nCand);
    view.sort(this.sortFn);
    let li = 0, nBig = 0, nSmall = 0;
    for (let i = 0; i < this.nCand; i++) {
      const c = view[i];
      if (c.d > CFG.lightRange) break;
      if (c.baked) {
        // drawn by its turnaround batch: lights only, outside the vehicle budget
        if (li < CFG.maxLights) {
          const v = c.baked;
          if (v.bakeX !== c.x || v.bakeY !== c.y) { v.bakeM ||= new Matrix4(); this.vehicleMatrix(c.rec, c, v.bakeM); v.bakeX = c.x; v.bakeY = c.y; }
          li = this.vehicleLights(null, c, t, night, li, v.bakeM);
        }
        continue;
      }
      // separate budgets: crew never crowd out the vehicles
      const small = SMALL.has(c.kind);
      if (small) { if (++nSmall > CFG.maxSmall) continue; }
      else if (++nBig > CFG.maxVehicles) continue;
      let slot = null;
      if (c.d <= (small ? CFG.personRange : CFG.bodyRange)) {
        slot = this.assigned.get(c.key);
        if (!slot || slot.kind !== c.kind) {
          if (slot) { this.release(slot); this.assigned.delete(c.key); }
          slot = this.acquire(c.kind, c.livery);
          if (slot) { slot.key = c.key; this.assigned.set(c.key, slot); }
        }
      }
      if (slot) {
        slot.frame = frame;
        slot.visit = c.visit; slot.rec = c.rec; slot.turn = c.turn;
        if (!this.placeVehicle(slot, c)) continue;
        const sh = c.d < CFG.shadowRange;
        if (sh !== slot.shadow) { slot.shadow = sh; const m = sh ? ShadowMode.ENABLED : ShadowMode.DISABLED; for (const p of slot.prims) p.shadows = small ? ShadowMode.DISABLED : m; if (slot.model) slot.model.shadows = m; }
        if (li < CFG.maxLights) li = this.vehicleLights(slot, c, t, night, li, slot.M);
      } else if (li < CFG.maxLights && !small && c.d < CFG.lightRange) li = this.farBeacon(c, t, night, li);
    }
    this.stats.vehicles = Math.min(nBig, CFG.maxVehicles); this.stats.crew = Math.min(nSmall, CFG.maxSmall);
    return li;
  }

  /** push render candidates for one visit (leader + trailers) */
  evalVisit(rec, tr, v, t) {
    const pose = this._pose;
    pose.drift = !!v.anchored;
    let path;
    if (v.pose) path = v.pose(t, pose, this);
    else { v.path.at(t - v.t0, pose); path = v.path; }
    if (!path) return;
    const drift = pose.drift && tr.drift.on;
    const dx = drift ? tr.drift.x : 0, dy = drift ? tr.drift.y : 0;
    if (t > tr.tPush && v.tArrive !== undefined && this.inFuselage(tr, pose.x, pose.y)) return;
    const lift = v.liftH ? v.lift(t) : 0;
    const c = rec.cam;
    this.curVisit = v; this.curTurn = tr;
    // parked at its service position and drawn by the turnaround batch: only its lights from here
    const bk = v.bake, baked = bk && t >= bk.t0 && t <= bk.t1 && tr.batch?.prim?.ready && tr.batch.prim.show;
    this.curBaked = baked ? v : null;
    this.pushCand(rec, v.keys[0], v.body, v.livery, pose.x + dx, pose.y + dy, pose.h, pose.moving, lift, c);
    this.curBaked = null;
    if (baked) return;
    if (v.trailers && path.atS) {
      const s = pose.s;
      for (let i = 1; i <= v.trailers; i++) {
        const si = s - v.gap * i;
        if (si < 0.5) break;
        path.atS(si, pose);
        this.pushCand(rec, v.keys[i], "cart", (v.livery + i) % 3, pose.x + dx, pose.y + dy, pose.h, pose.moving, 0, c);
      }
    }
  }

  /** is (x, y) under the fuselage of the turn's aircraft at its current (moving) pose? */
  inFuselage(tr, x, y) {
    const lv = tr.lv, g = tr.g, s = lv.s || 1, h = lv.hdg * D2R;
    const ex = x - lv.x, ey = y - lv.y;
    const a = ex * Math.sin(h) + ey * Math.cos(h), c = ex * Math.cos(h) - ey * Math.sin(h);
    return Math.abs(c) < (g.r + 1.6) * s && a > (g.tailA - 1) * s && a < (g.noseA + 1) * s;
  }

  pushCand(rec, key, kind, livery, x, y, h, moving, lift, c) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(h) || !Number.isFinite(lift)) return;
    const dx = x - c.x, dy = y - c.y;
    const d = Math.sqrt(dx * dx + dy * dy + c.h * c.h);
    if (d > (SMALL.has(kind) ? CFG.personRange : CFG.lightRange)) return;
    let o = this.cands[this.nCand];
    if (!o) o = this.cands[this.nCand] = { key: "", kind: "", livery: 0, x: 0, y: 0, h: 0, moving: false, lift: 0, d: 0, rec: null, visit: null, turn: null, baked: null };
    o.baked = this.curBaked; o.visit = this.curVisit; o.turn = this.curTurn; o.key = key; o.kind = kind; o.livery = livery; o.x = x; o.y = y; o.h = h; o.moving = moving; o.lift = lift; o.d = d; o.rec = rec;
    this.nCand++;
  }

  vehicleMatrix(rec, c, M) {
    const ap = rec.ap;
    const lat = ap.lat + (c.y / R_EARTH) * R2D;
    const lon = ap.lon + (c.x / (R_EARTH * rec.cosLat)) * R2D;
    Cartesian3.fromDegrees(lon, lat, CFG.z, Ellipsoid.WGS84, this._p);
    this._hpr.heading = (c.h - 90) * D2R; this._hpr.pitch = 0; this._hpr.roll = 0;
    Transforms.headingPitchRollToFixedFrame(this._p, this._hpr, Ellipsoid.WGS84, undefined, M);
    return M;
  }

  placeVehicle(slot, c) {
    const L = slot.last;
    const same = L.x === c.x && L.y === c.y && L.h === c.h && L.lift === c.lift;
    if (!same) {
      this.vehicleMatrix(c.rec, c, slot.M);
      if (!finiteM(slot.M)) { this.hideSlot(slot); L.x = NaN; return false; }
      L.x = c.x; L.y = c.y; L.h = c.h; L.lift = c.lift;
      if (slot.prop) {
        if (slot.model) Matrix4.clone(slot.M, slot.model.modelMatrix);
        else L.x = NaN; // still loading: retry next frame
      } else {
        Matrix4.clone(slot.M, slot.prims[0].modelMatrix);
        if (slot.kind === "catering") this.cateringGroups(slot, c.lift);
        else for (let i = 1; i < slot.prims.length; i++) Matrix4.clone(slot.M, slot.prims[i].modelMatrix);
      }
    }
    if (slot.model) slot.model.show = true;
    for (const p of slot.prims) p.show = true;
    return true;
  }

  hideSlot(slot) { for (const p of slot.prims) p.show = false; if (slot.model) slot.model.show = false; }

  cateringGroups(slot, lift) {
    const M = slot.M, P = slot.prims;
    this._t.x = 0; this._t.y = 0; this._t.z = lift;
    Matrix4.multiplyByTranslation(M, this._t, P[1].modelMatrix);
    // scissor bars from (x0, z0) to (x1, z1) and crossed
    const x0 = -3.5, x1 = 1.7, zb = 1.02, zt = 1.25 + lift;
    const dx = x1 - x0, dz = zt - zb, len = Math.hypot(dx, dz), ang = Math.atan2(dz, dx);
    for (let k = 0; k < 2; k++) {
      Matrix3.fromRotationY(k ? ang : -ang, this._r3);
      this._t.x = k ? x1 : x0; this._t.y = 0; this._t.z = zb;
      Matrix4.fromRotationTranslation(this._r3, this._t, this._l);
      // bar k=0 rises toward +x; bar k=1 starts at x1 and rises toward -x (rotate 180 about z)
      if (k) { Matrix3.fromRotationZ(Math.PI, this._r3); Matrix3.multiply(this._r3, Matrix3.fromRotationY(-ang, m3b), this._r3); Matrix4.fromRotationTranslation(this._r3, this._t, this._l); }
      this._s.x = len; this._s.y = 1; this._s.z = 1;
      Matrix4.multiplyByScale(this._l, this._s, this._l);
      Matrix4.multiplyTransformation(M, this._l, P[2 + k].modelMatrix);
    }
  }

  // ---------------------------------------------------------------- static batches
  /** chocks, cones, crew and hoses of one turnaround: one instanced Primitive, items toggled by time */
  updateBatch(rec, tr, t, want) {
    if (!want) { if (tr.batch) tr.batch.prim.show = false; return 0; }
    let b = tr.batch;
    if (!b) {
      if (this.batchesBuilt >= CFG.batchPerFrame) return 0;
      this.batchesBuilt++;
      b = tr.batch = this.buildBatch(rec, tr);
      if (!b) return 0;
    }
    const prim = b.prim;
    if (b.dx !== tr.drift.x || b.dy !== tr.drift.y) {
      b.dx = tr.drift.x; b.dy = tr.drift.y;
      this.frameAt(rec, tr.F.x + b.dx, tr.F.y + b.dy, CFG.z, tr.F.hdg, 0, prim.modelMatrix);
    }
    prim.show = true;
    const sh = tr.camD < CFG.shadowRange ? ShadowMode.ENABLED : ShadowMode.DISABLED;
    if (prim.shadows !== sh) prim.shadows = sh;
    if (!prim.ready) return 1;
    // per-item visibility (only written when an item's state changes)
    for (const it of tr.items) {
      const on = t >= it.t0 && t <= it.t1;
      if (on === it.on || !it.ids) continue;
      it.on = on;
      const val = ShowGeometryInstanceAttribute.toValue(on, this._show);
      for (const id of it.ids) { const a = prim.getGeometryInstanceAttributes(id); if (a) a.show = val; }
    }
    return 1;
  }

  /** distance limit so that only the nearest maxBatches turnarounds get their props + crew batch */
  pickBatchCut() {
    const ds = this._ds || (this._ds = []);
    ds.length = 0;
    const far = CFG.bodyRange + 200;
    for (const rec of this.airports.values()) for (const tr of rec.turns.values()) if (tr.camD < far && tr.inView) ds.push(tr.camD);
    ds.sort((a, b) => a - b);
    this.batchCut = ds.length <= CFG.maxBatches ? CFG.batchRange : Math.min(CFG.batchRange, ds[CFG.maxBatches - 1] + 0.01);
    // services are only routed for the turnarounds nearest the camera (~6 vehicles each); further
    // out the vehicle budget is spent anyway
    const k = Math.ceil(CFG.maxVehicles / 5) + 2;
    this.visitCut = ds.length <= k ? far : ds[k - 1] + 0.01;
  }

  buildBatch(rec, tr) {
    const inst = [], M = new Matrix4(), t = Date.now() / 1000;
    let n = 0;
    for (const it of tr.items) {
      if (it.kind === "crew" && CFG.plan < 2) continue;
      itemMatrix(it.a, it.c, it.rel, M);
      const on = t >= it.t0 && t <= it.t1;
      it.on = on; it.ids = [];
      const before = inst.length;
      for (const p of it.parts) {
        const id = `${tr.id}#${n++}`;
        partInstances([p], id, M, inst, on);
        if (inst.length > before + it.ids.length) it.ids.push(id);
      }
    }
    if (!inst.length) return null;
    const prim = this.statics.add(makePrimitive(inst, false, true));
    this.frameAt(rec, tr.F.x + tr.drift.x, tr.F.y + tr.drift.y, CFG.z, tr.F.hdg, 0, prim.modelMatrix);
    return { prim, dx: tr.drift.x, dy: tr.drift.y };
  }

  dropBatch(tr) {
    if (!tr.batch) return;
    this.statics.remove(tr.batch.prim);
    tr.batch = null;
    for (const it of tr.items) { it.ids = null; it.on = false; }
  }

  /** bridge rotundas + fixed links: static, batched per 600 m cell */
  updateStatics(rec, c) {
    if (!rec.cells) {
      const cells = new Map();
      for (const br of rec.bridges) {
        const k = `${Math.floor(br.Rx / 600)}_${Math.floor(br.Ry / 600)}`;
        let cell = cells.get(k);
        if (!cell) { cell = { bridges: [], x: 0, y: 0, prim: null }; cells.set(k, cell); }
        cell.bridges.push(br); br.cell = cell;
      }
      rec.cells = [...cells.values()];
      for (const cell of rec.cells) {
        cell.x = cell.bridges.reduce((s, b) => s + b.Rx, 0) / cell.bridges.length;
        cell.y = cell.bridges.reduce((s, b) => s + b.Ry, 0) / cell.bridges.length;
      }
    }
    for (const cell of rec.cells) {
      const dx = cell.x - c.x, dy = cell.y - c.y, d = Math.sqrt(dx * dx + dy * dy + c.h * c.h);
      const want = d < CFG.bridgeRange + 400;
      if (want && !cell.prim && this.batchesBuilt < CFG.batchPerFrame) {
        this.batchesBuilt++;
        const inst = [], M = new Matrix4();
        const enu = this.enuAt(rec, cell.x, cell.y, CFG.z - 0.16, new Matrix4()), inv = Matrix4.inverseTransformation(enu, new Matrix4());
        const groups = (this.defs.bridge ||= kindDef("bridge", "#fff", "#fff")).groups;
        const W = groups.map(() => new Matrix4()), rest = {};
        for (const br of cell.bridges) {
          // rotunda frame: x toward the facade side reversed (link along -x)
          const h = br.linkH + 180;
          Matrix3.fromRotationZ(-(h - 90) * D2R, m3b); // compass -> local (x east, y north) yaw
          v3.x = br.Rx - cell.x; v3.y = br.Ry - cell.y; v3.z = 0;
          Matrix4.fromRotationTranslation(m3b, v3, M);
          partInstances(bridgeStatic(br.zr, br.link), br.key, M, inst);
          // the parked (retracted) bridge itself: drawn from here while it is idle, so idle bridges
          // cost no draw calls of their own
          Object.assign(rest, br.rest);
          this.bridgeMatrices(rec, br, rest, W);
          br.restIds = [];
          let n = 0;
          groups.forEach((parts, gi) => {
            Matrix4.multiplyTransformation(inv, W[gi], M);
            for (const p of parts) {
              const id = `${br.key}#r${n++}`, before = inst.length;
              partInstances([p], id, M, inst, true);
              if (inst.length > before) br.restIds.push(id);
            }
          });
          br.restOn = true;
        }
        if (inst.length) {
          cell.prim = this.statics.add(makePrimitive(inst, false, true));
          Matrix4.clone(enu, cell.prim.modelMatrix);
        }
      }
      if (cell.prim) {
        cell.prim.show = want;
        const sh = d < CFG.shadowRange + 300 ? ShadowMode.ENABLED : ShadowMode.DISABLED;
        if (cell.prim.shadows !== sh) cell.prim.shadows = sh;
      }
    }
  }

  // ---------------------------------------------------------------- picking
  /** human-readable status for a picked vehicle / bridge */
  describe(slot, now = Date.now()) {
    const t = now / 1000;
    const mins = s => (s < 90 ? `${Math.max(0, Math.round(s))} s` : `${Math.round(s / 60)} min`);
    if (slot.bridge) {
      const br = slot.bridge, k = this.bridgeProgress(br, t), tr = br.turn;
      const st = br.stand?.ref ? `stand ${br.stand.ref}` : "terminal stand";
      return k > 0.01 && tr ? `Jet bridge · ${st} · ${k > 0.99 ? "docked to" : t > tr.tUndock ? "pulling back from" : "moving to"} ${flightName(tr.lv)}` : `Jet bridge · ${st} · parked`;
    }
    const v = slot.visit, tr = slot.turn || v?.tr;
    if (!v) return null;
    const who = tr ? flightName(tr.lv) : "aircraft";
    const stand = tr?.stand?.ref ? ` · stand ${tr.stand.ref}` : v.stand?.ref ? ` · stand ${v.stand.ref}` : "";
    const phase = (arrive, leave, doing) => t < arrive ? `on the way to ${who}` : t < leave ? `${doing} ${who}${Number.isFinite(leave) ? ` · ${mins(leave - t)} left` : ""}` : "returning to base";
    switch (v.kind) {
      case "tug": return `Pushback tug${stand} · ${v.mode === "attached" ? `pushing back ${who}` : v.mode === "post" || v.mode === "quiet" ? "returning to base" : t < v.tConn ? `on the way to ${who}` : `connected to ${who}, ready for pushback`}`;
      case "fuel": return `Fuel truck${stand} · ${phase(v.tArrive, v.tLeave, "refuelling")}`;
      case "catering": return `Catering truck${stand} · ${phase(v.tArrive, v.tLeave, "catering")}`;
      case "belt": case "belt2": return `Belt loader${stand} · ${phase(v.tArrive, v.tLeave, "loading bags into")}`;
      case "train": return `Baggage tractor + carts${stand} · ${phase(v.tArrive, v.tLeave, "serving")}`;
      case "gpu": return `Ground power unit${stand} · ${phase(v.tArrive, v.tLeave, "powering")}`;
      case "lav": return `Lavatory service truck${stand} · ${phase(v.tArrive, v.tLeave, "servicing")}`;
      case "marshaller": return `Marshaller${stand} · guiding the aircraft onto the stand`;
      case "car": return `Follow-me car · ${v.path ? "heading back" : "leading the aircraft to its stand"}`;
      case "walker": return `Wing walker · ${who} pushback`;
      case "headset": return `Pushback crew · ${who}`;
    }
    return null;
  }

  // ---------------------------------------------------------------- jet bridges
  drawBridges(t, frame, night, li) {
    const bv = sliceView(this.bCands, this.nB);
    bv.sort(this.sortK || (this.sortK = (a, b) => a.k - b.k));
    let docked = 0, dyn = 0;
    // docked copies of bridges out of range this frame are hidden (shown again when in range)
    for (const br of this.dockedList || []) if (br.dock) br.dock.prim.show = false;
    const dl = this.dockedList || (this.dockedList = []);
    dl.length = 0;
    for (let i = 0; i < this.nB; i++) if (bv[i].br.dock) dl.push(bv[i].br);
    for (let i = 0; i < this.nB; i++) {
      const b = bv[i];
      const key = b.br.key, br = b.br;
      // idle (parked) bridge with a baked copy in its area batch: nothing to animate
      const idle = this.bridgeProgress(br, t) <= 0 && br.restIds && br.cell?.prim?.ready;
      this.restShow(br, !!idle);
      if (idle) { br.p = 0; br.moving = false; continue; }
      if (this.dockedBake(b, t)) { docked++; li = this.bridgeLights(br.dock.cabM, br.dock.bogieM, b, t, night, li, 1); continue; }
      if (dyn >= CFG.maxBridges) continue; // over budget (far / out of view): not drawn
      dyn++;
      let slot = this.assigned.get(key);
      if (!slot) { slot = this.acquire("bridge", 0); if (slot) { slot.key = key; this.assigned.set(key, slot); } }
      if (!slot) continue;
      slot.frame = frame;
      slot.bridge = b.br; slot.rec = b.rec;
      const sh = b.d < CFG.shadowRange;
      if (sh !== slot.shadow) { slot.shadow = sh; for (const p of slot.prims) p.shadows = sh ? ShadowMode.ENABLED : ShadowMode.DISABLED; }
      const p = this.placeBridge(slot, b.rec, b.br, t);
      const det = b.d < 700, Q = slot.prims;
      for (let k = 3; k < Q.length; k++) if (Q[k].show && !det) Q[k].show = false;
      if (p > 0.99) docked++;
      li = this.bridgeLights(Q[2].modelMatrix, Q[3].modelMatrix, b, t, night, li, p);
    }
    this.stats.bridges = this.nB; this.stats.bridgesDocked = docked; this.stats.bridgesAnimated = dyn;
    return li;
  }

  placeBridge(slot, rec, br, t) {
    const p = this.bridgeProgress(br, t);
    const P = this._bp || (this._bp = {});
    this.bridgePose(br, br.turn, p, P);
    br.moving = p > 0.001 && p < 0.999 && Math.abs(p - br.p) > 1e-5;
    br.p = p;
    const { az, len, z: zc, cab } = P;
    if (![az, len, zc, cab].every(Number.isFinite)) { this.hideSlot(slot); return 0; }
    const L = slot.last;
    if (L.x === az && L.y === len && L.h === cab && L.z === zc) { for (const q of slot.prims) q.show = true; return p; }
    L.x = az; L.y = len; L.h = cab; L.z = zc;
    const Q = slot.prims;
    const M = this._bm || (this._bm = Q.map(() => new Matrix4()));
    this.bridgeMatrices(rec, br, P, M);
    for (let k = 0; k < Q.length; k++) Matrix4.clone(M[k], Q[k].modelMatrix);
    for (const q2 of Q) if (!finiteM(q2.modelMatrix)) { this.hideSlot(slot); L.x = NaN; return 0; }
    for (const q2 of Q) q2.show = true;
    return p;
  }

  /** world matrices of the moving bridge groups (outer, inner, cab, bogie, columns, stairs) for a pose */
  bridgeMatrices(rec, br, P, out) {
    const { az, len, z: zc, cab } = P;
    const u = az * D2R, ux = Math.sin(u), uy = Math.cos(u);
    const zr = br.zr, o0 = br.o0, Lo = br.Lo;
    const pitch = Math.atan2(zc - zr, len), tp = Math.tan(pitch);
    const sc = this._s;
    // outer tunnel (fixed length) from the rotunda drum
    this.frameAt(rec, br.Rx + ux * o0, br.Ry + uy * o0, zr + tp * o0, az, pitch * R2D, this._m);
    sc.x = Lo; sc.y = 1; sc.z = 1;
    Matrix4.multiplyByScale(this._m, sc, out[0]);
    // inner tunnel: from inside the outer one to the cab
    const iStart = o0 + Lo - 0.9;
    this.frameAt(rec, br.Rx + ux * iStart, br.Ry + uy * iStart, zr + tp * iStart, az, pitch * R2D, this._m);
    sc.x = Math.max(1, len - 1.5 - iStart); Matrix4.multiplyByScale(this._m, sc, out[1]);
    // cab (level), at the end of the tunnel
    const cx = br.Rx + ux * len, cy = br.Ry + uy * len;
    this.frameAt(rec, cx, cy, zc, cab, 0, out[2]);
    // drive bogie on the ground under the inner tunnel + lift columns up to the tunnel floor
    const q = Math.max(iStart + 0.8, len - 4.6);
    this.frameAt(rec, br.Rx + ux * q, br.Ry + uy * q, 0, az, 0, out[3]);
    this.frameAt(rec, br.Rx + ux * q, br.Ry + uy * q, 0.85, az, 0, this._m);
    sc.x = 1; sc.y = 1; sc.z = Math.max(0.3, zr + tp * q - 0.85);
    Matrix4.multiplyByScale(this._m, sc, out[4]);
    // service stairs from the cab floor down to the apron
    if (out[5]) {
      this.frameAt(rec, cx, cy, CFG.z - 0.12, cab, 0, this._m);
      sc.z = Math.max(0.5, zc - CFG.z + 0.12);
      Matrix4.multiplyByScale(this._m, sc, out[5]);
    }
    sc.x = 1; sc.y = 1; sc.z = 1;
    return out;
  }

  /** a bridge docked and settled for a while is drawn as one merged primitive (rebuilt only if the
   *  aircraft's position is corrected); returns true while that copy is in use */
  dockedBake(b, t) {
    const br = b.br, d = br.dock;
    const p = this.bridgeProgress(br, t);
    if (p < 0.999) { if (d) this.dropDock(br); br.settle = 0; return false; }
    const P = this._bp2 || (this._bp2 = {});
    this.bridgePose(br, br.turn, 1, P);
    const sig = `${P.az.toFixed(3)}|${P.len.toFixed(3)}|${P.z.toFixed(3)}|${P.cab.toFixed(2)}`;
    if (d && d.sig === sig) { d.prim.show = true; d.prim.shadows = b.d < CFG.shadowRange ? ShadowMode.ENABLED : ShadowMode.DISABLED; br.p = 1; br.moving = false; return d.prim.ready; }
    if (d) this.dropDock(br);
    // settle a couple of seconds (pose stable) before baking; one bake per frame
    if (br.settleSig !== sig) { br.settleSig = sig; br.settle = t; return false; }
    if (t - br.settle < 2 || this.batchesBuilt >= CFG.batchPerFrame) return false;
    this.batchesBuilt++;
    const rec = b.rec, groups = (this.defs.bridge ||= kindDef("bridge", "#fff", "#fff")).groups;
    const W = groups.map(() => new Matrix4());
    this.bridgeMatrices(rec, br, P, W);
    const enu = this.enuAt(rec, br.Rx, br.Ry, 0, new Matrix4()), inv = Matrix4.inverseTransformation(enu, new Matrix4()), M = new Matrix4();
    const inst = [];
    groups.forEach((parts, gi) => { Matrix4.multiplyTransformation(inv, W[gi], M); partInstances(parts, br.key, M, inst); });
    if (!inst.length) return false;
    const prim = this.statics.add(makePrimitive(inst, false, true));
    Matrix4.clone(enu, prim.modelMatrix);
    prim.show = true;
    br.dock = { sig, prim, cabM: W[2], bogieM: W[3] };
    return false; // ready from the next frame: keep the animated parts this frame
  }

  dropDock(br) {
    if (!br.dock) return;
    this.statics.remove(br.dock.prim);
    br.dock = null;
  }

  /** show / hide a bridge's baked parked copy (per-instance show flags in its area batch) */
  restShow(br, on) {
    if (!br.restIds || br.restOn === on || !br.cell?.prim?.ready) return;
    br.restOn = on;
    const prim = br.cell.prim, val = ShowGeometryInstanceAttribute.toValue(on, this._show);
    for (const id of br.restIds) { const a = prim.getGeometryInstanceAttributes(id); if (a) a.show = val; }
  }

  frameAt(rec, x, y, z, hdg, pitch, out) {
    const ap = rec.ap;
    const lat = ap.lat + (y / R_EARTH) * R2D, lon = ap.lon + (x / (R_EARTH * rec.cosLat)) * R2D;
    Cartesian3.fromDegrees(lon, lat, z, Ellipsoid.WGS84, this._p);
    this._hpr.heading = (hdg - 90) * D2R; this._hpr.pitch = pitch * D2R; this._hpr.roll = 0;
    return Transforms.headingPitchRollToFixedFrame(this._p, this._hpr, Ellipsoid.WGS84, undefined, out);
  }

  worldAt(rec, x, y, z, out) {
    const ap = rec.ap;
    return Cartesian3.fromDegrees(ap.lon + (x / (R_EARTH * rec.cosLat)) * R2D, ap.lat + (y / R_EARTH) * R2D, z, Ellipsoid.WGS84, out);
  }

  enuAt(rec, x, y, z, out) {
    const ap = rec.ap;
    const lat = ap.lat + (y / R_EARTH) * R2D, lon = ap.lon + (x / (R_EARTH * rec.cosLat)) * R2D;
    Cartesian3.fromDegrees(lon, lat, z, Ellipsoid.WGS84, this._p);
    return Transforms.eastNorthUpToFixedFrame(this._p, Ellipsoid.WGS84, out);
  }

  // ---------------------------------------------------------------- lights
  light(i) {
    let b = this.lights[i];
    if (!b) {
      b = this.bb.add({ image: this.glow, sizeInMeters: true, width: 1, height: 1, show: false, eyeOffset: new Cartesian3(0, 0, -0.9) });
      this.lights[i] = b;
    }
    return b;
  }

  /** a glow at model-frame point (x, y, z) of matrix M */
  glowAt(li, M, x, y, z, r, g, b, a, scale) {
    const bb = this.light(li);
    this._t.x = x; this._t.y = y; this._t.z = z;
    Matrix4.multiplyByPoint(M, this._t, this._p);
    bb.position = this._p;
    const col = this._c; col.red = r; col.green = g; col.blue = b; col.alpha = clamp(a, 0, 1);
    bb.color = col; bb.scale = scale; bb.show = true;
    return li + 1;
  }

  /** a turnaround beyond model range at night: the beacons of its parked service vehicles only
   *  (no route evaluation; drawn after the near vehicles while the light budget lasts) */
  farTurn(rec, tr, t, d) {
    let n = 0;
    for (const v of tr.visits) {
      if (!(v instanceof ServiceVisit) || t < v.tArrive || t > v.tLeave) continue;
      if (v.bx === undefined) { v.path.at(v.tArrive - v.t0 + 1, this._pose); v.bx = this._pose.x; v.by = this._pose.y; }
      const f = this.far[this.nFar] || (this.far[this.nFar] = { x: 0, y: 0, rec: null, d: 0, ph: 0 });
      f.x = v.bx + tr.drift.x; f.y = v.by + tr.drift.y; f.rec = rec; f.d = d; f.ph = (v.bx * 0.37) % 6.28;
      this.nFar++;
      if (++n >= 3) break;
    }
  }

  farBeacons(t, night, li) {
    for (let i = 0; i < this.nFar && li < CFG.maxLights; i++) {
      const f = this.far[i], ap = f.rec.ap;
      Cartesian3.fromDegrees(ap.lon + (f.x / (R_EARTH * f.rec.cosLat)) * R2D, ap.lat + (f.y / R_EARTH) * R2D, CFG.z + 2.6, Ellipsoid.WGS84, this._p);
      const s = Math.max(0, Math.cos(t * 7.6 + f.ph)) ** 6;
      const bb = this.light(li++);
      bb.position = this._p;
      const col = this._c; col.red = 1; col.green = 0.62 + 0.1 * s; col.blue = 0.08; col.alpha = (0.2 + 0.8 * s) * night;
      bb.color = col; bb.scale = (0.6 + 1.2 * s) * 1.3 * (f.d / 320); bb.show = true;
    }
    return li;
  }

  /** a vehicle beyond model range: just its flashing amber beacon (no transform) */
  farBeacon(c, t, night, li) {
    const def = this.defs[c.kind] ||= kindDef(c.kind, "#fff", "#fff");
    const bz = def?.lights?.beacons?.[0]?.[2];
    if (!bz) return li;
    const ap = c.rec.ap;
    Cartesian3.fromDegrees(ap.lon + (c.x / (R_EARTH * c.rec.cosLat)) * R2D, ap.lat + (c.y / R_EARTH) * R2D, CFG.z + bz + 0.12, Ellipsoid.WGS84, this._p);
    const s = Math.max(0, Math.cos(t * 7.6 + c.x * 0.013)) ** 6;
    const bb = this.light(li);
    bb.position = this._p;
    const col = this._c; col.red = 1; col.green = 0.62 + 0.1 * s; col.blue = 0.08; col.alpha = (0.25 + 0.75 * s) * (0.35 + 0.65 * night);
    bb.color = col; bb.scale = (0.6 + 1.2 * s) * (0.75 + 0.75 * night) * (c.d / 320); bb.show = true;
    return li + 1;
  }

  vehicleLights(slot, c, t, night, li, M) {
    const def = slot?.def || (this.defs[c.kind] ||= kindDef(c.kind, "#fff", "#fff"));
    const Ls = def?.lights;
    if (!Ls) return li;
    const far = Math.max(1, c.d / 320);
    // amber rotating beacons: brightness peaks when the rotating reflector faces the camera
    if (Ls.beacons.length) {
      const az = Math.atan2(c.rec.cam.x - c.x, c.rec.cam.y - c.y) - c.h * D2R;
      const seed = (c.key.length * 1.7 + c.x * 0.013) % 6.283;
      for (let j = 0; j < Ls.beacons.length; j++) {
        const rot = t * 7.6 + seed + j * Math.PI;
        const s = Math.max(0, Math.cos(rot - az)) ** 6;
        const p = Ls.beacons[j];
        li = this.glowAt(li, M, p[0], p[1], p[2] + 0.12, 1, 0.62 + 0.1 * s, 0.08, (0.2 + 0.8 * s) * (0.5 + 0.5 * night), (0.5 + 1.3 * s) * (0.75 + 0.75 * night) * far);
      }
    }
    if (Ls.wands) {
      // "come ahead" signal: both wands swing up and back toward the head
      const sw = Math.sin(t * 3.4);
      for (let j = 0; j < Ls.wands.length; j++) {
        const p = Ls.wands[j];
        li = this.glowAt(li, M, p[0] - 0.18 * sw, p[1] * (0.75 + 0.25 * sw), p[2] + 0.12 * sw, 1, 0.38, 0.04, 0.55 + 0.45 * night, (0.45 + 0.35 * night) * Math.max(1, c.d / 200));
      }
    }
    if (night > 0.12 && (c.moving || c.d < 250)) {
      const a = clamp((night - 0.12) * 1.6, 0, 1) * (c.moving ? 1 : 0.35);
      for (const p of Ls.heads) li = this.glowAt(li, M, p[0] + 0.05, p[1], p[2], 1, 0.95, 0.82, 0.95 * a, (c.moving ? 1.35 : 0.8) * far);
      for (const p of Ls.tails) li = this.glowAt(li, M, p[0] - 0.05, p[1], p[2], 1, 0.1, 0.06, 0.8 * a, 0.55 * far);
      // headlight beam on the ground in front of a moving vehicle
      if (slot && c.moving && Ls.heads.length && c.d < 900 && this.poolMax) {
        const hx = Ls.heads[0][0], span = Math.abs(Ls.heads[0][1]) * 2 + 1.2;
        this.lp.add(this.poolMax, M, "beam", hx - 0.3, 0, 13, span + 4.5, 1, 0.92, 0.78, 0.5 * a);
      }
    }
    return li;
  }

  /** moving bridge: flashing amber warning light on the drive bogie; at night the cab is lit */
  bridgeLights(cabM, bogieM, b, t, night, li, p) {
    const br = b.br, Q = [null, null, { modelMatrix: cabM }, { modelMatrix: bogieM }];
    if (!cabM || b.d > CFG.lightRange) return li;
    const far = Math.max(1, b.d / 300);
    if (br.moving) {
      const on = (t * 1.6 + br.seed * 0.001) % 1 < 0.5 ? 1 : 0.15;
      li = this.glowAt(li, Q[3].modelMatrix, 0.45, 1.75, 1.15, 1, 0.6, 0.06, on * (0.6 + 0.4 * night), (0.9 + 0.6 * night) * far);
    }
    if (night > 0.15) {
      const a = clamp((night - 0.15) * 1.5, 0, 1);
      li = this.glowAt(li, Q[2].modelMatrix, 1.2, 0, 3.15, 1, 0.9, 0.7, 0.85 * a, 1.6 * far); // cab floodlight
      if (p > 0.99) li = this.glowAt(li, Q[2].modelMatrix, 0.2, 1.65, 2.0, 1, 0.85, 0.6, 0.5 * a, 0.9 * far);
      // the cab floodlight's pool on the ground around the forward door / nose gear area
      if (p > 0.3 && b.d < 1200 && this.poolMax) this.lp.add(this.poolMax, Q[3].modelMatrix, "round", -3, 0, 18, 15, 1, 0.86, 0.62, 0.32 * a);
    }
    return li;
  }
}

function flightName(lv) {
  const m = lv?.ac?.meta || {};
  const cs = m.cs || m.fl || "";
  const type = m.type || "";
  return [cs, type && `(${type})`].filter(Boolean).join(" ") || "aircraft";
}

/** a view of the first n items of a pooled array (re-uses a cached array; no per-frame garbage) */
const views = new WeakMap();
function sliceView(arr, n) {
  let v = views.get(arr);
  if (!v) { v = []; views.set(arr, v); }
  v.length = n;
  for (let i = 0; i < n; i++) v[i] = arr[i];
  return v;
}


