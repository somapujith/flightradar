// "My location — flights near me" controller: owns the settings, the location (browser geolocation
// a few seconds after load — once; a refusal is remembered — or on request, manual pick on the globe,
// airport/city search), the marker, the 1 Hz nearby scan, overhead alerts, the 5 s proximity banner,
// camera fly-to and the sky view.
import { loadSettings, saveSettings, locate, placeLabel } from "./location.js";
import { LocationMarker } from "./marker.js";
import { NearPanel, ICON } from "./panel.js";
import { SkyView } from "./skyview.js";
import { ProximityBanner } from "./banner.js";
import { scanNearby, alertWorthy, alertText, distM, bearingDeg } from "./nearby.js";

const D2R = Math.PI / 180;
const AWAY_M = 120000;          // camera focus farther than this from the user: traffic may not be loaded
const PRIVACY_NEAR_M = 30000;   // live view requests this close to the user are coarsened (see wrapLiveView)
const AUTO_LOCATE_MS = 3500;    // ask for the browser location this long after install
const NEAR_M = 25000;           // proximity banner: within this distance now…
const NEAR_LOOKAHEAD_S = 300;   // …or passing within it in the next 5 min on the current track
const NEAR_EVERY_MS = 5000;     // proximity check cadence (never per frame)
const NEAR_REPEAT_MS = 30 * 60e3;
const NEAR_GAP_MS = 60e3;            // min time between banners (busy approach paths stay calm)…
const NEAR_GAP_OVERHEAD_MS = 20e3;   // …or this when the aircraft is ~overhead
const NEAR_OVERHEAD_M = 5000;

export class NearMe {
  constructor(R) {
    this.R = R; this.C = R.Cesium; this.viewer = R.viewer; this.ctx = R.ctx; this.api = R.api;
    this.s = loadSettings();
    this.status = this.s.loc ? "list" : "intro";
    this.rows = [];
    this.byId = new Map();
    this.alerted = new Map(); // id -> time of last alert
    this.lastAlert = 0;
    this.picking = false;
    this.locating = false;

    this.marker = new LocationMarker(R);
    this.marker.setRings(this.s.rings);
    this.marker.setHighlight(this.s.radiusKm);
    this.marker.set(this.s.loc);

    this.panel = new NearPanel((a, arg) => this.act(a, arg));
    this.panel.setSearchSource(q => this.searchPlaces(q));
    this.sky = new SkyView(R, {
      loc: () => this.s.loc,
      candidates: () => this.skyCandidates(),
      describe: id => this.describe(id),
      onChange: on => { this.marker.suspend(on); this.paintHeader(); this.dockBtn.classList.toggle("nm-sky", on); },
    });

    this.mountDock();
    this.bindKeys();
    this.bindPick();
    this.wrapLiveView();
    this.api.on?.("select", id => { if (id && this.sky.active) this.sky.setTarget(id); this.refresh(); });
    this.api.on?.("mode", () => { this.alerted.clear(); this.refresh(); });

    this.banner = new ProximityBanner(id => this.api.select?.(id, true));
    this.near = new Map(); // id -> time of last proximity banner

    this.timer = setInterval(() => this.tick(), 1000);
    this.nearTimer = setInterval(() => this.checkProximity(), NEAR_EVERY_MS);
    if (this.s.open) this.toggle(true, { noFly: true });
    setTimeout(() => this.autoLocate(), AUTO_LOCATE_MS);
  }

  // ---------------------------------------------------------------- automatic location (once per load)
  /**
   * Browser geolocation only (never IP lookup). Already granted -> just use it; "prompt" -> ask once;
   * denied / dismissed -> remembered (s.geoRefused) so we do not nag on every load: the dock button / H
   * stays as the manual retry. Skipped when the user picked a place by hand or chose "Forget".
   */
  async autoLocate() {
    const s = this.s;
    if (s.geoRefused || s.autoOff || this.locating || (s.loc && s.loc.src !== "gps")) return;
    if (!window.isSecureContext || !navigator.geolocation) return;
    let state = "prompt";
    try { state = (await navigator.permissions?.query?.({ name: "geolocation" }))?.state || "prompt"; } catch { /* old browser: just ask */ }
    if (state === "denied") { s.geoRefused = true; this.persist(); return; }
    this.locating = true;
    try {
      const p = await locate();
      if (this.s.loc && this.s.loc.src !== "gps") return; // user set one by hand meanwhile
      this.setLocation({ ...p, src: "gps" }, { auto: true });
    } catch (e) {
      if (e.kind === "denied") { s.geoRefused = true; this.persist(); }
      // the user clicked "Use my location" while this request was pending: show them why it failed
      if (this.status === "locating" && !this.s.loc) { this.status = "error"; this.err = e; this.render(); }
    } finally { this.locating = false; if (this.status === "locating") { this.status = this.s.loc ? "list" : "intro"; this.render(); } }
  }

