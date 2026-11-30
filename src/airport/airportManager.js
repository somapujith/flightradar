// Streams airports in and out around the camera: labels worldwide, full 3D build +
// lighting for airports near the view, OSM layouts fetched (and cached) on demand.
import * as Cesium from "cesium";
import { D2R, clamp, dist } from "../core/geo.js";
import { AirportScene, setAirportPalette, getAirportPalette } from "./airportScene.js";
import { updateSurface } from "./surfaceFx.js";
import { buildLayout } from "./layout.js";
import { airportDot } from "../render/textures.js";

export class LayoutStore {
  constructor() { this.map = new Map(); this.listeners = new Set(); }
  get(icao) { return this.map.get(icao) || null; }
  set(icao, lay) { this.map.set(icao, lay); for (const fn of this.listeners) fn(icao, lay); }
  on(fn) { this.listeners.add(fn); }
}

export class AirportManager {
  constructor(viewer, airports, layoutStore, hooks = {}) {
    this.viewer = viewer;
    this.airports = airports;
    this.layoutStore = layoutStore;
    this.hooks = hooks;
    this.scenes = new Map();
    this.requested = new Map();
    this.synthetic = new Map(); // procedural layouts (cheap to keep; reused when an airport streams back in)
    this.lastScan = 0;
    this.focus = null;
    this.focusPoint = null;
    this.buildMarkers();
  }

  buildMarkers() {
    const P = this.viewer.scene.primitives;
    this.dots = P.add(new Cesium.BillboardCollection());
    this.labels = P.add(new Cesium.LabelCollection());
    const img = airportDot();
    for (const ap of this.airports.list) {
      if (!ap.runways.length) continue;
      const far = ap.size === 3 ? 3.2e6 : ap.size === 2 ? 6e5 : 1.5e5;
      const pos = Cesium.Cartesian3.fromDegrees(ap.lon, ap.lat, 30);
      const id = { type: "airport", icao: ap.icao };
      this.dots.add({
        position: pos, image: img, scale: ap.size === 3 ? 0.55 : 0.42, id,
        color: ap.size === 3 ? Cesium.Color.fromCssColorString("#ffd166") : Cesium.Color.fromCssColorString("#b8c4d6"),
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(9000, far), disableDepthTestDistance: 0,
        scaleByDistance: new Cesium.NearFarScalar(5e4, 1.2, 4e6, 0.6),
      });
      this.labels.add({
        position: pos, text: ap.iata || ap.icao, id, font: `${ap.size === 3 ? 700 : 600} ${ap.size === 3 ? 13 : 11.5}px "IBM Plex Sans", system-ui, sans-serif`,
        fillColor: ap.size === 3 ? Cesium.Color.fromCssColorString("#ffe3a3") : Cesium.Color.fromCssColorString("#d6deea"),
        outlineColor: Cesium.Color.fromBytes(5, 8, 14, 230), outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cesium.Cartesian2(0, -12), verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(9000, far * 0.8), disableDepthTestDistance: 0,
      });
    }
  }

