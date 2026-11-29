// Renders every aircraft: altitude-coloured icons worldwide, full 3D models with working
// lights (nav, strobes, beacons, landing/taxi/logo) for the nearest traffic, labels,
// plus the selected aircraft's flown trail and planned route.
import * as Cesium from "cesium";
import { D2R, clamp, hashStr } from "../core/geo.js";
import { CATEGORY_INFO } from "../data/aircraftTypes.js";
import { aircraftIcon, glowTexture, flareTexture, ringTexture, leaderTexture } from "./textures.js";
import { createLiveryShader, applyLivery, shaderHandle, releaseLivery, liveryPrep, liveryFrame, setLiveryFleet, setLiveryDetail } from "./livery.js";

const { Cartesian3, Color, Matrix4, HeadingPitchRoll, Transforms, NearFarScalar, Ellipsoid } = Cesium;
const MODEL_RANGE = 70000;
const MAX_MODELS = 70;
const LIGHT_RANGE = 45000;
const MAX_PER_TYPE = 40;
const MODEL_RANGE_OUT2 = (MODEL_RANGE * 1.1) ** 2;
// on-screen size (px) of a category-1.0 icon: 96px sprite * ICON_SCALE, art spans ~72/96 of it
const ICON_SCALE = 0.44;
const ICON_PX = 32;
const BLOB_RANGE = 5000; // contact shadows under ground traffic closer than this (m)
const MAX_BLOBS = 40;
const BAKE_ON = 1600, BAKE_OFF = 2300; // baked (texture) liveries within this camera distance (m)
const FADE_MS = 650; // icon -> model cross-fade
const TOPBAR_PX = 70; // HUD top bar height
const LABEL_NEAR = 400; // parked aircraft closer than this (m) still get a label

