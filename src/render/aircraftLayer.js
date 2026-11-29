// Renders every aircraft: altitude-coloured icons worldwide, full 3D models with working
// lights (nav, strobes, beacons, landing/taxi/logo) for the nearest traffic, labels,
// plus the selected aircraft's flown trail and planned route.
import * as Cesium from "cesium";
import { D2R, clamp, hashStr } from "../core/geo.js";
import { CATEGORY_INFO, liveryOf } from "../data/aircraftTypes.js";
import { aircraftIcon, glowTexture, flareTexture, ringTexture } from "./textures.js";

const { Cartesian3, Color, Matrix4, HeadingPitchRoll, Transforms, NearFarScalar, Ellipsoid } = Cesium;
const MODEL_RANGE = 70000;
const MAX_MODELS = 70;
const LIGHT_RANGE = 45000;
const MAX_PER_TYPE = 40;

const ALT_STOPS = [
  [0, [1.0, 0.36, 0.22]], [1500, [1.0, 0.55, 0.16]], [5000, [1.0, 0.8, 0.2]], [10000, [0.72, 0.93, 0.3]],
  [18000, [0.25, 0.9, 0.62]], [26000, [0.2, 0.78, 1.0]], [34000, [0.42, 0.55, 1.0]], [42000, [0.72, 0.45, 1.0]],
];
const altColorCache = new Map();
export function altitudeColor(ft, gnd) {
  if (gnd) return altColorCache.get("g") || altColorCache.set("g", new Color(0.78, 0.8, 0.84, 1)).get("g");
  const k = Math.round(clamp(ft, 0, 45000) / 500);
  let c = altColorCache.get(k);
  if (c) return c;
  const f = k * 500;
  let i = 0;
  while (i < ALT_STOPS.length - 2 && f > ALT_STOPS[i + 1][0]) i++;
  const [a, ca] = ALT_STOPS[i], [b, cb] = ALT_STOPS[i + 1];
  const t = clamp((f - a) / (b - a), 0, 1);
  c = new Color(ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t, ca[2] + (cb[2] - ca[2]) * t, 1);
  altColorCache.set(k, c);
  return c;
}
export const ALT_LEGEND = ALT_STOPS;

const SHADER = `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
  float part = fsInput.attributes.texCoord_0.x;
  float z = fsInput.attributes.texCoord_0.y;
  vec2 yx = fsInput.attributes.texCoord_1;
  if (abs(part - 1.0) < 0.5) {
    material.diffuse = u_tail;
    material.emissive += u_tail * u_logo * 0.35;
  } else if (abs(part - 4.0) < 0.5) {
    material.diffuse = u_accent;
  } else if (abs(part - 5.0) < 0.5) {
    material.diffuse = vec3(0.015, 0.02, 0.03);
    material.specular = vec3(0.75);
    material.roughness = 0.06;
    material.emissive = vec3(0.04, 0.09, 0.07) * u_night;
  } else if (part < 0.5) {
    float inBand = step(u_win.x, z) * step(z, u_win.y) * step(abs(yx.x - u_win.z), u_win.w) * step(u_winX, abs(yx.y));
    float pitch = 0.53;
    float f = fract(z / pitch);
    float w = inBand * step(0.3, f) * step(f, 0.72);
    if (w > 0.5) {
      material.diffuse = vec3(0.025, 0.03, 0.045);
      material.specular = vec3(0.4);
      material.emissive = vec3(1.0, 0.8, 0.52) * u_night * 0.85;
    }
  }
}`;

