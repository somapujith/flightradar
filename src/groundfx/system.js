// GroundFX: airside ground life for the airports built near the camera — pushback tugs under the
// nose of departing aircraft, turnaround services (baggage train + belt loader, fuel, catering
// high-loader, apron bus), follow-me cars on taxi-in and telescoping jet bridges at terminal stands.
// Everything is a pure function of sim time; rendering uses pooled Primitives whose modelMatrix
// is updated per frame (allocation-free in the hot loop), LOD'd by camera distance and capped.
import * as Cesium from "cesium";
import { kindDef, LIVERY } from "./vehicles.js";
import { Frame } from "./paths.js";
import { geomOf, ServiceVisit, TugVisit, FollowMeVisit, StaticVisit, WingWalkerVisit, MarshallerVisit } from "./routes.js";
import { glowTexture } from "../render/textures.js";
import { PropLibrary } from "./props.js";

const {
  Cartesian3, Matrix3, Matrix4, HeadingPitchRoll, Transforms, Ellipsoid, Color, Primitive, GeometryInstance,
  BoxGeometry, CylinderGeometry, PerInstanceColorAppearance, ColorGeometryInstanceAttribute, ShadowMode,
} = Cesium;

const D2R = Math.PI / 180, R2D = 180 / Math.PI, R_EARTH = 6371008.8;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const norm360 = a => ((a % 360) + 360) % 360;
const angDiff = (a, b) => ((b - a) % 360 + 540) % 360 - 180;

export const CFG = {
  maxVehicles: 120, maxSmall: 70, maxBridges: 40,
  bodyRange: 2300, personRange: 950, lightRange: 4200, bridgeRange: 2300,
  activeCamH: 7000, activeDist: 9500,
  createPerFrame: 4, z: 0.16, props: true,
};
const SMALL = new Set(["person", "marshaller", "cone"]);
const SERVICE_CATS = new Set(["narrow", "wide", "heavy", "regional", "turboprop", "bizjet"]);

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const standKey = s => `${Math.round(s.x)}_${Math.round(s.y)}`;

// ------------------------------------------------------------------ geometry -> Primitive
// Part transforms are baked into the vertices here (normals re-normalised and validated), and every
// instance keeps an identity modelMatrix, so Cesium keeps the geometry in local space and never has
// to re-derive normals; vertex compression (oct-encoding, which throws on bad normals and stops the
// whole render loop) is disabled. Degenerate parts are dropped instead of reaching the renderer.
const m3 = new Matrix3(), m3b = new Matrix3(), m4 = new Matrix4(), v3 = new Cartesian3(), n3 = new Cartesian3();
function bakedGeometry(p) {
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
    geom = CylinderGeometry.createGeometry(new CylinderGeometry({ length, topRadius: top, bottomRadius: radius, slices: 14, vertexFormat: vf }));
    if (axis === "y") Matrix3.fromRotationX(Math.PI / 2, m3);
    else if (axis === "x") Matrix3.fromRotationY(Math.PI / 2, m3);
    else Matrix3.clone(Matrix3.IDENTITY, m3);
    v3.x = cx; v3.y = cy; v3.z = cz;
  }
  if (!geom?.attributes?.position) return null;
  Matrix4.fromRotationTranslation(m3, v3, m4);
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
function partInstances(parts, id) {
  const out = [];
  for (const p of parts) {
    const geometry = bakedGeometry(p);
    if (!geometry) continue;
    const css = p[0] === "b" ? p[7] : p[6];
    let c = colorCache.get(css);
    if (!c) { c = Color.fromCssColorString(css) || Color.WHITE; colorCache.set(css, c); }
    out.push(new GeometryInstance({ geometry, id, modelMatrix: Matrix4.IDENTITY, attributes: { color: ColorGeometryInstanceAttribute.fromColor(c) } }));
  }
  return out;
}

let APPEARANCE = null;
function makePrimitive(parts, id) {
  APPEARANCE ||= new PerInstanceColorAppearance({ flat: false, translucent: false, closed: true });
  const p = new Primitive({
    geometryInstances: partInstances(parts, id), appearance: APPEARANCE, asynchronous: false, allowPicking: !!id,
    compressVertices: false, releaseGeometryInstances: true, shadows: ShadowMode.ENABLED, show: false,
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
  });
  p._gfx = true;
  return p;
}