const ALT_STOPS = [
  [0, [1.0, 0.3, 0.16]], [1500, [1.0, 0.52, 0.08]], [5000, [1.0, 0.8, 0.1]], [10000, [0.64, 0.96, 0.16]],
  [18000, [0.1, 0.93, 0.58]], [26000, [0.1, 0.76, 1.0]], [34000, [0.36, 0.48, 1.0]], [42000, [0.74, 0.36, 1.0]],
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

// Ground contact shadow: a unit quad (glTF XZ plane) shaded as a soft cross-shaped blob
// (fuselage + wings footprint), scaled to length x span under parked / taxiing aircraft.
function blobGltf() {
  const pos = new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const idx = new Uint16Array([0, 2, 1, 0, 3, 2]);
  const bytes = new Uint8Array(pos.byteLength + uv.byteLength + idx.byteLength + 4);
  bytes.set(new Uint8Array(pos.buffer), 0);
  bytes.set(new Uint8Array(uv.buffer), pos.byteLength);
  bytes.set(new Uint8Array(idx.buffer), pos.byteLength + uv.byteLength);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0, 0, 0, 1] }, alphaMode: "BLEND", doubleSided: true }],
    buffers: [{ byteLength: bytes.length, uri: `data:application/octet-stream;base64,${btoa(bin)}` }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }, { buffer: 0, byteOffset: pos.byteLength, byteLength: uv.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + uv.byteLength, byteLength: idx.byteLength }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3", min: [-0.5, 0, -0.5], max: [0.5, 0, 0.5] },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC2" },
      { bufferView: 2, componentType: 5123, count: 6, type: "SCALAR" },
    ],
  };
}
const BLOB_SHADER = `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
  vec2 q = fsInput.attributes.texCoord_0 * 2.0 - 1.0; // x across the span, y along the length
  if (u_sel > 0.5) {
    // selection: pulsing accent ring on the ground
    float r = length(q);
    float ring = exp(-pow((r - 0.86 - 0.04 * sin(u_t * 3.6)) / 0.05, 2.0));
    material.diffuse = vec3(0.37, 0.91, 1.0) * (1.0 + ring);
    material.alpha = clamp(ring * 0.9 + (1.0 - smoothstep(0.3, 0.9, r)) * 0.1, 0.0, 1.0);
    return;
  }
  material.diffuse = vec3(0.0);
  float fus = length(vec2(q.x / 0.2, q.y / 0.95));
  float wing = length(vec2(q.x / 0.98, (q.y - 0.06) / 0.26));
  float d = min(fus, wing);
  material.alpha = (1.0 - smoothstep(0.25, 1.0, d)) * 0.42 + (1.0 - smoothstep(0.0, 1.2, length(q))) * 0.12;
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
    // default OPAQUE_AND_TRANSLUCENT: with TRANSLUCENT-only the glow sprites rendered as dark
    // discs / domes (halo darkening the scene behind them) in testing
    this.lightsBB = P.add(new Cesium.BillboardCollection());
    this.labels = P.add(new Cesium.LabelCollection());
    this.selGlow = this.icons.add({ image: glowTexture(), show: false, scale: 1, color: Color.fromCssColorString("#5ee7ff").withAlpha(0.3), disableDepthTestDistance: 2e6 });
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
    this._sc = new Cesium.Cartesian2();
    this.web = null;
    this.webBroken = new Set();
    this.blobs = [];
    this.blobCreating = 0;
    this.selBlob = null;
    this.leaders = [];
    this.leader = leaderTexture();
    this._rim = new Cartesian3();
    this._bm = new Matrix4();
    this._bs = new Cartesian3();
    this.loadWebManifest();
    setLiveryFleet(this.fleet, (type, category) => this.modelKeyFor({ category, meta: { type } }));
  }

  // ------------------------------------------------------------------ models
  /** Optional openly licensed web models (public/models/web/manifest.json). Procedural fleet stays the fallback. */
  async loadWebManifest() {
    try {
      const r = await fetch("/models/web/manifest.json");
      if (!r.ok) return;
      const man = await r.json();
      const primary = {};
      for (const [name, a] of Object.entries(man.aircraft || {})) {
        if (!a?.file || !a.radius || !a.groundOffset) continue;
        const cat = a.category || name;
        const base = this.fleet[cat] || this.fleet.narrow;
        // registered on the shared fleet table so the camera finds groundOffset/length too
        this.fleet[`web:${name}`] = {
          ...a, web: true, glb: `/${a.file.replace(/^\//, "")}`,
          lights: a.lights || base.lights, cabin: a.cabin || [0, 0, 0, 0, 99],
        };
        if (a.primary || !primary[cat]) primary[cat] = name;
      }
      // manifest's category -> primary model key wins over the per-model "primary" flag
      for (const [cat, name] of Object.entries(man.categories || {})) if (this.fleet[`web:${name}`]) primary[cat] = name;
      this.web = { typeToModel: man.typeToModel || {}, primary };
      this.addCreditsUi(man);
    } catch { /* no web models: procedural only */ }
  }

  modelKeyFor(ac) {
    const cat = CATEGORY_INFO[ac.category]?.model || "narrow";
    const W = this.web;
    if (W) {
      for (const name of [W.typeToModel[ac.meta?.type], W.primary[cat]]) {
        if (name && this.fleet[`web:${name}`] && !this.webBroken.has(name)) return `web:${name}`;
      }
    }
    return cat;
  }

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
    const fail = e => {
      console.error("model load failed", type, e);
      this.creating[type]--;
      this.total[type]--;
      if (meta.web) this.webBroken.add(type.slice(4)); // fall back to the procedural model
    };
    // airline livery painted from model-space masks on procedural AND web models (see livery.js)
    let shader = null;
    // web models are re-packed with a livery UV set (liveryGeom.js) so baked livery textures fit them;
    // procedural ones already carry it (TEXCOORD_2)
    let gltf = null, uvSet = meta.web ? 1 : 2;
    if (meta.web) {
      try { const prep = await liveryPrep(type, meta); gltf = prep.glb; uvSet = prep.uvSet; } catch (e) { console.warn("livery prep", type, e); }
    }
    try { shader = createLiveryShader(this.scene, type, meta, uvSet); } catch (e) { console.warn("livery shader", e); }
    try {
      const m = await Cesium.Model.fromGltfAsync({
        // typed-array glTFs need a unique basePath: Cesium keys its buffer cache by it
        ...(gltf ? { gltf, basePath: `${location.origin}/models/livery/${encodeURIComponent(type)}/` } : { url: meta.glb || `/models/${type}.glb` }), show: false, minimumPixelSize: 0,
        ...(shader ? { customShader: shader } : {}),
        shadows: Cesium.ShadowMode.ENABLED, incrementallyLoadTextures: false,
      });
      // add-ons call m._shader.setUniform(...) on pooled models (e.g. the collection's gold livery)
      m._cs = shader;
      m._shader = shader ? shaderHandle(shader) : { setUniform() {} };
      m._paintable = !!shader;
      m._type = type;
      this.scene.primitives.add(m);
      m.errorEvent.addEventListener(err => {
        if (m._ready) return;
        this.scene.primitives.remove(m);
        fail(err);
      });
      m.readyEvent.addEventListener(() => {
        m._ready = true;
        m.activeAnimations.addAll({ loop: Cesium.ModelAnimationLoop.REPEAT });
        m._gear = m.getNode("gear");
        this.creating[type]--;
        (this.free[type] ||= []).push(m);
      });
    } catch (e) {
      fail(e);
    }
  }

  /** CC BY needs visible attribution: a small fixed "3D models: credits" link + panel. */
  addCreditsUi(man) {
    if (typeof document === "undefined" || document.getElementById("model-credits")) return;
    const esc = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const href = u => (/^https?:\/\//.test(u || "") ? esc(u) : "");
    const list = group => Object.entries(group || {}).map(([key, a]) => {
      const t = href(a.url) ? `<a href="${href(a.url)}" target="_blank" rel="noopener">${esc(a.title || key)}</a>` : esc(a.title || key);
      const au = href(a.authorUrl) ? `<a href="${href(a.authorUrl)}" target="_blank" rel="noopener">${esc(a.author)}</a>` : esc(a.author || "unknown");
      const lic = href(a.licenseUrl) ? `<a href="${href(a.licenseUrl)}" target="_blank" rel="noopener">${esc(a.license)}</a>` : esc(a.license || "");
      return `<li><b>${t}</b> by ${au} · ${lic}${a.source ? `<br><small>${esc(a.source)}</small>` : ""}</li>`;
    }).join("");
    const rows = list(man.aircraft), props = list(man.props);
    const root = document.createElement("div");
    root.id = "model-credits";
    root.innerHTML = `
<style>
#model-credits{position:fixed;right:96px;bottom:1px;z-index:30;font:500 10px Inter,system-ui,sans-serif;color:#cfe3ee}
#model-credits>button{all:unset;cursor:pointer;opacity:.55;padding:2px 4px;text-decoration:underline dotted}
#model-credits>button:hover{opacity:1}
#model-credits .panel{display:none;position:absolute;right:0;bottom:20px;width:min(380px,calc(100vw - 32px));max-height:min(60vh,460px);overflow:auto;
  background:rgba(8,14,22,.94);border:1px solid rgba(94,231,255,.25);border-radius:10px;padding:10px 14px;box-shadow:0 8px 30px rgba(0,0,0,.5)}
#model-credits.open .panel{display:block}
#model-credits h4{margin:0 0 6px;font-size:12px;color:#5ee7ff;display:flex;justify-content:space-between}
#model-credits h4 button{all:unset;cursor:pointer;opacity:.7}
#model-credits ul{margin:0;padding-left:16px;line-height:1.45}#model-credits li{margin:0 0 5px}
#model-credits h5{margin:8px 0 4px;font-size:11px;color:#5ee7ff}#model-credits a{color:#9fdcf0}#model-credits small{opacity:.6}
</style>
<button type="button" aria-expanded="false">3D models: credits</button>
<div class="panel" role="dialog" aria-label="3D model credits"><h4>3D aircraft models <button type="button" aria-label="Close">✕</button></h4>
<ul>${rows}</ul>${props ? `<h5>Airport vehicles</h5><ul>${props}</ul>` : ""}
<p style="margin:6px 0 0;opacity:.6">Models unchanged apart from scaling/re-orientation (plus an added livery UV set). Procedural fallbacks © AeroScope. Airline names and logos are trademarks of their owners; logos are loaded at runtime from FlightRadar24 and not distributed with the app.</p>
<p style="margin:4px 0 0"><a href="https://github.com/somapujith/flightradar/blob/main/ATTRIBUTION.md" target="_blank" rel="noopener">Full attribution (ATTRIBUTION.md)</a></p></div>`;
    const [btn, panel] = [root.querySelector(":scope>button"), root.querySelector(".panel")];
    const toggle = open => { root.classList.toggle("open", open); btn.setAttribute("aria-expanded", String(open)); };
    btn.addEventListener("click", () => toggle(!root.classList.contains("open")));
    panel.querySelector("h4 button").addEventListener("click", () => toggle(false));
    document.body.appendChild(root);
  }

  releaseModel(e) {
    if (!e.model) return;
    e.model.show = false;
    if (e.model._cs) releaseLivery(e.model._cs);
    e.model.silhouetteSize = 0;
    (this.free[e.model._type] ||= []).push(e.model);
    e.model = null;
  }

  // ------------------------------------------------------------------ update
  update(now, sources) {
    liveryFrame(this.scene);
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
          e.color = st.stale ? c.withAlpha(0.45) : c;
          bb.color = e.color;
        }
        if (e.d2 < (e.model ? MODEL_RANGE_OUT2 : MODEL_RANGE * MODEL_RANGE)) near.push(e);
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
        this.dropLeader(e);
        this.entries.delete(id);
      }
    }
    // 3D models for the nearest aircraft
    near.sort((a, b) => a.d2 - b.d2);
    // nearest MAX_MODELS get a model; a few extra that already have one keep it (hysteresis, so
    // aircraft near the cut-off don't flip between icon and model every frame)
    const want = new Set(near.slice(0, MAX_MODELS));
    for (let i = MAX_MODELS; i < Math.min(near.length, MAX_MODELS + 8); i++) if (near[i].model) want.add(near[i]);
    const sel = this.entries.get(this.selectedId);
    if (sel && sel.d2 < (MODEL_RANGE * 3) ** 2) want.add(sel);
    for (const e of this.entries.values()) {
      if (e.model && !want.has(e)) {
        this.releaseModel(e);
        e.bb.show = true;
        if (e.color) e.bb.color = e.color;
      }
    }
    // rim light: cool sky tint by day, faint warm rim at night
    const nt = this.night;
    this._rim.x = 0.11 * (1 - nt) + 0.05 * nt; this._rim.y = 0.15 * (1 - nt) + 0.032 * nt; this._rim.z = 0.21 * (1 - nt) + 0.018 * nt;
    let lightIdx = 0, models = 0;
    for (const e of want) {
      if (!e.model) {
        const m = this.acquireModel(this.modelKeyFor(e.ac));
        if (!m) continue;
        e.model = m;
        m.id = e.bb.id;
        if (m._cs) applyLivery(m._cs, e.ac.meta.al || "", e.ac.meta.reg || e.ac.id, e.ac.meta.reg || "");
        m._bakeOn = false;
        e.lastGear = -1;
        e.modelT = now;
      }
      models++;
      lightIdx = this.placeModel(e, now, lightIdx);
    }
    for (let i = lightIdx; i < this.lightPool.length; i++) this.lightPool[i].show = false;
    this.updateBlobs(want, sel, now);
    this.updateLabels(labelCands, now);
    // selection ring (pulsing) + soft accent glow around the icon
    if (sel) {
      const pulse = 0.5 + 0.5 * Math.sin(now / 1000 * 3.6);
      const base = 0.62 * (CATEGORY_INFO[sel.ac.category]?.scale || 1);
      const hide = sel.model && sel.silOn;
      this.ring.show = !hide;
      this.ring.position = sel.pos;
      this.ring.scale = base * (1 + 0.07 * pulse);
      this.ring.color = Color.clone(SEL_COLOR, scratchRing).withAlpha(0.65 + 0.35 * pulse, scratchRing);
      this.selGlow.show = !hide && !sel.model;
      this.selGlow.position = sel.pos;
      this.selGlow.scale = base * (1.5 + 0.25 * pulse);
      this.selGlow.color = SEL_COLOR.withAlpha(0.22 + 0.12 * pulse, scratchGlow);
    } else { this.ring.show = false; this.selGlow.show = false; }
    this.stats.icons = n;
    this.stats.models = models;
  }

  createEntry(ac) {
    const info = CATEGORY_INFO[ac.category] || CATEGORY_INFO.narrow;
    const id = { type: "aircraft", id: ac.id };
    const bb = this.icons.add({
      image: aircraftIcon(info.icon), scale: ICON_SCALE * info.scale, id,
      scaleByDistance: ICON_SBD,
      alignedAxis: Cartesian3.UNIT_Z, disableDepthTestDistance: 0,
    });
    const e = { ac, bb, id, pos: new Cartesian3(), d2: 1e20, frame: 0, ck: null, model: null, label: null, phase: hashStr(ac.id) % 3, seed: (hashStr(ac.id) % 1000) / 1000 };
    this.entries.set(ac.id, e);
    return e;
  }

  placeModel(e, now, li) {
    const m = e.model;
    const meta = this.fleet[m._type];
    const info = CATEGORY_INFO[e.ac.category] || CATEGORY_INFO.narrow;
    const d = Math.sqrt(e.d2);
    // Real size up close; beyond that the model is inflated so it never gets smaller on screen than
    // the icon it replaces (parked/taxiing traffic may shrink a bit further so aprons don't merge).
    const size = Math.max(meta.length, meta.span);
    const minPx = ICON_PX * info.scale * (e.gnd ? 0.6 : 1);
    const s = Math.max(1, (minPx * this.mpp * d) / size);
    this._hpr.heading = (e.hdg - 90) * D2R;
    this._hpr.pitch = e.pitch * D2R;
    this._hpr.roll = e.roll * D2R;
    Cartesian3.fromDegrees(e.lon, e.lat, e.h + meta.groundOffset * s, Ellipsoid.WGS84, this._p);
    Transforms.headingPitchRollToFixedFrame(this._p, this._hpr, Ellipsoid.WGS84, undefined, this._m);
    // Model.modelMatrix is a plain field compared/cloned during update: copy into the model's own
    // matrix instead of handing every model the same scratch instance.
    Matrix4.clone(this._m, m.modelMatrix);
    m.scale = s;
    e.s = s;
    m.show = e.ac.id !== this.hideId;
    // Selection outline only while the model is shown near true size and reasonably large on
    // screen: on inflated/far/tiny models (e.g. 4° tower zoom at long range) Cesium's silhouette
    // degenerates into a cyan block, so the ring billboard marks the selection instead.
    const isSel = e.ac.id === this.selectedId;
    const onScreenPx = size * s / Math.max(1e-6, this.mpp * d);
    e.silOn = isSel && s < 1.5 && d < 6000 && onScreenPx > 28;
    if (e.silOn) m.silhouetteColor = SEL_COLOR;
    m.silhouetteSize = e.silOn ? 2.2 : 0;
    // inflated (distant) models don't need to cast shadows; hysteresis avoids toggling
    if (s > 1.6 && m.shadows !== Cesium.ShadowMode.DISABLED) m.shadows = Cesium.ShadowMode.DISABLED;
    else if (s < 1.25 && m.shadows !== Cesium.ShadowMode.ENABLED) m.shadows = Cesium.ShadowMode.ENABLED;
    if (m._cs) {
      const near = (isSel || d < (m._bakeOn ? BAKE_OFF : BAKE_ON)) && s < 1.6;
      if (near !== m._bakeOn) { m._bakeOn = near; setLiveryDetail(m._cs, near); }
      m._cs.setUniform("u_night", this.night);
      m._cs.setUniform("u_logo", e.lights?.logo ? this.night : 0);
      m._cs.setUniform("u_rim", this._rim);
    }
    if (m._gear && e.lastGear !== e.gear) { m._gear.show = !!e.gear; e.lastGear = e.gear; }
    // cross-fade: the icon fades out over the freshly shown model
    const f = clamp((now - (e.modelT ?? 0)) / FADE_MS, 0, 1);
    if (f >= 1 || !m.show) e.bb.show = false;
    else if (e.color) {
      e.bb.show = true;
      Color.clone(e.color, scratchIcon);
      scratchIcon.alpha *= 1 - f;
      e.bb.color = scratchIcon;
    }
    if (d > LIGHT_RANGE || !e.lights || !m.show) return li;
    // ---------------- aircraft lights (anchors are model-frame metres, scaled with the model)
    const L = meta.lights, M = this._m, night = this.night;
    const t = now / 1000 + e.seed * 7;
    const fwd = Matrix4.getColumn(M, 0, scratch4);
    Cartesian3.subtract(this.scene.camera.positionWC, this._p, this._v);
    Cartesian3.normalize(this._v, this._v);
    const facing = Math.max(0, fwd.x * this._v.x + fwd.y * this._v.y + fwd.z * this._v.z);
    const base = 0.35 + 0.65 * night;
    // sprite sizes are in screen pixels, tied to the aircraft's on-screen size so lights never
    // swamp a small/distant aircraft (cores are ~20% of the sprite)
    const mPerPx = Math.max(1e-6, this.mpp * d);
    const planePx = (size * s) / mPerPx;
    const put = (anchor, color, alpha, px, img) => {
      if (alpha <= 0.01) return;
      let bb = this.lightPool[li];
      if (!bb) {
        bb = this.lightsBB.add({ image: this.glow, disableDepthTestDistance: 0, eyeOffset: new Cartesian3(0, 0, -1.2) });
        this.lightPool.push(bb);
      }
      li++;
      scratchLocal.x = anchor[0] * s; scratchLocal.y = anchor[1] * s; scratchLocal.z = anchor[2] * s;
      Matrix4.multiplyByPoint(M, scratchLocal, scratchW);
      bb.position = scratchW;
      // pull the sprite toward the camera by ~its own radius so the ground / own wing doesn't clip
      // it into a half-disc ("dome"), without letting it show through the fuselage
      scratchEye.z = -Math.min(1.2 * s + 1.25 * px * mPerPx, 80);
      bb.eyeOffset = scratchEye;
      if (bb._img !== img) { bb.image = img; bb._img = img; }
      scratchColor.red = color[0]; scratchColor.green = color[1]; scratchColor.blue = color[2]; scratchColor.alpha = clamp(alpha, 0, 1);
      bb.color = scratchColor;
      bb.scale = px / (img === this.flare ? 128 : 64);
      bb.show = true;
    };
    const glow = this.glow, flare = this.flare;
    const lt = e.lights;
    if (lt.nav) {
      const px = clamp(planePx * 0.3, 7, 30) * (0.75 + 0.25 * night);
      put(L.navL, RED, base, px, glow);
      put(L.navR, GREEN, base, px, glow);
      put(L.tail, WHITE, base * 0.9, px * 0.85, glow);
    }
    if (lt.beacon) {
      const ph = (t % 1.05) / 1.05;
      const on = ph < 0.1 ? 1 - ph / 0.1 : 0;
      const ph2 = ((t + 0.5) % 1.05) / 1.05;
      const on2 = ph2 < 0.1 ? 1 - ph2 / 0.1 : 0;
      const px = clamp(planePx * 0.5, 12, 48);
      put(L.beaconTop, BEACON, on * (0.5 + 0.5 * night), px * (0.6 + on), flare);
      put(L.beaconBot, BEACON, on2 * (0.5 + 0.5 * night), px * (0.6 + on2), flare);
    }
    if (lt.strobe) {
      const ph = t % 1.25;
      const on = (ph < 0.05 || (ph > 0.12 && ph < 0.17)) ? 1 : 0;
      if (on) {
        const px = clamp(planePx * 0.9, 18, 90);
        put(L.navL, STROBE, 1, px, flare); put(L.navR, STROBE, 1, px, flare); put(L.tail, STROBE, 0.9, px * 0.7, flare);
      }
    }
    if (lt.landing) {
      const px = clamp(planePx * (0.3 + 1.3 * facing * facing), 10, 120) * (0.7 + night * 0.5);
      const a = (0.55 + 0.45 * night) * (0.4 + facing);
      put(L.landL, LANDING, a, px, flare);
      put(L.landR, LANDING, a, px, flare);
    }
    if (lt.taxi) put(L.taxi, LANDING, (0.4 + 0.6 * night) * (0.3 + facing), clamp(planePx * (0.25 + 0.5 * facing), 8, 60), flare);
    if (lt.logo && night > 0.3) put(L.logo, WHITE, night * 0.18, clamp(planePx * 0.35, 0, 36), glow);
    return li;
  }

  updateLabels(cands, now) {
    const show = this.showLabels;
    // Declutter: parked / stationary ground traffic (a wall of "GND · 0 kt" on every apron) is only
    // labelled when very close to the camera; selected and hovered aircraft are always labelled.
    const near2 = LABEL_NEAR * LABEL_NEAR;
    const pick = [];
    if (show) {
      cands.sort((a, b) => a.d2 - b.d2);
      for (const e of cands) {
        if (e.gnd && e.gs < 1.0 && e.d2 > near2) continue;
        pick.push(e);
        if (pick.length >= 60) break;
      }
    }
    const top = new Set(pick);
    const sel = this.entries.get(this.selectedId);
    if (sel) top.add(sel);
    const hov = this.hoverId != null && this.entries.get(this.hoverId);
    if (hov && show) top.add(hov);
    for (const e of this.entries.values()) {
      if (e.label && !top.has(e)) { this.labels.remove(e.label); e.label = null; this.dropLeader(e); }
    }
    for (const e of top) {
      if (!e.label) {
        e.label = this.labels.add({
          font: "600 12px Inter, system-ui, sans-serif", fillColor: Color.WHITE, style: Cesium.LabelStyle.FILL,
          pixelOffset: LABEL_OFFSET, horizontalOrigin: Cesium.HorizontalOrigin.LEFT, verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          disableDepthTestDistance: 0, showBackground: true, backgroundColor: LABEL_BG, backgroundPadding: LABEL_PAD, id: e.id,
          scaleByDistance: LABEL_SBD,
        });
        e.labelT = 0;
        e.leader = this.leaders.pop() || this.icons.add({ image: this.leader, horizontalOrigin: Cesium.HorizontalOrigin.LEFT, verticalOrigin: Cesium.VerticalOrigin.BOTTOM, scaleByDistance: LABEL_SBD, color: LEADER_COLOR });
        e.leader.show = true;
        e.leader.id = e.id;
      }
      // Anchor on top of the 3D model (not at its wheels) and nudge it a little toward the camera so
      // its own model doesn't swallow it, while other aircraft/buildings in front still occlude it.
      // Only the selected aircraft's label ignores depth.
      const isSel = e.ac.id === this.selectedId;
      let lift = 0, pull = 0;
      if (e.model) {
        const mm = this.fleet[e.model._type], s = e.s || 1;
        lift = mm.groundOffset * 1.9 * s;
        pull = -Math.min(mm.radius * s * 0.3, 400);
      }
      if (lift) {
        Ellipsoid.WGS84.geodeticSurfaceNormal(e.pos, scratchUp);
        e.label.position = Cartesian3.add(e.pos, Cartesian3.multiplyByScalar(scratchUp, lift, scratchUp), scratchUp);
      } else e.label.position = e.pos;
      if (e.leader) {
        e.leader.position = e.label.position;
        if (e.leader.disableDepthTestDistance !== ddtOf(isSel)) e.leader.disableDepthTestDistance = ddtOf(isSel);
        if (e.leaderPull !== pull) { e.leaderPull = pull; scratchLabelEye.z = pull; e.leader.eyeOffset = scratchLabelEye; }
      }
      if (e.labelPull !== pull) { e.labelPull = pull; scratchLabelEye.z = pull; e.label.eyeOffset = scratchLabelEye; }
      const ddt = isSel ? Number.POSITIVE_INFINITY : 0;
      if (e.label.disableDepthTestDistance !== ddt) e.label.disableDepthTestDistance = ddt;
      // the HUD top bar covers the top ~70 px: hide labels whose text would sit underneath it
      const win = Cesium.SceneTransforms.worldToWindowCoordinates(this.scene, e.label.position, this._sc);
      const vis = !win || win.y - 14 - 16 > TOPBAR_PX;
      if (e.label.show !== vis) { e.label.show = vis; if (e.leader) e.leader.show = vis; }
      if (now - e.labelT > 1000 || e.labelSel !== isSel) {
        e.labelSel = isSel;
        e.labelT = now;
        const m = e.ac.meta;
        const name = m.cs || m.fl || m.reg || e.ac.id.toUpperCase();
        const alt = e.gnd ? "GND" : e.altFt >= 18000 ? `FL${String(Math.round(e.altFt / 100)).padStart(3, "0")}` : `${Math.round(e.altFt / 50) * 50} ft`;
        const kt = String(Math.round(e.gs / 0.514444)).padStart(3, "\u2007");
        const text = `${name}\n${alt} · ${kt} kt`;
        if (e.label.text !== text) e.label.text = text;
        e.label.fillColor = isSel ? SEL_TEXT : Color.WHITE;
        e.label.backgroundColor = isSel ? LABEL_BG_SEL : LABEL_BG;
        if (e.leader) e.leader.color = isSel ? SEL_COLOR : LEADER_COLOR;
      }
    }
  }

  dropLeader(e) {
    if (!e.leader) return;
    e.leader.show = false;
    this.leaders.push(e.leader);
    e.leader = null;
  }

  // ------------------------------------------------------- contact shadows
  async createBlob(sel) {
    this.blobCreating++;
    try {
      if (!this.blobShader) {
        const mk = v => new Cesium.CustomShader({
          uniforms: { u_sel: { type: Cesium.UniformType.FLOAT, value: v }, u_t: { type: Cesium.UniformType.FLOAT, value: 0 } },
          lightingModel: Cesium.LightingModel.UNLIT, translucencyMode: Cesium.CustomShaderTranslucencyMode.TRANSLUCENT,
          fragmentShaderText: BLOB_SHADER,
        });
        this.blobShader = mk(0);
        this.selShader = mk(1);
      }
      const m = await Cesium.Model.fromGltfAsync({
        gltf: blobGltf(), basePath: `${location.origin}/models/livery/contact-shadow/`, show: false, customShader: sel ? this.selShader : this.blobShader,
        shadows: Cesium.ShadowMode.DISABLED, cull: false,
      });
      this.scene.primitives.add(m);
      m.readyEvent.addEventListener(() => { if (sel) this.selBlob = m; else this.blobs.push(m); this.blobCreating--; });
      m.errorEvent.addEventListener(() => { this.blobCreating--; this.blobFailed = true; });
    } catch (err) {
      this.blobCreating--;
      this.blobFailed = true;
      console.warn("contact shadow", err);
    }
  }

  placeBlob(b, e, k) {
    const meta = this.fleet[e.model._type];
    this._hpr.heading = (e.hdg - 90) * D2R; this._hpr.pitch = 0; this._hpr.roll = 0;
    Cartesian3.fromDegrees(e.lon, e.lat, e.h + 0.15, Ellipsoid.WGS84, this._p);
    Transforms.headingPitchRollToFixedFrame(this._p, this._hpr, Ellipsoid.WGS84, undefined, this._bm);
    const s = e.s || 1;
    this._bs.x = meta.length * 1.06 * s * k; this._bs.y = meta.span * 1.02 * s * k; this._bs.z = 1;
    Matrix4.multiplyByScale(this._bm, this._bs, this._bm);
    Matrix4.clone(this._bm, b.modelMatrix);
    b.show = true;
  }

  updateBlobs(want, sel, now) {
    let n = 0;
    if (!this.blobFailed) {
      for (const e of want) {
        if (!e.model || !e.model.show || !e.gnd || e.d2 > BLOB_RANGE * BLOB_RANGE || (e.s || 1) > 2.5) continue;
        if (n >= this.blobs.length) {
          if (this.blobs.length + this.blobCreating < MAX_BLOBS && this.blobCreating < 4) this.createBlob(false);
          continue;
        }
        this.placeBlob(this.blobs[n++], e, 1);
      }
    }
    for (let i = n; i < this.blobs.length; i++) this.blobs[i].show = false;
    // selected aircraft on the ground at true size: pulsing accent ring around it
    const showSel = !!(sel && sel.model && sel.model.show && sel.gnd && sel.silOn);
    if (showSel && !this.selBlob && !this.blobCreating && !this.blobFailed) this.createBlob(true);
    if (this.selBlob) {
      if (showSel) { this.selShader.setUniform("u_t", (now % 100000) / 1000); this.placeBlob(this.selBlob, sel, 1.25); }
      else this.selBlob.show = false;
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
const SEL_TEXT = Color.fromCssColorString("#e6fbff");
const LEADER_COLOR = Color.fromBytes(220, 232, 242, 150);
const LABEL_BG = Color.fromBytes(8, 13, 20, 178);
const LABEL_BG_SEL = Color.fromBytes(6, 52, 66, 225);
const LABEL_PAD = new Cesium.Cartesian2(7, 4);
const LABEL_OFFSET = new Cesium.Cartesian2(16, -14);
const LABEL_SBD = new NearFarScalar(2e4, 1.0, 8e5, 0.8);
const ICON_SBD = new NearFarScalar(6e4, 1.08, 1.2e7, 0.36);
const ddtOf = sel => (sel ? Number.POSITIVE_INFINITY : 0);
const scratchRing = new Color();
const scratchGlow = new Color();
const scratch4 = new Cesium.Cartesian4();
const scratchLocal = new Cartesian3();
const scratchW = new Cartesian3();
const scratchColor = new Color();
const scratchIcon = new Color();
const scratchEye = new Cartesian3();
const scratchLabelEye = new Cartesian3();
const scratchUp = new Cartesian3();