export class AircraftLayer {
  constructor(viewer, fleet) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.fleet = fleet;
    const P = this.scene.primitives;
    this.trailPrim = null;
    this.routeLines = P.add(new Cesium.PolylineCollection());
    this.icons = P.add(new Cesium.BillboardCollection());
    this.lightsBB = P.add(new Cesium.BillboardCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
    this.labels = P.add(new Cesium.LabelCollection());
    this.ring = this.icons.add({ image: ringTexture(), show: false, scale: 0.55, color: Color.fromCssColorString("#5ee7ff"), disableDepthTestDistance: 2e6 });
    this.entries = new Map();
    this.frame = 0;
    this.free = {};
    this.creating = {};
    this.total = {};
    this.lightPool = [];
    this.selectedId = null;
    this.hoverId = null;
    this.showLabels = true;
    this.night = 0;
    this.st = {};
    this.stats = { icons: 0, models: 0 };
    this.mpp = 1;
    this.glow = glowTexture();
    this.flare = flareTexture();
    this._m = new Matrix4();
    this._hpr = new HeadingPitchRoll();
    this._p = new Cartesian3();
    this._v = new Cartesian3();
    this._n = new Cartesian3();
  }

  // ------------------------------------------------------------------ models
  acquireModel(type) {
    const free = (this.free[type] ||= []);
    if (free.length) return free.pop();
    if ((this.creating[type] || 0) < 3 && (this.total[type] || 0) < MAX_PER_TYPE) this.createModel(type);
    return null;
  }

  async createModel(type) {
    this.creating[type] = (this.creating[type] || 0) + 1;
    this.total[type] = (this.total[type] || 0) + 1;
    const meta = this.fleet[type];
    const shader = new Cesium.CustomShader({
      uniforms: {
        u_tail: { type: Cesium.UniformType.VEC3, value: new Cartesian3(0.8, 0.1, 0.1) },
        u_accent: { type: Cesium.UniformType.VEC3, value: new Cartesian3(0.5, 0.5, 0.5) },
        u_night: { type: Cesium.UniformType.FLOAT, value: 0 },
        u_logo: { type: Cesium.UniformType.FLOAT, value: 0 },
        u_win: { type: Cesium.UniformType.VEC4, value: new Cesium.Cartesian4(meta.cabin[0], meta.cabin[1], meta.cabin[2], meta.cabin[3]) },
        u_winX: { type: Cesium.UniformType.FLOAT, value: meta.cabin[4] },
      },
      lightingModel: Cesium.LightingModel.PBR,
      fragmentShaderText: SHADER,
    });
    try {
      const m = await Cesium.Model.fromGltfAsync({
        url: `/models/${type}.glb`, customShader: shader, show: false, minimumPixelSize: 0,
        shadows: Cesium.ShadowMode.ENABLED, incrementallyLoadTextures: false,
      });
      m._shader = shader;
      m._type = type;
      this.scene.primitives.add(m);
      m.readyEvent.addEventListener(() => {
        m.activeAnimations.addAll({ loop: Cesium.ModelAnimationLoop.REPEAT });
        m._gear = m.getNode("gear");
        this.creating[type]--;
        (this.free[type] ||= []).push(m);
      });
    } catch (e) {
      console.error("model load failed", type, e);
      this.creating[type]--;
    }
  }

  releaseModel(e) {
    if (!e.model) return;
    e.model.show = false;
    e.model.silhouetteSize = 0;
    (this.free[e.model._type] ||= []).push(e.model);
    e.model = null;
  }