/** true when every element of a 4x4 matrix is finite (never hand Cesium a NaN transform) */
function finiteM(m) { for (let i = 0; i < 16; i++) if (!Number.isFinite(m[i])) return false; return true; }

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
    this.bb = this.root.add(new Cesium.BillboardCollection({ scene: this.scene }));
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
    this.bCands = [];
    this.nB = 0;
    this.sortFn = (a, b) => a.d - b.d;
    this.stats = { airports: 0, turns: 0, visits: 0, vehicles: 0, bridges: 0, bridgesDocked: 0, slots: 0, ms: 0, lights: 0 };
    this.defs = {};
    this.off = {}; // sub-features switched off after an error
    this.scanErrors = 0;
    this.props = new PropLibrary();
    this.props.load().catch(() => {});
    // scratch (no allocations per frame)
    this._p = new Cartesian3(); this._hpr = new HeadingPitchRoll(); this._m = new Matrix4(); this._l = new Matrix4();
    this._t = new Cartesian3(); this._s = new Cartesian3(1, 1, 1); this._r3 = new Matrix3(); this._c = new Color();
    this._pose = { x: 0, y: 0, h: 0, moving: false, s: 0 };
    this._gs = {};
    this._cam = { x: 0, y: 0, h: 0 };
  }

  setEnabled(on) {
    this.enabled = on;
    this.root.show = on && !this.off.render;
    if (!on) this.releaseAll();
  }

  destroy() { this.scene.primitives.remove(this.root); }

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
      const ops = this.ctx.sim?.ops?.peek?.(icao);
      const layout = ops?.layout || sc.scene.layout;
      let rec = this.airports.get(icao);
      if (!rec || rec.layout !== layout) { rec = this.buildRecord(sc.ap, layout, ops); this.airports.set(icao, rec); }
      rec.ops = ops;
      rec.lastWanted = now;
    }
    for (const [icao, rec] of this.airports) if (!want.has(icao) && now - rec.lastWanted > 4000) this.airports.delete(icao);
  }

  buildRecord(ap, layout, ops) {
    const rec = {
      ap, icao: ap.icao, layout, ops, turns: new Map(), live: new Map(), standList: [], bridges: [], bridgeByKey: new Map(), busy: new Map(),
      cosLat: Math.cos(ap.lat * D2R), cam: { x: 0, y: 0, h: 0 }, lastWanted: 0,
    };
    const stands = ops?.stands?.length ? ops.stands : layout.stands || [];
    rec.standList = stands;
    const nominal = geomOf(this.ctx.fleet?.narrow, "narrow");
    const terms = (layout.buildings || []).filter(b => b.kind === "terminal" && b.pts?.length >= 3);
    if (nominal && terms.length) {
      for (const s of stands) {
        if (s.remote || s.hdg == null) continue;
        const br = this.planBridge(s, nominal, terms);
        if (br) { rec.bridges.push(br); rec.bridgeByKey.set(br.key, br); }
      }
    }
    return rec;
  }

  /** jet bridge for a stand if a terminal facade lies within reach of the forward-left door */
  planBridge(s, g, terms) {
    const F = new Frame(s.x, s.y, s.hdg);
    const cabC = -(g.r + 0.2 + 2.1);
    const Cx = F.px(g.doorA, cabC), Cy = F.py(g.doorA, cabC);
    let best = 60, bx = 0, by = 0;
    for (const b of terms) {
      const p = b.pts, n = p.length;
      for (let i = 0; i < n; i++) {
        const [x1, y1] = p[i], [x2, y2] = p[(i + 1) % n];
        const ex = x2 - x1, ey = y2 - y1, l2 = ex * ex + ey * ey;
        const u = l2 > 0 ? clamp(((Cx - x1) * ex + (Cy - y1) * ey) / l2, 0, 1) : 0;
        const qx = x1 + ex * u, qy = y1 + ey * u;
        const d = Math.hypot(Cx - qx, Cy - qy);
        if (d < best) { best = d; bx = qx; by = qy; }
      }
    }
    if (best >= 60) return null;
    const nx = (Cx - bx) / (best || 1), ny = (Cy - by) / (best || 1);
    const Rx = bx + nx * 3.4, Ry = by + ny * 3.4;
    const span = Math.hypot(Cx - Rx, Cy - Ry);
    if (span < 9 || span > 46) return null;
    // the rotunda must be ahead of / left of the aircraft (doors are on the left)
    const ra = (Rx - s.x) * F.fx + (Ry - s.y) * F.fy, rc = (Rx - s.x) * F.rx + (Ry - s.y) * F.ry;
    if (!(rc < -3 || ra > g.noseA + 2)) return null;
    const ux = (Cx - Rx) / span, uy = (Cy - Ry) / span;
    const restD = 2.35 + 1.8 + span * 0.42;
    return {
      key: standKey(s), stand: s, Rx, Ry, ux, uy, span,
      restX: Rx + ux * restD, restY: Ry + uy * restD, restH: F.h(90), zr: 3.6,
      Lo: Math.max(3, span * 0.46), occ: [], k: 0, seed: hash(standKey(s)) % 1000,
    };
  }

  // ---------------------------------------------------------------- scanning (1 Hz)
  scan(now) {
    this.activeAirports(now);
    const sim = this.ctx.sim;
    const t = now / 1000;
    const id = ++this.scanId;
    for (const rec of this.airports.values()) for (const br of rec.bridges) br.occ.length = 0;
    if (sim?.flights && this.airports.size) {
      for (const f of sim.flights.values()) {
        const o = this.airports.get(f.origin?.icao);
        if (o && f.standOut && f.groundOut && t < f.tPush + 400) this.touchTurn(o, f, "d", t, id);
        const d = this.airports.get(f.dest?.icao);
        if (d && f.groundIn && f.standIn && t > f.tParked - 200 && t < f.tDone) this.touchTurn(d, f, "a", t, id);
      }
    }
    if (this.airports.size) this.scanLive(t, id);
    let turns = 0, visits = 0;
    for (const rec of this.airports.values()) {
      for (const [k, tr] of rec.turns) {
        if (tr.seen !== id || t > tr.tEnd + 5) { rec.turns.delete(k); continue; }
        turns++; visits += tr.visits.length;
        const br = rec.bridgeByKey.get(tr.standKey);
        if (br && tr.geom) br.occ.push(tr);
      }
      // stale busy windows
      if (rec.busy.size > 400) rec.busy.clear();
    }
    this.stats.turns = turns; this.stats.visits = visits; this.stats.airports = this.airports.size;
  }

  /** live (ADS-B) aircraft sitting still at a stand get an arrival-style turnaround */
  scanLive(t, id) {
    const entries = this.ctx.layer?.entries;
    if (!entries) return;
    for (const e of entries.values()) {
      const ac = e.ac;
      if (!ac || ac.kind === "sim" || !e.gnd || !(e.gs < 1.2) || !Number.isFinite(e.lat)) continue;
      for (const rec of this.airports.values()) {
        const x = (e.lon - rec.ap.lon) * D2R * R_EARTH * rec.cosLat, y = (e.lat - rec.ap.lat) * D2R * R_EARTH;
        if (Math.abs(x) > 6000 || Math.abs(y) > 6000) continue;
        const key = `live${ac.id}`;
        let lv = rec.live.get(key);
        if (lv && Math.hypot(lv.x - x, lv.y - y) > 6) { rec.live.delete(key); rec.turns.delete(key + "a"); lv = null; }
        if (!lv) {
          // only aircraft parked on (or very near) a stand
          let best = 18, st = null;
          for (const s of rec.standList) { const d = Math.hypot(s.x - x, s.y - y); if (d < best) { best = d; st = s; } }
          if (!st) break;
          lv = { x, y, t0: t, f: null, stand: { x, y, hdg: e.hdg, key: standKey(st) } };
          lv.f = { id: key, category: ac.category, tParked: t, tDone: t + 3000, groundIn: null, live: true };
          rec.live.set(key, lv);
        }
        lv.seen = id;
        this.touchTurn(rec, lv.f, "a", t, id, lv.stand);
        break;
      }
    }
    for (const rec of this.airports.values()) for (const [k, lv] of rec.live) if (lv.seen !== id) rec.live.delete(k);
  }

  touchTurn(rec, f, side, t, id, standOverride) {
    const key = f.id + side;
    let tr = rec.turns.get(key);
    const stand = standOverride || (side === "d" ? f.standOut : f.standIn);
    if (tr && tr.stand !== stand) { rec.turns.delete(key); tr = null; }
    if (!tr) {
      // one malformed flight must never break the scan: fall back to an empty turn (no vehicles)
      try { tr = this.makeTurn(rec, f, side, stand, t); } catch (e) {
        if (!this.warnedTurn) { this.warnedTurn = true; console.warn("[groundfx] turnaround skipped for", f?.id, String(e?.stack || e)); }
        tr = { id: key, f, side, stand, standKey: "", geom: null, visits: [], tEnd: t + 600, seen: 0 };
      }
      rec.turns.set(key, tr);
    }
    tr.seen = id;
  }

  makeTurn(rec, f, side, stand, t) {
    if (!stand || !Number.isFinite(stand.x) || !Number.isFinite(stand.y) || !Number.isFinite(stand.hdg)) {
      return { id: f.id + side, f, side, stand, standKey: "", geom: null, visits: [], tEnd: t + 600, seen: 0 };
    }
    const sk = stand.key || standKey(stand);
    const cat = f.category;
    const meta = this.ctx.fleet?.[cat];
    const g = SERVICE_CATS.has(cat) ? geomOf(meta, cat) : null;
    const tr = { id: f.id + side, f, side, stand, standKey: sk, geom: g, visits: [], tEnd: 0, seen: 0 };
    if (!g) { tr.tEnd = side === "d" ? f.tPush : f.tDone; return tr; }
    const F = new Frame(stand.x, stand.y, stand.hdg);
    tr.F = F;
    const rnd = rng(hash(tr.id));
    const bridged = rec.bridgeByKey.has(sk);
    const lv = n => Math.floor(rnd() * n);
    const busy = rec.busy.get(sk) || {};
    rec.busy.set(sk, busy);
    const livOf = kind => lv(LIVERY[kind === "train" ? "tractor" : kind]?.length || 1);
    // plan a group of visits sharing one stand "lane" (e.g. belt loader + baggage train), shifted
    // later if an earlier turn at this stand still occupies it
    const plan = (lane, specs) => {
      const jit = (rnd() - 0.5) * 80;
      const build = shift => specs.map(([kind, tA, tL, m]) => new ServiceVisit(`${tr.id}${kind}`, kind, F, g, m || 1, tA + jit + shift, tL + jit * 0.4, livOf(kind)));
      let vs = build(0);
      const t0 = Math.min(...vs.map(v => v.t0));
      const b = busy[lane] ?? -Infinity;
      if (t0 < b + 5) vs = build(b + 5 - t0);
      if (vs.some(v => v.tLeave - v.tArrive < 120)) return null;
      busy[lane] = Math.max(...vs.map(v => v.t1));
      tr.visits.push(...vs);
      return vs;
    };
    const crew = (v, pts) => { if (v) for (const [a, c, rel, kind] of pts) tr.visits.push(new StaticVisit(`${tr.id}cr${a | 0}${c | 0}`, kind || "person", F, a, c, rel, v.tArrive + 6, v.tLeave - 4, lv(3))); };
    // safety cones at the nose and under both wingtips while the aircraft is parked
    const cones = (t0, t1) => {
      if (t1 - t0 < 60) return;
      for (const [a, c] of [[g.noseA + 1.6, 0], [g.tipA - 0.4, g.tipC - 0.8], [g.tipA - 0.4, -(g.tipC - 0.8)]]) {
        tr.visits.push(new StaticVisit(`${tr.id}cn${Math.round(c)}`, "cone", F, a, c, 0, t0, t1, 0));
      }
    };
    const small = cat === "bizjet";
    if (side === "d") {
      if (f.groundOut?.n > 2) {
        try { tr.visits.push(new TugVisit(`${tr.id}tug`, f, F, g, lv(LIVERY.tug.length), this._gs)); } catch { /* malformed path */ }
      }
      const tp = f.tPush;
      const fu = plan("fuel", [["fuel", tp - 1500, tp - 640]]);
      crew(fu?.[0], [[Math.max(g.wingRootA + 6.5, g.holdA - 1) - 6, g.fuelC - 2.4, -60]]);
      if (!small) {
        plan("catering", [["catering", tp - 1780, tp - 930]]);
        const bag = plan("bag", [["belt", tp - 1380, tp - 400], ["train", tp - 1330, tp - 470]]);
        crew(bag?.[0], [[g.holdA - 5.2, g.r + 6.6, -100], [g.holdA - 1.5, g.trainC - 1.9, 150]]);
      }
      if (!bridged && !small) {
        const bus = plan("bus", [["bus", tp - 1150, tp - 560, -1]]);
        crew(bus?.[0], [[g.doorA + 1.5, -(g.r + 3.5), -90]]);
      }
      cones(f.tPush - 1e5, f.tPush - 200);
      tr.visits.push(new WingWalkerVisit(`${tr.id}ww1`, f, g, 1, lv(3)), new WingWalkerVisit(`${tr.id}ww2`, f, g, -1, lv(3)));
    } else {
      const tP = f.tParked, tD = f.tDone;
      if (rnd() < 0.42 && f.groundIn?.dur > 90) {
        try { tr.visits.push(new FollowMeVisit(`${tr.id}fm`, f, F, g, rnd, this._gs)); } catch { /* malformed path */ }
      }
      if (!f.live) tr.visits.push(new MarshallerVisit(`${tr.id}msh`, f, F, g));
      cones(tP + 45, tD - 60);
      if (!small) {
        const bag = plan("bag", [["belt", tP + 90, Math.min(tP + 780, tD - 100)], ["train", tP + 120, Math.min(tP + 720, tD - 140)]]);
        crew(bag?.[0], [[g.holdA - 5.2, g.r + 6.6, -100], [g.holdA - 1.5, g.trainC - 1.9, 150]]);
        plan("catering", [["catering", tP + 300, Math.min(tP + 1050, tD - 140)]]);
        if (!bridged) {
          const bus = plan("bus", [["bus", tP + 35, Math.min(tP + 420, tD - 100), -1]]);
          crew(bus?.[0], [[g.doorA + 1.5, -(g.r + 3.5), -90]]);
        }
      }
    }
    let te = side === "d" ? f.tPush : f.tDone;
    for (const v of tr.visits) { te = Math.max(te, v.t1); v.tr = tr; }
    tr.tEnd = f.live ? Infinity : te;
    return tr;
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
    const L = LIVERY[kind] || ["#ffffff"];
    const body = L[livery % L.length];
    const accent = kind === "cart" ? body : kind === "fuel" ? "#c8302a" : kind === "catering" ? "#2a6fd6" : body;
    const def = kindDef(kind, body, accent, this.stats.slots);
    const slot = { kind, livery, def, prims: [], M: new Matrix4(), frame: 0, key: null, last: { x: NaN, y: NaN, h: NaN, z: NaN, lift: NaN }, model: null };
    const prop = CFG.props ? this.props.modelFor(kind) : null;
    // pick id: clicking a vehicle shows what it is doing (see describe())
    slot.pickId = { type: "groundfx", slot };
    const procedural = () => { slot.def = def; for (const parts of def.groups) slot.prims.push(this.root.add(makePrimitive(parts, slot.pickId))); };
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
    for (const slot of this.assigned.values()) this.release(slot);
    this.assigned.clear();
    for (let i = 0; i < this.lightsUsed; i++) this.lights[i].show = false;
    this.lightsUsed = 0;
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
        if (++this.scanErrors > 20) { this.airports.clear(); this.fail("scan", e); this.lastScan = Infinity; }
      }
    }
    this.frame++;
    this.created = 0;
    const t = now / 1000;
    const night = this.ctx.env?.night ?? 0;
    const cam = this.scene.camera.positionCartographic;
    const camLat = cam.latitude * R2D, camLon = cam.longitude * R2D, camH = cam.height;
    this.nCand = 0; this.nB = 0;
    if (this.airports.size && camH < CFG.activeCamH + 2000) {
      for (const rec of this.airports.values()) {
        const c = rec.cam;
        c.x = (camLon - rec.ap.lon) * D2R * R_EARTH * rec.cosLat; c.y = (camLat - rec.ap.lat) * D2R * R_EARTH; c.h = camH;
        if (!this.off.vehicles) {
          try {
            for (const tr of rec.turns.values()) {
              if (!tr.visits.length) continue;
              for (const v of tr.visits) if (t >= v.t0 && t <= v.t1) this.evalVisit(rec, tr, v, t);
            }
          } catch (e) { this.fail("vehicles", e); }
        }
        if (!this.off.bridges) {
          for (const br of rec.bridges) {
            const dx = br.Rx - c.x, dy = br.Ry - c.y;
            const d = Math.sqrt(dx * dx + dy * dy + camH * camH);
            if (d > CFG.bridgeRange) continue;
            const b = this.bCands[this.nB] || (this.bCands[this.nB] = { br: null, rec: null, d: 0 });
            b.br = br; b.rec = rec; b.d = d; this.nB++;
          }
        }
      }
    }
    const frame = this.frame;
    let li = 0;
    if (!this.off.vehicles) { try { li = this.drawVehicles(t, night, frame); } catch (e) { this.fail("vehicles", e); } }
    if (!this.off.bridges) { try { this.drawBridges(t, frame); } catch (e) { this.fail("bridges", e); } }
    // release slots not used this frame
    for (const [key, slot] of this.assigned) if (slot.frame !== frame) { this.release(slot); this.assigned.delete(key); }
    for (let i = li; i < this.lightsUsed; i++) this.lights[i].show = false;
    this.lightsUsed = li;
    this.stats.lights = li;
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
      // separate budgets: crew + cones never crowd out the vehicles
      if (SMALL.has(c.kind)) { if (++nSmall > CFG.maxSmall) continue; }
      else if (++nBig > CFG.maxVehicles) continue;
      let slot = null;
      if (c.d <= (c.kind === "person" || c.kind === "marshaller" || c.kind === "cone" ? CFG.personRange : CFG.bodyRange)) {
        slot = this.assigned.get(c.key);
        if (!slot || slot.kind !== c.kind) {
          if (slot) { this.release(slot); this.assigned.delete(c.key); }
          slot = this.acquire(c.kind, c.livery);
          if (slot) { slot.key = c.key; this.assigned.set(c.key, slot); }
        }
      }
      let M = this._m;
      if (slot) {
        slot.frame = frame;
        slot.visit = c.visit; slot.rec = c.rec;
        if (!this.placeVehicle(slot, c)) continue;
        M = slot.M;
      } else if (!finiteM(this.vehicleMatrix(c.rec, c, this._m))) continue;
      li = this.vehicleLights(slot, c, t, night, li, M);
    }
    this.stats.vehicles = Math.min(nBig, CFG.maxVehicles); this.stats.crew = Math.min(nSmall, CFG.maxSmall);
    return li;
  }

  drawBridges(t, frame) {
    const bv = sliceView(this.bCands, this.nB);
    bv.sort(this.sortFn);
    const nb = Math.min(this.nB, CFG.maxBridges);
    let docked = 0;
    for (let i = 0; i < nb; i++) {
      const b = bv[i];
      const key = b.br.key;
      let slot = this.assigned.get(key);
      if (!slot) { slot = this.acquire("bridge", 0); if (slot) { slot.key = key; this.assigned.set(key, slot); } }
      if (!slot) continue;
      slot.frame = frame;
      slot.bridge = b.br; slot.rec = b.rec;
      if (this.placeBridge(slot, b.rec, b.br, t)) docked++;
    }
    this.stats.bridges = nb; this.stats.bridgesDocked = docked;
  }

  /** push render candidates for one visit (leader + trailers) */
  evalVisit(rec, tr, v, t) {
    const pose = this._pose;
    let x, y, h, moving = false, lift = 0, s = 0;
    const path = this.visitPose(tr, v, t, pose);
    if (!path) return;
    x = pose.x; y = pose.y; h = pose.h; moving = pose.moving; s = pose.s;
    if (v.liftH) lift = v.lift(t);
    const c = rec.cam;
    this.curVisit = v;
    this.pushCand(rec, v.keys[0], v.body, v.livery, x, y, h, moving, lift, c);
    if (v.trailers && path.atS) {
      for (let i = 1; i <= v.trailers; i++) {
        const si = s - v.gap * i;
        if (si < 0.5) break;
        path.atS(si, pose);
        this.pushCand(rec, v.keys[i], "cart", (v.livery + i) % 3, pose.x, pose.y, pose.h, moving, 0, c);
      }
    }
  }

  pushCand(rec, key, kind, livery, x, y, h, moving, lift, c) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(h) || !Number.isFinite(lift)) return;
    const dx = x - c.x, dy = y - c.y;
    const d = Math.sqrt(dx * dx + dy * dy + c.h * c.h);
    if (d > (SMALL.has(kind) ? CFG.personRange : CFG.lightRange)) return;
    let o = this.cands[this.nCand];
    if (!o) o = this.cands[this.nCand] = { key: "", kind: "", livery: 0, x: 0, y: 0, h: 0, moving: false, lift: 0, d: 0, rec: null };
    o.visit = this.curVisit; o.key = key; o.kind = kind; o.livery = livery; o.x = x; o.y = y; o.h = h; o.moving = moving; o.lift = lift; o.d = d; o.rec = rec;
    this.nCand++;
  }

  /** pose of a visit's leader at time t; returns the path to sample trailers on (or true) */
  visitPose(tr, v, t, out) {
    if (v instanceof ServiceVisit) { v.path.at(t - v.t0, out); return v.path; }
    if (v instanceof TugVisit) {
      if (t < v.tAttach0) { v.pre.at(t - v.pre0, out); return v.pre; }
      if (t <= v.tAttach1) {
        const f = v.f;
        if (t < f.tPush) { out.x = v.F.px(v.aTug, 0); out.y = v.F.py(v.aTug, 0); out.h = v.F.h(180); out.moving = false; out.s = 0; return true; }
        const gs = this._gs;
        f.groundOut.sample(t - f.tPush, gs);
        const hr = gs.hdg * D2R;
        out.x = gs.x + Math.sin(hr) * v.aTug; out.y = gs.y + Math.cos(hr) * v.aTug; out.h = norm360(gs.hdg + 180);
        out.moving = gs.gs > 0.05; out.s = 0;
        return true;
      }
      v.post.at(t - v.tAttach1, out);
      return v.post;
    }
    if (v instanceof StaticVisit || v instanceof MarshallerVisit) { out.x = v.x; out.y = v.y; out.h = v.h; out.moving = false; out.s = 0; return true; }
    if (v instanceof WingWalkerVisit) {
      const f = v.f, gs = this._gs;
      const tt = t < f.tPush ? 0 : Math.min(t, v.tEndPush) - f.tPush;
      f.groundOut.sample(tt, gs);
      const hr = gs.hdg * D2R, fx = Math.sin(hr), fy = Math.cos(hr);
      out.x = gs.x + fx * v.a + fy * v.c; out.y = gs.y + fy * v.a - fx * v.c;
      out.h = t > v.tEndPush ? norm360(gs.hdg + (v.c > 0 ? -90 : 90)) : norm360(gs.hdg + 180);
      out.moving = t >= f.tPush && t <= v.tEndPush; out.s = 0;
      return true;
    }
    if (v instanceof FollowMeVisit) {
      const f = v.f;
      if (t < v.tPeel) {
        const gs = this._gs;
        f.groundIn.sample(t - f.tRoll + v.lead, gs);
        out.x = gs.x; out.y = gs.y; out.h = gs.hdg; out.moving = true; out.s = 0;
        return true;
      }
      v.post.at(t - v.tPeel, out);
      return v.post;
    }
    return null;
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

  // ---------------------------------------------------------------- picking
  /** human-readable status for a picked vehicle / bridge */
  describe(slot, now = Date.now()) {
    const t = now / 1000;
    const mins = s => (s < 90 ? `${Math.max(0, Math.round(s))} s` : `${Math.round(s / 60)} min`);
    if (slot.bridge) {
      const br = slot.bridge, k = this.bridgeDock(br, t), tr = br.cur;
      const st = br.stand?.ref ? `stand ${br.stand.ref}` : "terminal stand";
      return k > 0.01 && tr ? `Jet bridge · ${st} · ${k > 0.99 ? "docked to" : "moving to"} ${flightName(tr.f)}` : `Jet bridge · ${st} · parked`;
    }
    const v = slot.visit, tr = v?.tr;
    if (!v) return null;
    const who = tr ? flightName(tr.f) : "aircraft";
    const stand = tr?.stand?.ref ? ` · stand ${tr.stand.ref}` : "";
    const phase = (arrive, leave, doing) => t < arrive ? `on the way to ${who}` : t < leave ? `${doing} ${who} · ${mins(leave - t)} left` : "returning to base";
    switch (v.kind) {
      case "tug": return `Pushback tug${stand} · ${t < v.tAttach0 ? `waiting at the nose of ${who}` : t <= v.tAttach1 ? `pushing back ${who}` : "returning to base"}`;
      case "fuel": return `Fuel truck${stand} · ${phase(v.tArrive, v.tLeave, "refuelling")}`;
      case "catering": return `Catering high-loader${stand} · ${phase(v.tArrive, v.tLeave, "catering")}`;
      case "belt": return `Belt loader${stand} · ${phase(v.tArrive, v.tLeave, tr?.side === "a" ? "unloading bags from" : "loading bags into")}`;
      case "train": return `Baggage tractor + carts${stand} · ${phase(v.tArrive, v.tLeave, "serving")}`;
      case "bus": return `Apron bus${stand} · ${phase(v.tArrive, v.tLeave, tr?.side === "a" ? "collecting passengers from" : "boarding")}`;
      case "car": return `Follow-me car · ${t < v.tPeel ? `leading ${who} to its stand` : "heading back"}`;
      case "marshaller": return `Marshaller${stand} · guiding ${who} onto the stand`;
      case "cone": return `Safety cone${stand} · ${who}`;
      case "person": return v.f ? `Wing walker · ${who} pushback` : `Ramp agent${stand} · ${who}`;
    }
    return null;
  }

  // ---------------------------------------------------------------- jet bridges
  bridgeDock(br, t) {
    let k = 0, best = null;
    for (const tr of br.occ) {
      const f = tr.f;
      let kk = 0;
      if (tr.side === "d") kk = t < f.tPush - 160 ? 1 : clamp((f.tPush - 95 - t) / 65, 0, 1);
      else kk = t >= f.tParked ? clamp((t - f.tParked - 12) / 60, 0, 1) : 0;
      if (kk > k) { k = kk; best = tr; }
    }
    return k > 0 ? (br.cur = best, k * k * (3 - 2 * k)) : 0;
  }

  placeBridge(slot, rec, br, t) {
    const k = this.bridgeDock(br, t);
    let cx = br.restX, cy = br.restY, ch = br.restH, zc = br.zr;
    if (k > 0) {
      const tr = br.cur, g = tr.geom, F = tr.F;
      const cabC = -(g.r + 0.2 + 2.1);
      const dx = F.px(g.doorA, cabC), dy = F.py(g.doorA, cabC);
      cx = br.restX + (dx - br.restX) * k; cy = br.restY + (dy - br.restY) * k;
      ch = norm360(br.restH + angDiff(br.restH, F.h(90)) * k);
      zc = br.zr + (g.doorZ - 0.05 - br.zr) * k;
    }
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(ch) || !Number.isFinite(zc)) { this.hideSlot(slot); return false; }
    const L = slot.last;
    if (L.x === cx && L.y === cy && L.h === ch) { for (const p of slot.prims) p.show = true; return k > 0.99; }
    L.x = cx; L.y = cy; L.h = ch;
    const P = slot.prims;
    const vx = cx - br.Rx, vy = cy - br.Ry, dist = Math.hypot(vx, vy) || 1;
    const ux = vx / dist, uy = vy / dist;
    const hdg = Math.atan2(ux, uy) * R2D;
    const pitch = Math.atan2(zc - br.zr, dist) * R2D;
    // rotunda (static)
    if (!slot.rotundaFor || slot.rotundaFor !== br) {
      this.frameAt(rec, br.Rx, br.Ry, 0, 0, 0, P[0].modelMatrix);
      slot.rotundaFor = br;
    }
    const span = dist - 2.35;
    const Lo = clamp(br.Lo, 3, Math.max(3, span - 2));
    const o0 = 1.2;
    // outer tunnel
    this.frameAt(rec, br.Rx + ux * o0, br.Ry + uy * o0, br.zr + Math.tan(pitch * D2R) * o0, hdg, pitch, this._m);
    this._s.x = Lo + 1.2; this._s.y = 1; this._s.z = 1;
    Matrix4.multiplyByScale(this._m, this._s, P[1].modelMatrix);
    // inner tunnel: from inside the outer one to the cab centre
    const iStart = o0 + Lo - 0.6;
    const Li = Math.max(1, dist - iStart);
    this.frameAt(rec, br.Rx + ux * iStart, br.Ry + uy * iStart, br.zr + Math.tan(pitch * D2R) * iStart, hdg, pitch, this._m);
    this._s.x = Li; Matrix4.multiplyByScale(this._m, this._s, P[2].modelMatrix);
    // cab
    this.frameAt(rec, cx, cy, zc, ch, 0, P[3].modelMatrix);
    // drive column + bogie under the inner tunnel
    const q = Math.max(iStart + 1, dist - 4.6);
    const zq = br.zr + Math.tan(pitch * D2R) * q;
    this.frameAt(rec, br.Rx + ux * q, br.Ry + uy * q, 0.12, hdg, 0, this._m);
    this._s.x = 1; this._s.y = 1; this._s.z = Math.max(0.5, zq - 0.12);
    Matrix4.multiplyByScale(this._m, this._s, P[4].modelMatrix);
    this._s.z = 1;
    for (const p of P) if (!finiteM(p.modelMatrix)) { this.hideSlot(slot); L.x = NaN; return false; }
    for (const p of P) p.show = true;
    return k > 0.99;
  }

  frameAt(rec, x, y, z, hdg, pitch, out) {
    const ap = rec.ap;
    const lat = ap.lat + (y / R_EARTH) * R2D, lon = ap.lon + (x / (R_EARTH * rec.cosLat)) * R2D;
    Cartesian3.fromDegrees(lon, lat, z, Ellipsoid.WGS84, this._p);
    this._hpr.heading = (hdg - 90) * D2R; this._hpr.pitch = pitch * D2R; this._hpr.roll = 0;
    return Transforms.headingPitchRollToFixedFrame(this._p, this._hpr, Ellipsoid.WGS84, undefined, out);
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

  vehicleLights(slot, c, t, night, li, M) {
    const def = slot?.def || (this.defs[c.kind] ||= kindDef(c.kind, "#fff", "#fff"));
    const Ls = def?.lights;
    if (!Ls) return li;
    const far = Math.max(1, c.d / 320);
    const col = this._c;
    // amber rotating beacons: brightness peaks when the rotating reflector faces the camera
    if (Ls.beacons.length) {
      const az = Math.atan2(c.rec.cam.x - c.x, c.rec.cam.y - c.y) - c.h * D2R;
      const seed = (c.key.length * 1.7 + c.x * 0.013) % 6.283;
      for (let j = 0; j < Ls.beacons.length; j++) {
        const rot = t * 7.6 + seed + j * Math.PI;
        const s = Math.max(0, Math.cos(rot - az)) ** 6;
        const b = this.light(li++);
        const p = Ls.beacons[j];
        this._t.x = p[0]; this._t.y = p[1]; this._t.z = p[2] + 0.12;
        Matrix4.multiplyByPoint(M, this._t, this._p);
        b.position = this._p;
        col.red = 1; col.green = 0.62 + 0.1 * s; col.blue = 0.08;
        col.alpha = clamp((0.2 + 0.8 * s) * (0.5 + 0.5 * night), 0, 1);
        b.color = col;
        b.scale = (0.5 + 1.3 * s) * (0.75 + 0.75 * night) * far;
        b.show = true;
      }
    }
    if (Ls.wands) {
      // "come ahead" signal: both wands swing up and back toward the head
      const sw = Math.sin(t * 3.4);
      for (let j = 0; j < Ls.wands.length; j++) {
        const b = this.light(li++);
        const p = Ls.wands[j];
        this._t.x = p[0] - 0.18 * sw; this._t.y = p[1] * (0.75 + 0.25 * sw); this._t.z = p[2] + 0.12 * sw;
        Matrix4.multiplyByPoint(M, this._t, this._p);
        b.position = this._p;
        col.red = 1; col.green = 0.38; col.blue = 0.04; col.alpha = 0.55 + 0.45 * night;
        b.color = col; b.scale = (0.45 + 0.35 * night) * Math.max(1, c.d / 200); b.show = true;
      }
    }
    if (night > 0.12) {
      const a = clamp((night - 0.12) * 1.6, 0, 1);
      for (let j = 0; j < Ls.heads.length; j++) {
        const b = this.light(li++);
        const p = Ls.heads[j];
        this._t.x = p[0] + 0.05; this._t.y = p[1]; this._t.z = p[2];
        Matrix4.multiplyByPoint(M, this._t, this._p);
        b.position = this._p;
        col.red = 1; col.green = 0.95; col.blue = 0.82; col.alpha = 0.95 * a;
        b.color = col; b.scale = 1.25 * far; b.show = true;
      }
      for (let j = 0; j < Ls.tails.length; j++) {
        const b = this.light(li++);
        const p = Ls.tails[j];
        this._t.x = p[0] - 0.05; this._t.y = p[1]; this._t.z = p[2];
        Matrix4.multiplyByPoint(M, this._t, this._p);
        b.position = this._p;
        col.red = 1; col.green = 0.1; col.blue = 0.06; col.alpha = 0.8 * a;
        b.color = col; b.scale = 0.55 * far; b.show = true;
      }
    }
    return li;
  }
}

function flightName(f) {
  if (!f) return "aircraft";
  const m = f.meta || {};
  const cs = m.cs || m.fl || (f.live ? String(f.id).replace(/^live/, "") : "");
  const type = m.type || f.type || "";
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