  // ---------------------------------------------------------------- proximity banner (every 5 s)
  checkProximity() {
    const L = this.s.loc;
    if (!L || !this.ctx.layer || this.sky.active) return;
    const now = Date.now();
    for (const [id, t] of this.near) if (now - t > NEAR_REPEAT_MS) this.near.delete(id);
    // 100 km: a cruising jet covers ~75 km in the 5 min look-ahead
    const rows = scanNearby(this.ctx.layer.entries, L, 100000, { airborneOnly: true, limit: 400 });
    let best = null;
    for (const r of rows) {
      if (r.gnd || this.near.has(r.id)) continue;
      const close = r.d <= NEAR_M || (r.tCpa > 0 && r.tCpa <= NEAR_LOOKAHEAD_S && r.cpa <= NEAR_M);
      if (!close) continue;
      if (!best || r.d < best.d) best = r; // several at once: one banner (the nearest)
    }
    if (!best) return;
    // aircraft not shown because of the gap stay eligible for a later banner
    const gap = best.d <= NEAR_OVERHEAD_M ? NEAR_GAP_OVERHEAD_MS : NEAR_GAP_MS;
    if (now - (this.lastBanner || 0) < gap) return;
    this.lastBanner = now;
    this.near.set(best.id, now);
    this.banner.show(best);
  }

  // ---------------------------------------------------------------- dock + keys
  mountDock() {
    const b = document.createElement("button");
    b.id = "nm-dock-btn";
    b.className = "nm-dock-btn"; // stable hook for the dock / "More" menu: stays in the main dock
    b.setAttribute("aria-label", "Flights near me");
    b.dataset.tip = "Flights near me (H)";
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = ICON.loc;
    b.addEventListener("click", () => this.toggle());
    this.dockBtn = b;
    const place = () => {
      const dock = document.getElementById("addon-dock");
      if (dock) { if (b.parentElement !== dock) { dock.appendChild(b); b.classList.remove("nm-dock-float"); } }
      else if (!b.isConnected) { b.classList.add("nm-dock-float"); document.body.appendChild(b); }
      if (this.panel.open) this.panel.mount();
    };
    place();
    let n = 0;
    const re = setInterval(() => { place(); if (++n > 10) clearInterval(re); }, 1500);
  }