  // ------------------------------------------------------------------ update
  update(now, sources) {
    const scene = this.scene, cam = scene.camera;
    const camPos = cam.positionWC;
    const camH = cam.positionCartographic.height;
    const frame = ++this.frame;
    const st = this.st;
    const near = [], labelCands = [];
    const labelRange2 = clamp(camH * 2.2, 40000, 700000) ** 2;
    const fovy = cam.frustum.fovy || 1;
    this.mpp = 2 * Math.tan(fovy / 2) / Math.max(300, scene.canvas.clientHeight);
    let n = 0;
    for (const src of sources) {
      for (const ac of src.aircraft()) {
        let e = this.entries.get(ac.id);
        if (!e) e = this.createEntry(ac);
        e.ac = ac;
        e.frame = frame;
        const far = e.d2 > 4e11;
        if (far && (frame + e.phase) % 3 !== 0) { n++; continue; }
        ac.sample(now, st);
        e.altFt = st.altFt; e.gnd = st.gnd; e.hdg = st.hdg; e.gs = st.gs; e.vs = st.vs; e.phase_ = st.phase;
        e.lat = st.lat; e.lon = st.lon; e.h = st.h; e.pitch = st.pitch; e.roll = st.roll; e.lights = st.lights; e.gear = st.gear;
        Cartesian3.fromDegrees(st.lon, st.lat, st.h, Ellipsoid.WGS84, e.pos);
        e.d2 = Cartesian3.distanceSquared(camPos, e.pos);
        const bb = e.bb;
        bb.position = e.pos;
        const la = st.lat * D2R, lo = st.lon * D2R, sl = Math.sin(la);
        this._n.x = -sl * Math.cos(lo); this._n.y = -sl * Math.sin(lo); this._n.z = Math.cos(la);
        bb.alignedAxis = this._n;
        bb.rotation = -st.hdg * D2R;
        const ck = st.gnd ? -1 : Math.round(st.altFt / 500);
        if (ck !== e.ck || e.staleShown !== st.stale) {
          e.ck = ck; e.staleShown = st.stale;
          const c = altitudeColor(st.altFt, st.gnd);
          bb.color = st.stale ? c.withAlpha(0.45) : c;
        }
        if (e.d2 < MODEL_RANGE * MODEL_RANGE) near.push(e);
        if (e.d2 < labelRange2) labelCands.push(e);
        n++;
      }
    }
    // removals
    for (const [id, e] of this.entries) {
      if (e.frame !== frame) {
        this.icons.remove(e.bb);
        this.releaseModel(e);
        if (e.label) { this.labels.remove(e.label); e.label = null; }
        this.entries.delete(id);
      }
    }
    // 3D models for the nearest aircraft
    near.sort((a, b) => a.d2 - b.d2);
    const want = new Set(near.slice(0, MAX_MODELS));
    const sel = this.entries.get(this.selectedId);
    if (sel && sel.d2 < (MODEL_RANGE * 3) ** 2) want.add(sel);
    for (const e of this.entries.values()) if (e.model && !want.has(e)) { this.releaseModel(e); e.bb.show = true; }
    let lightIdx = 0, models = 0;
    for (const e of want) {
      if (!e.model) {
        const type = CATEGORY_INFO[e.ac.category]?.model || "narrow";
        const m = this.acquireModel(type);
        if (!m) continue;
        e.model = m;
        m.id = e.bb.id;
        const [tail, acc] = liveryOf(e.ac.meta.al, e.ac.meta.reg || e.ac.id);
        m._shader.setUniform("u_tail", new Cartesian3(...tail));
        m._shader.setUniform("u_accent", new Cartesian3(...acc));
        e.lastGear = -1;
      }
      models++;
      lightIdx = this.placeModel(e, now, lightIdx);
    }
    for (let i = lightIdx; i < this.lightPool.length; i++) this.lightPool[i].show = false;
    this.updateLabels(labelCands, now);
    // selection ring
    if (sel) {
      this.ring.show = true;
      this.ring.position = sel.pos;
      this.ring.scale = sel.model ? 0.0 : 0.62 * (CATEGORY_INFO[sel.ac.category]?.scale || 1);
    } else this.ring.show = false;
    this.stats.icons = n;
    this.stats.models = models;
  }

  createEntry(ac) {
    const info = CATEGORY_INFO[ac.category] || CATEGORY_INFO.narrow;
    const id = { type: "aircraft", id: ac.id };
    const bb = this.icons.add({
      image: aircraftIcon(info.icon), scale: 0.5 * info.scale, id,
      scaleByDistance: new NearFarScalar(1.5e5, 1.0, 1.4e7, 0.32),
      alignedAxis: Cartesian3.UNIT_Z, disableDepthTestDistance: 0,
    });
    const e = { ac, bb, id, pos: new Cartesian3(), d2: 1e20, frame: 0, ck: null, model: null, label: null, phase: hashStr(ac.id) % 3, seed: (hashStr(ac.id) % 1000) / 1000 };
    this.entries.set(ac.id, e);
    return e;
  }

