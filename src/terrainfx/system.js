// Shore detailing life cycle: follows the diorama airport (diorama on) or the focused / nearest
// airport when the camera is low and close (normal mode), asks the worker to place everything from
// the airport's OSM area + layout, and shows the instanced renderer while it is relevant.
import { R2D, dist } from "../core/geo.js";
import { areaFrame } from "../diorama/areaData.js";
import { ShoreRenderer } from "./renderer.js";
import { dropStaleCommands } from "../airport/staleCommands.js";

const NEAR_H = 8000;      // normal mode: camera height limit (m)
const NEAR_D = 12000;     // normal mode: horizontal distance to the airport (m)
const LAYOUT_WAIT = 7000; // ms to wait for the OSM layout before placing (pavement exclusion)
const RELEASE_H = 150000; // camera height (m) above which the hidden renderer is released

export class TerrainFX {
  constructor(radar) {
    this.radar = radar;
    this.viewer = radar.viewer;
    this.ctx = radar.ctx;
    this.worker = null;
    this.seq = 0;
    this.want = null;   // {ap, since}
    this.job = null;    // {id, icao, ap, layout, t0}
    this.cur = null;    // {icao, ap, layout, renderer, stats}
    this.failed = new Map();
    this.lastSlow = 0;
    this.enabled = true;
    try { this.enabled = localStorage.getItem("terrainfx") !== "off"; } catch { /* storage blocked */ }
    this._warned = false;
    this._onPre = () => {
      try { this.frame(); } catch (e) { if (!this._warned) { this._warned = true; console.warn("[terrainfx] frame", e); } }
    };
    this.viewer.scene.preRender.addEventListener(this._onPre);
  }

  setEnabled(v) {
    this.enabled = !!v;
    try { localStorage.setItem("terrainfx", v ? "on" : "off"); } catch { /* ignore */ }
    if (!v) this.drop();
  }

  getWorker() {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL("./placeWorker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = e => this.onResult(e.data);
    this.worker.onerror = e => { console.warn("[terrainfx] worker", e.message); this.job = null; };
    return this.worker;
  }

  // ---------------------------------------------------------------- per frame
  frame() {
    const now = performance.now();
    if (now - this.lastSlow > 600) { this.lastSlow = now; this.decide(now); }
    const r = this.cur?.renderer;
    if (r) {
      r.night = this.ctx.env ? this.ctx.env.night || 0 : 0;
      r.time = now / 1000;
    }
  }

  /** which airport (if any) gets detailed now, and is it visible? */
  decide(now) {
    if (!this.enabled) return;
    const dio = window.__diorama;
    const cam = this.viewer.scene.camera;
    const cc = cam.positionCartographic;
    const camLat = cc.latitude * R2D, camLon = cc.longitude * R2D, h = cc.height;
    let ap = null, visible = false;
    if (dio?.on && dio.ap) { ap = dio.ap; visible = true; }
    else if (h < NEAR_H) {
      const f = this.radar.state?.focusAirport;
      if (f && dist(camLat, camLon, f.lat, f.lon) < NEAR_D) ap = f;
      else ap = this.ctx.airports?.nearest(camLat, camLon, NEAR_D, 1)?.ap || null;
      visible = !!ap;
    }
    if (this.cur?.renderer) this.cur.renderer.show = visible && this.cur.icao === ap?.icao;
    // camera gone to the globe view: free the hidden renderer's GPU buffers (placed again on return)
    if (!ap && this.cur && h > RELEASE_H) this.drop();
    if (!ap) { this.want = null; return; }
    if (this.cur?.icao === ap.icao) {
      // the real OSM layout arrived after placing: redo once so nothing sits on a taxiway
      const lay = this.layoutOf(ap);
      if (lay && lay !== this.cur.layout && !lay.synthetic && (!this.cur.layout || this.cur.layout.synthetic) && !this.job) this.start(ap, lay);
      return;
    }
    if (this.job?.icao === ap.icao) return;
    if (!this.want || this.want.ap !== ap) { this.want = { ap, since: now }; return; }
    if (now - (this.failed.get(ap.icao) || -1e9) < 90000) return;
    const lay = this.layoutOf(ap);
    const waited = now - this.want.since;
    if (waited < 1200) return; // camera just passing by
    if ((!lay || lay.synthetic) && waited < LAYOUT_WAIT) return;
    this.start(ap, lay);
  }

  layoutOf(ap) {
    return this.ctx.layoutStore?.get(ap.icao) || this.ctx.apMgr?.sceneFor?.(ap.icao)?.layout || null;
  }

  start(ap, lay) {
    const id = ++this.seq;
    const job = {
      ap: { lat: ap.lat, lon: ap.lon },
      runways: (ap.runways || []).filter(r => r.a && r.b).map(r => ({ a: [r.a[0], r.a[1]], b: [r.b[0], r.b[1]], w: r.widthM || 45 })),
      twys: (lay?.taxiways || []).filter(t => t.pts?.length >= 2).map(t => ({ pts: t.pts.map(p => [p[0], p[1]]), w: t.w || 20 })),
      aprons: (lay?.aprons || []).filter(a => a?.length >= 3).map(a => a.map(p => [p[0], p[1]])),
    };
    if (lay?.osmRunways) for (const r of lay.osmRunways) {
      if (r.pts?.length >= 2) job.twys.push({ pts: r.pts.map(p => [p[0], p[1]]), w: (r.w || 45) + 10 });
    }
    this.job = { id, icao: ap.icao, ap, layout: lay, t0: performance.now() };
    this.getWorker().postMessage({ t: "build", id, icao: ap.icao, bbox: areaFrame(ap).box, job });
  }

  onResult(m) {
    const job = this.job;
    if (!job || m.id !== job.id) return;
    this.job = null;
    if (m.t === "err") {
      console.warn(`[terrainfx] ${job.icao}: ${m.err}`);
      this.failed.set(job.icao, performance.now());
      return;
    }
    try {
      this.drop();
      const renderer = new ShoreRenderer(this.viewer.scene, { lat: job.ap.lat, lon: job.ap.lon }, m.res);
      this.viewer.scene.primitives.add(renderer);
      this.cur = { icao: job.icao, ap: job.ap, layout: job.layout, renderer, stats: { ...m.res.stats, totalMs: Math.round(performance.now() - job.t0) } };
    } catch (e) {
      console.warn("[terrainfx] build failed", e);
      this.failed.set(job.icao, performance.now());
    }
  }

  drop() {
    if (!this.cur) return;
    try { this.viewer.scene.primitives.remove(this.cur.renderer); } catch { /* gone */ }
    this.cur = null;
    dropStaleCommands(this.viewer.scene);
  }

  get info() {
    const c = this.cur;
    return {
      enabled: this.enabled, busy: this.job?.icao || null,
      icao: c?.icao || null, show: !!c?.renderer?.show, drawn: c?.renderer?.drawn || 0, failed: !!c?.renderer?.failed,
      lod: c ? Object.fromEntries(Object.entries(c.renderer.lod).map(([k, v]) => [k, Math.round(v.maxDist)])) : null,
      stats: c?.stats || null,
    };
  }
}