  focusPointNow() {
    const scene = this.viewer.scene, cam = scene.camera;
    const c = new Cesium.Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight * 0.55);
    const p = cam.pickEllipsoid(c, scene.globe.ellipsoid);
    const carto = p ? Cesium.Cartographic.fromCartesian(p) : cam.positionCartographic;
    return { lat: carto.latitude / D2R, lon: carto.longitude / D2R, camH: cam.positionCartographic.height, camLat: cam.positionCartographic.latitude / D2R, camLon: cam.positionCartographic.longitude / D2R };
  }

  update(now, night) {
    if (now - this.lastScan > 400) { this.lastScan = now; this.scan(now); }
    updateSurface(now, night); // wetness / puddles / snow / sky colours for every scene's surfaces
    const cam = this.viewer.scene.camera;
    for (const sc of this.scenes.values()) sc.scene.update(now, cam, night);
  }

  /**
   * True while the camera is in a fast transition (camera-mode ease, flyTo, hard zoom): the view
   * sweeps over many airports it will never stop at, so building their scenes (and switching the
   * focused airport, which drives ground ops / city life / METAR) would only stall the main thread.
   */
  inTransit(now, f) {
    const p = this.prevCam;
    this.prevCam = { t: now, lat: f.camLat, lon: f.camLon, h: f.camH };
    if (this.hooks.busy?.()) return true;
    if (!p || now - p.t > 3000) return false;
    const dt = Math.max(0.05, (now - p.t) / 1000);
    const v = Math.hypot(dist(p.lat, p.lon, f.camLat, f.camLon), f.camH - p.h) / dt;
    return v > Math.max(3000, f.camH * 1.5);
  }

  scan(now) {
    const f = this.focusPointNow();
    this.focusPoint = f;
    const transit = this.inTransit(now, f);
    this.transit = transit;
    const H = f.camH;
    const wanted = new Map();
    if (H < 160000) {
      const r = clamp(H * 1.6, 18000, 140000);
      const minSize = H < 25000 ? 1 : 2;
      const list = [...this.airports.nearby(f.lat, f.lon, r, minSize), ...this.airports.nearby(f.camLat, f.camLon, r * 0.6, minSize)];
      list.sort((a, b) => a.d - b.d);
      for (const { ap } of list) {
        if (wanted.size >= 7) break;
        if (ap.runways.length) wanted.set(ap.icao, ap);
      }
    }
    let created = 0;
    for (const ap of wanted.values()) {
      let sc = this.scenes.get(ap.icao);
      if (!sc) {
        // no new builds mid-transition; at most MAX_NEW per scan once settled (nearest first)
        if (transit || created >= MAX_NEW_PER_SCAN) continue;
        created++;
        sc = { scene: new AirportScene(this.viewer, ap), ap, lastWanted: now };
        this.scenes.set(ap.icao, sc);
        const cached = this.layoutStore.get(ap.icao) || this.synthetic.get(ap.icao);
        if (cached) sc.scene.setLayout(cached);
        sc.retryOsm = !!cached?.synthetic && ap.size >= 2; // procedural stand-in: try OSM again once
      }
      sc.lastWanted = now;
      const d = dist(f.lat, f.lon, ap.lat, ap.lon);
      if ((!sc.scene.layout || sc.retryOsm) && (d < 45000 || H < 30000) && !this.requested.has(ap.icao)) {
        sc.retryOsm = false;
        this.loadLayout(ap);
      }
    }
    for (const [icao, sc] of this.scenes) {
      if (!wanted.has(icao) && now - sc.lastWanted > 15000) { sc.scene.destroy(); this.scenes.delete(icao); }
    }
    // focused airport (drives the airport panel, METAR and simulated ground ops)
    if (transit) return; // keep the current focus until the camera settles
    let focus = null;
    if (H < 60000) {
      const n = this.airports.nearest(f.lat, f.lon, Math.max(9000, Math.min(25000, H * 0.8)), 1);
      focus = n?.ap?.runways.length ? n.ap : null;
    }
    if (focus !== this.focus) { this.focus = focus; this.hooks.onFocus?.(focus); }
  }

  async loadLayout(ap) {
    if (this.requested.has(ap.icao)) return;
    this.requested.set(ap.icao, now());
    // always resolve the *current* scene: the one that requested the layout may have been
    // streamed out (destroyed) and rebuilt while the request was in flight
    const current = () => this.scenes.get(ap.icao)?.scene || null;
    const useSynthetic = () => {
      const sc = current();
      if (!sc || sc.layout) return; // streamed out (or already laid out): nothing to build
      let lay = this.synthetic.get(ap.icao);
      if (!lay) { lay = buildLayout(ap, null); this.synthetic.set(ap.icao, lay); }
      sc.setLayout(lay);
      this.hooks.onLayout?.(ap, lay, false);
    };
    if (ap.size < 2) { useSynthetic(); return; }
    const timer = setTimeout(useSynthetic, 9000);
    this.hooks.onStatus?.(`Building ${ap.icao} from OpenStreetMap…`);
    try {
      const bbox = runwayBBox(ap);
      const res = await fetch(`/api/airport/${ap.icao}/layout?bbox=${bbox.join(",")}`);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const osm = await res.json();
      if (!this.scenes.has(ap.icao)) {
        // streamed out while the request was in flight: skip the (heavy) layout build; the server
        // caches the OSM data, so a later visit refetches it cheaply
        clearTimeout(timer);
        this.requested.delete(ap.icao);
        return;
      }
      const lay = buildLayout(ap, osm);
      clearTimeout(timer);
      if (lay.synthetic) throw new Error("no OSM detail");
      this.layoutStore.set(ap.icao, lay);
      this.synthetic.delete(ap.icao);
      current()?.setLayout(lay);
      this.hooks.onLayout?.(ap, lay, true);
      this.hooks.onStatus?.(`${ap.icao}: ${lay.taxiways.length} taxiways, ${lay.stands.length} stands, ${lay.buildings.length} buildings (OSM)`);
    } catch (e) {
      clearTimeout(timer);
      useSynthetic();
      this.hooks.onStatus?.(`${ap.icao}: OSM layout unavailable (${e.message}) — using procedural layout`);
      // retry OSM later; the procedural layout stays cached meanwhile so a revisit is never bare
      setTimeout(() => this.requested.delete(ap.icao), 120000);
    }
  }

  sceneFor(icao) { return this.scenes.get(icao)?.scene || null; }
  /** palette passthrough (see setAirportPalette in airportScene.js); null restores the defaults */
  setPalette(overrides) { setAirportPalette(overrides); }
  getPalette() { return getAirportPalette(); }
}

const now = () => Date.now();
const MAX_NEW_PER_SCAN = 2; // AirportScene construction (runways + lights) per 400 ms scan
function runwayBBox(ap) {
  let s = ap.lat, n = ap.lat, w = ap.lon, e = ap.lon;
  for (const r of ap.runways) for (const end of r.ends) {
    s = Math.min(s, end.startLat); n = Math.max(n, end.startLat); w = Math.min(w, end.startLon); e = Math.max(e, end.startLon);
  }
  const pad = 0.012;
  return [s - pad, w - pad / Math.cos(ap.lat * D2R), n + pad, e + pad / Math.cos(ap.lat * D2R)].map(v => +v.toFixed(5));
}