  placeModel(e, now, li) {
    const m = e.model;
    const meta = this.fleet[m._type];
    const d = Math.sqrt(e.d2);
    const s = Math.max(1, (34 * this.mpp * d) / (2 * meta.radius));
    this._hpr.heading = (e.hdg - 90) * D2R;
    this._hpr.pitch = e.pitch * D2R;
    this._hpr.roll = e.roll * D2R;
    Cartesian3.fromDegrees(e.lon, e.lat, e.h + meta.groundOffset * s, Ellipsoid.WGS84, this._p);
    Transforms.headingPitchRollToFixedFrame(this._p, this._hpr, Ellipsoid.WGS84, undefined, this._m);
    m.modelMatrix = this._m;
    m.scale = s;
    m.show = e.ac.id !== this.hideId;
    m.silhouetteColor = Color.fromCssColorString("#5ee7ff");
    m.silhouetteSize = e.ac.id === this.selectedId ? 2.2 : 0;
    m._shader.setUniform("u_night", this.night);
    m._shader.setUniform("u_logo", e.lights?.logo ? this.night : 0);
    if (m._gear && e.lastGear !== e.gear) { m._gear.show = !!e.gear; e.lastGear = e.gear; }
    e.bb.show = false;
    if (d > LIGHT_RANGE || !e.lights) return li;
    // ---------------- aircraft lights
    const L = meta.lights, M = this._m, night = this.night;
    const t = now / 1000 + e.seed * 7;
    const fwd = Matrix4.getColumn(M, 0, scratch4);
    Cartesian3.subtract(this.scene.camera.positionWC, this._p, this._v);
    Cartesian3.normalize(this._v, this._v);
    const facing = Math.max(0, fwd.x * this._v.x + fwd.y * this._v.y + fwd.z * this._v.z);
    const base = 0.35 + 0.65 * night;
    const put = (anchor, color, alpha, size, img) => {
      if (alpha <= 0.01) return;
      let bb = this.lightPool[li];
      if (!bb) {
        bb = this.lightsBB.add({ image: this.glow, scaleByDistance: new NearFarScalar(40, 1.0, 30000, 0.14), disableDepthTestDistance: 0, eyeOffset: new Cartesian3(0, 0, -1.2) });
        this.lightPool.push(bb);
      }
      li++;
      scratchLocal.x = anchor[0]; scratchLocal.y = anchor[1]; scratchLocal.z = anchor[2];
      Matrix4.multiplyByPoint(M, scratchLocal, scratchW);
      bb.position = scratchW;
      if (bb._img !== img) { bb.image = img; bb._img = img; }
      scratchColor.red = color[0]; scratchColor.green = color[1]; scratchColor.blue = color[2]; scratchColor.alpha = clamp(alpha, 0, 1);
      bb.color = scratchColor;
      bb.scale = size;
      bb.show = true;
    };
    const lt = e.lights;
    if (lt.nav) {
      put(L.navL, RED, base, 0.42, this.glow);
      put(L.navR, GREEN, base, 0.42, this.glow);
      put(L.tail, WHITE, base * 0.9, 0.36, this.glow);
    }
    if (lt.beacon) {
      const ph = (t % 1.05) / 1.05;
      const on = ph < 0.1 ? 1 - ph / 0.1 : 0;
      const ph2 = ((t + 0.5) % 1.05) / 1.05;
      const on2 = ph2 < 0.1 ? 1 - ph2 / 0.1 : 0;
      put(L.beaconTop, BEACON, on * (0.5 + 0.5 * night), 0.75 * (0.6 + on), this.flare);
      put(L.beaconBot, BEACON, on2 * (0.5 + 0.5 * night), 0.75 * (0.6 + on2), this.flare);
    }
    if (lt.strobe) {
      const ph = t % 1.25;
      const on = (ph < 0.05 || (ph > 0.12 && ph < 0.17)) ? 1 : 0;
      if (on) { put(L.navL, STROBE, 1, 1.15, this.flare); put(L.navR, STROBE, 1, 1.15, this.flare); put(L.tail, STROBE, 0.9, 0.8, this.flare); }
    }
    if (lt.landing) {
      const k = 0.25 + 1.6 * facing * facing;
      put(L.landL, LANDING, (0.55 + 0.45 * night) * (0.4 + facing), 0.9 * k * (0.7 + night * 0.6), this.flare);
      put(L.landR, LANDING, (0.55 + 0.45 * night) * (0.4 + facing), 0.9 * k * (0.7 + night * 0.6), this.flare);
    }
    if (lt.taxi) put(L.taxi, LANDING, (0.4 + 0.6 * night) * (0.3 + facing), 0.55 + facing * 0.6, this.flare);
    if (lt.logo && night > 0.3) put(L.logo, WHITE, night * 0.35, 1.1, this.glow);
    return li;
  }