  bindKeys() {
    const typing = t => t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || ""));
    window.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || typing(e.target) || typing(document.activeElement)) return;
      if (e.key === "h" || e.key === "H") { e.preventDefault(); this.toggle(); }
      else if (e.key === "Escape" && this.picking) { e.stopImmediatePropagation(); this.act("cancelPick"); }
    }, true);
  }

  toggle(v = !this.panel.open, opt = {}) {
    this.panel.show(v);
    this.dockBtn.setAttribute("aria-pressed", String(v));
    this.dockBtn.classList.toggle("on", v);
    this.s.open = v; this.persist();
    if (!v) { if (this.picking) this.endPick(); return; }
    this.render();
    // opening with a remembered location: bring the camera over if it is elsewhere
    if (this.s.loc && !opt.noFly && this.awayFromHome() && !this.sky.active) this.flyHome();
    this.tick();
  }

  // ---------------------------------------------------------------- actions
  act(a, arg) {
    switch (a) {
      case "close": this.toggle(false); break;
      case "locate": this.s.geoRefused = false; this.s.autoOff = false; this.persist(); this.useGps(); break;
      case "manual": this.startPick(); break;
      case "cancelPick": this.endPick(); this.status = this.s.loc ? "list" : "intro"; this.render(); break;
      case "pickAirport": {
        const ap = this.ctx.airports?.get(arg);
        if (ap) this.setLocation({ lat: ap.lat, lon: ap.lon, acc: null, src: "airport", label: ap.city ? `${ap.city}${ap.iata ? ` (${ap.iata})` : ""}` : ap.name });
        break;
      }
      case "fly": if (this.s.loc) this.flyHome(); break;
      case "sky": this.toggleSky(); break;
      case "radius": this.s.radiusKm = +arg; this.marker.setHighlight(this.s.radiusKm); this.persist(); this.render(); this.tick(); break;
      case "airborne": this.s.airborne = !this.s.airborne; this.persist(); this.render(); this.tick(); break;
      case "rings": this.s.rings = !this.s.rings; this.marker.setRings(this.s.rings); this.persist(); this.render(); break;
      case "alerts":
        this.s.alerts = !this.s.alerts; this.persist(); this.render();
        this.api.toast?.(this.s.alerts ? `Overhead alerts on — you'll get a heads-up when a low aircraft is about to pass within ${3} km` : "Overhead alerts off", 3200);
        break;
      case "forget": this.forget(); break;
      case "select": if (arg) { if (this.sky.active) this.sky.setTarget(arg); else this.api.select?.(arg, true); } break;
    }
  }

  async useGps() {
    this.endPick();
    if (this.locating) { this.status = "locating"; this.render(); return; } // automatic request in flight
    this.locating = true;
    this.status = "locating"; this.render();
    try {
      const p = await locate();
      this.setLocation({ ...p, src: "gps" });
    } catch (e) {
      if (e.kind === "denied") { this.s.geoRefused = true; this.persist(); }
      this.status = "error"; this.err = e;
      this.render();
    } finally { this.locating = false; }
  }

  setLocation(loc, opt = {}) {
    this.endPick();
    loc.label = loc.label || placeLabel(this.ctx.airports, loc.lat, loc.lon);
    loc.t = Date.now();
    const prev = this.s.loc;
    this.s.loc = loc;
    this.persist();
    this.marker.set(loc);
    const first = !prev;
    this.alerted.clear();
    this.near.clear();
    this.status = "list";
    if (opt.auto) {
      // silent: no panel; bring the camera over only the first time (so live traffic there loads)
      this.render();
      if (first && !this.sky.active && this.ctx.camCtl?.mode === "free") { this.flyHome(); this.api.toast?.(`Showing flights near you — ${loc.label}`, 3200); }
      setTimeout(() => this.checkProximity(), first ? 6000 : 1500);
      return;
    }
    if (this.sky.active) this.sky.stop(false);
    if (!this.panel.open) this.toggle(true, { noFly: true }); else this.render();
    this.flyHome();
    this.api.toast?.(`Location set: ${loc.label}`, 2600);
    this.tick();
  }

  forget() {
    if (this.sky.active) this.sky.stop(true);
    this.s.loc = null;
    this.s.autoOff = true; // "forget" also means: don't fetch it again automatically on the next load
    this.persist();
    this.banner.hide();
    this.marker.set(null);
    this.rows = []; this.byId.clear();
    this.status = "intro";
    this.render();
    this.api.toast?.("Location forgotten — removed from this browser", 2800);
  }

  persist() { saveSettings(this.s); }

  // ---------------------------------------------------------------- manual pick on the globe
  startPick() {
    if (this.sky.active) this.sky.stop(true);
    this.picking = true;
    document.body.classList.add("nm-picking");
    this.status = "pick"; this.render();
  }
  endPick() {
    this.picking = false;
    document.body.classList.remove("nm-picking");
  }
  bindPick() {
    const canvas = this.viewer.scene.canvas;
    let down = null;
    canvas.addEventListener("pointerdown", e => { if (this.picking && e.button === 0) down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
    canvas.addEventListener("pointerup", e => {
      if (!this.picking || !down || e.button !== 0) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), dt = performance.now() - down.t;
      down = null;
      if (moved > 5 || dt > 700) return; // that was a drag of the map
      const r = canvas.getBoundingClientRect();
      const p = this.viewer.scene.camera.pickEllipsoid(new this.C.Cartesian2(e.clientX - r.left, e.clientY - r.top));
      if (!p) return;
      const c = this.C.Cartographic.fromCartesian(p);
      this.setLocation({ lat: c.latitude / D2R, lon: c.longitude / D2R, acc: null, src: "manual" });
    });
    // clicking the marker opens the panel
    const h = new this.C.ScreenSpaceEventHandler(canvas);
    h.setInputAction(click => {
      if (this.picking || this.sky.active) return;
      const id = this.viewer.scene.pick(click.position)?.id;
      if (id?.type === "nearme" && !this.panel.open) this.toggle(true, { noFly: true });
    }, this.C.ScreenSpaceEventType.LEFT_CLICK);
  }
  searchPlaces(q) {
    const res = this.ctx.airports?.search?.(q, 30) || [];
    // big airports / cities first
    return res.sort((a, b) => (b.size || 0) - (a.size || 0) || (b.scheduled ? 1 : 0) - (a.scheduled ? 1 : 0)).slice(0, 7);
  }

  // ---------------------------------------------------------------- camera
  awayFromHome() {
    const L = this.s.loc, fp = this.ctx.apMgr?.focusPoint;
    if (!L) return false;
    if (!fp) return true;
    return distM(L.lat, L.lon, fp.lat, fp.lon) > AWAY_M || fp.camH > 400000;
  }

  /** Oblique view (~40 km wide) over the user's area; looks toward the nearest big airport if any. */
  flyHome(duration = 2.8) {
    const L = this.s.loc;
    if (!L) return;
    if (this.sky.active) this.sky.stop(false);
    const C = this.C, scene = this.viewer.scene, cam = scene.camera;
    this.ctx.camCtl?.setMode("free");
    scene.screenSpaceCameraController.enableInputs = true;
    const ap = this.ctx.airports?.nearby?.(L.lat, L.lon, 45000, 3)?.[0];
    const heading = ap && ap.d > 4000 ? bearingDeg(L.lat, L.lon, ap.ap.lat, ap.ap.lon) : 0;
    const range = 36000, pitch = -38;
    // keep the user centred in the screen area not covered by this panel
    const w = scene.canvas.clientWidth || 1440;
    const inset = this.panel.open ? (this.panel.el.getBoundingClientRect().width || 0) + 72 : 0;
    const mPerPx = (2 * range * Math.tan(30 * D2R)) / w;
    const side = (inset / 2) * mPerPx, rb = (heading + 90) * D2R;
    const ky = 6371008.8 * D2R, kx = Math.cos(L.lat * D2R) * ky;
    const lat = L.lat + (Math.cos(rb) * side) / ky, lon = L.lon + (Math.sin(rb) * side) / kx;
    cam.flyToBoundingSphere(new C.BoundingSphere(C.Cartesian3.fromDegrees(lon, lat, 0), 1), {
      offset: new C.HeadingPitchRange(heading * D2R, pitch * D2R, range), duration,
    });
  }

  toggleSky() {
    if (!this.s.loc) return;
    if (this.sky.active) { this.sky.stop(true); return; }
    this.refreshRows(Math.max(this.s.radiusKm, 50));
    if (this.sky.start()) this.api.toast?.("Sky view — drag to look around, Esc to return", 2600);
  }
  skyCandidates() {
    if (!this.s.loc) return [];
    if (!this.skyRows || performance.now() - this.skyRowsT > 900) {
      this.skyRows = scanNearby(this.ctx.layer.entries, this.s.loc, Math.max(this.s.radiusKm, 50) * 1000, { airborneOnly: true, limit: 40 });
      this.skyRowsT = performance.now();
    }
    return this.skyRows;
  }
  describe(id) {
    const L = this.s.loc, e = this.ctx.layer.entries.get(id);
    if (!L || !e) return null;
    return scanNearby(new Map([[id, e]]), L, 2e6, {})[0] || null;
  }

  // ---------------------------------------------------------------- privacy: coarsen the live view
  /**
   * main.js asks the server for live traffic around the camera focus; the server forwards that point
   * to adsb.lol / FR24. When the focus is near the user's own location (fly-to, sky view) we send a
   * coarse 0.2° grid point with a larger radius instead, so the precise spot never leaves the browser.
   */
  wrapLiveView() {
    const live = this.ctx.live;
    if (!live || live.__nmWrapped || typeof live.setView !== "function") return;
    const orig = live.setView.bind(live);
    live.setView = (lat, lon, r) => {
      const L = this.s.loc;
      if (L && Number.isFinite(lat) && distM(lat, lon, L.lat, L.lon) < PRIVACY_NEAR_M) {
        lat = Math.round(L.lat * 5) / 5; lon = Math.round(L.lon * 5) / 5;
        r = Math.max(r || 0, 70); // km: grid cell offset (≤ 12 km) + the 50 km rings
      }
      return orig(lat, lon, r);
    };
    live.__nmWrapped = true;
  }

  // ---------------------------------------------------------------- 1 Hz tick
  refreshRows(km = this.s.radiusKm) {
    const L = this.s.loc;
    if (!L || !this.ctx.layer) { this.rows = []; return this.rows; }
    // alerts look at least 20 km around even with a small list radius
    const scanKm = Math.max(km, this.s.alerts ? 20 : 0);
    const all = scanNearby(this.ctx.layer.entries, L, scanKm * 1000, { airborneOnly: false, limit: 400 });
    this.byId.clear();
    for (const r of all) this.byId.set(r.id, r);
    const lim = km * 1000;
    this.rows = all.filter(r => r.d <= lim && (!this.s.airborne || !r.gnd)).slice(0, 60);
    return all;
  }

  tick() {
    if (!this.s.loc) return;
    if (!this.panel.open && !this.s.alerts) return;
    const all = this.refreshRows();
    if (this.s.alerts) this.checkAlerts(all);
    if (this.panel.open && this.status === "list") {
      this.panel.update(this.rows, {
        radiusKm: this.s.radiusKm, mode: this.api.mode, selected: this.api.selected,
        away: this.awayFromHome() && !this.sky.active,
      });
    }
  }
  refresh() { if (this.panel.open) this.tick(); }

  checkAlerts(all) {
    const now = Date.now();
    for (const [id, t] of this.alerted) if (now - t > 20 * 60e3) this.alerted.delete(id);
    if (now - this.lastAlert < 6000) return;
    for (const r of all) {
      if (!alertWorthy(r) || this.alerted.has(r.id)) continue;
      this.alerted.set(r.id, now);
      this.lastAlert = now;
      this.api.toast?.(alertText(r), 7000);
      this.dockBtn.classList.add("nm-ping");
      setTimeout(() => this.dockBtn.classList.remove("nm-ping"), 2400);
      break; // one at a time
    }
  }

  // ---------------------------------------------------------------- render
  render() {
    const v = this.status === "error" ? "error" : this.picking ? "pick" : this.status === "locating" ? "locating" : this.s.loc ? "list" : "intro";
    this.panel.setView(v, { message: this.err?.message, kind: this.err?.kind, canCancel: !!this.s.loc });
    this.panel.setControls(this.s);
    this.paintHeader();
  }
  paintHeader() {
    this.panel.setHeader(this.s.loc, this.s.loc?.label || "", this.sky.active);
  }

  // automation / debugging surface
  get publicApi() {
    const self = this;
    return {
      open: () => self.toggle(true), close: () => self.toggle(false), toggle: () => self.toggle(),
      locate: () => self.useGps(), pick: () => self.startPick(),
      set: (lat, lon, label) => self.setLocation({ lat, lon, acc: null, src: "manual", label }),
      forget: () => self.forget(), flyHome: () => self.flyHome(),
      sky: on => (on === false ? self.sky.stop(true) : self.sky.active ? null : self.toggleSky()),
      setRadius: km => self.act("radius", km), setAlerts: v => { if (!!v !== self.s.alerts) self.act("alerts"); },
      get rows() { return self.rows; }, get settings() { return { ...self.s }; },
      get skyState() { const k = self.sky; return { active: k.active, flying: k.flying, target: k.targetId, yaw: k.yaw, pitch: k.pitch, tracking: k.tracking }; },
      _self: self,
    };
  }
}