  updateLabels(cands, now) {
    const show = this.showLabels;
    cands.sort((a, b) => a.d2 - b.d2);
    const top = new Set(show ? cands.slice(0, 60) : []);
    const sel = this.entries.get(this.selectedId);
    if (sel) top.add(sel);
    for (const e of this.entries.values()) {
      if (e.label && !top.has(e)) { this.labels.remove(e.label); e.label = null; }
    }
    for (const e of top) {
      if (!e.label) {
        e.label = this.labels.add({
          font: "600 12.5px Inter, system-ui, sans-serif", fillColor: Color.WHITE, outlineColor: Color.fromBytes(4, 8, 14, 230),
          outlineWidth: 3.2, style: Cesium.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cesium.Cartesian2(16, -14),
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT, verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          disableDepthTestDistance: 0, showBackground: false, id: e.id,
          scaleByDistance: new NearFarScalar(2e4, 1.0, 8e5, 0.75),
        });
        e.labelT = 0;
      }
      e.label.position = e.pos;
      if (now - e.labelT > 1000) {
        e.labelT = now;
        const m = e.ac.meta;
        const name = m.cs || m.fl || m.reg || e.ac.id.toUpperCase();
        const alt = e.gnd ? "GND" : e.altFt >= 18000 ? `FL${String(Math.round(e.altFt / 100)).padStart(3, "0")}` : `${Math.round(e.altFt / 50) * 50} ft`;
        const text = `${name}\n${alt} · ${Math.round(e.gs / 0.514444)} kt`;
        if (e.label.text !== text) e.label.text = text;
        const isSel = e.ac.id === this.selectedId;
        e.label.fillColor = isSel ? SEL_COLOR : Color.WHITE;
      }
    }
  }

  // ------------------------------------------------------------- selection
  entry(id) { return this.entries.get(id); }

  setTrail(points) {
    if (this.trailPrim) { this.scene.primitives.remove(this.trailPrim); this.trailPrim = null; }
    if (!points || points.length < 2) return;
    const positions = [], colors = [];
    for (const [lon, lat, h, altFt] of points) {
      positions.push(Cartesian3.fromDegrees(lon, lat, h));
      colors.push(altitudeColor(altFt ?? h / 0.3048, false).withAlpha(0.95));
    }
    this.trailPrim = this.scene.primitives.add(new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({
        geometry: new Cesium.PolylineGeometry({ positions, colors, width: 3.2, colorsPerVertex: true, arcType: Cesium.ArcType.NONE }),
      }),
      appearance: new Cesium.PolylineColorAppearance({ translucent: true }),
      asynchronous: false,
    }));
  }

  setRoute(points) {
    this.routeLines.removeAll();
    if (!points || points.length < 2) return;
    this.routeLines.add({
      positions: points.map(([lon, lat, h]) => Cartesian3.fromDegrees(lon, lat, h)),
      width: 2.2,
      material: Cesium.Material.fromType("PolylineDash", { color: Color.fromCssColorString("#5ee7ff").withAlpha(0.85), gapColor: Color.TRANSPARENT, dashLength: 18 }),
    });
  }
}

const RED = [1, 0.1, 0.06], GREEN = [0.12, 1, 0.35], WHITE = [1, 1, 1], STROBE = [0.92, 0.96, 1], BEACON = [1, 0.08, 0.04], LANDING = [1, 0.96, 0.86];
const SEL_COLOR = Color.fromCssColorString("#5ee7ff");
const scratch4 = new Cesium.Cartesian4();
const scratchLocal = new Cartesian3();
const scratchW = new Cartesian3();
const scratchColor = new Color();
