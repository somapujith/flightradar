// Drone cam: the camera rides above and slightly behind the selected aircraft, looking down
// and forward along its track, so the terrain / airports / cities it flies over scroll beneath
// it in real time. Driven from scene.preUpdate with the same render entry the aircraft layer
// draws (window.__radar.ctx.layer.entry(id)); allocation-free per frame.
//
// Presets: 1 = map (straight down from ~2 km) · 2 = classic drone (~45°) · 3 = low chase beside
// the wing. Mouse: wheel = height/distance, drag = orbit (yaw / pitch), double-click = reset.
import { Cartesian3, Cartographic, Frame, Damp, Pose, applyPose, clamp, lerp, smoothstep, angDiff, norm360, gcDist, D2R, R2D, WGS84 } from "./math.js";
import { Transition } from "./transition.js";
import { targetOf, metaOf } from "./shots.js";
import { shortCity, shortName, fmtNum } from "./context.js";

/** pitch: camera look-down angle (deg) · alpha: how far below the frame centre the aircraft sits (deg) · yaw: orbit offset from the track */
export const PRESETS = {
  1: { key: "map", name: "Map", pitch: 89.3, alpha: 0.5, yaw: 0 },
  2: { key: "drone", name: "Drone", pitch: 45, alpha: 6, yaw: 0 },
  3: { key: "chase", name: "Chase", pitch: 5, alpha: 3, yaw: 58 },
};
const FOV = 60;
const LOST_S = 1.2;

const sT = new Cartesian3(), sD = new Cartesian3(), sU = new Cartesian3(), sR = new Cartesian3(), sC = new Cartographic();
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

export class Drone {
  constructor(D, ui) {
    this.D = D; this.ui = ui;
    this.active = false; this.id = null;
    this.P = new Pose(); this.dest = new Pose();
    this.trans = new Transition(); this.flying = false;
    this.F = new Frame();
    // critically damped springs: heading (unwrapped), framing parameters, camera offset
    this.dH = new Damp(0.9);
    this.dR = new Damp(1.1); this.dPitch = new Damp(0.5); this.dYaw = new Damp(0.45); this.dAlpha = new Damp(0.5);
    this.dBank = new Damp(1.0); this.dG = new Damp(1.4);
    this.ox = new Damp(0.3); this.oy = new Damp(0.3); this.oz = new Damp(0.3);
    this.preset = 2; this.uYaw = 0; this.uPitch = 0; this.zoom = 1;
    this.hU = 0;
    this.lb = false;
    this.gA = null; this.gCam = null; this.gLast = 0;
    this.offset = null; // optional pose offset provider fn(P, entry, dt, drone), e.g. camera shake (src/post)
    this.frame = this.frame.bind(this);
    this.installInput();
  }

  // ------------------------------------------------------------------ lifecycle
  start(id) {
    const D = this.D;
    const e = id && D.layer.entry(id);
    if (!e || e.lat == null) { D.api?.toast?.("Drone cam: that aircraft is not visible right now", 2500); return false; }
    if (this.active) { this.retarget(id); return true; }
    this.active = true;
    this.id = id;
    D.camCtl.setMode("free");
    D.scene.screenSpaceCameraController.enableInputs = false;
    this.prevLabels = D.R.state.labels;
    D.R.state.labels = false;
    this.uYaw = 0; this.uPitch = 0; this.zoom = 1;
    this.lost = 0; this.drag = null;
    this.last = performance.now();
    this.lastUi = 0; this.lastPlace = 0; this.gT = 0;
    this.gA = null; this.gCam = null; this.gLast = e.gnd ? e.h : 0;
    this.resetSprings(e);
    this.removeFrame = D.scene.preUpdate.addEventListener(this.frame);
    this.flyIn(e, true);
    this.ui.setDrone(true, this.preset);
    this.ui.setLetterbox(this.lb);
    this.markCard();
    this.tickUi(e, true);
    return true;
  }

  stop(keepCamera, msg) {
    if (!this.active) return;
    const D = this.D;
    this.active = false;
    this.removeFrame?.(); this.removeFrame = null;
    this.trans.active = false; this.flying = false; this.drag = null;
    D.R.state.labels = this.prevLabels ?? true;
    this.ui.setDrone(false);
    this.ui.setLetterbox(false);
    const ssc = D.scene.screenSpaceCameraController, cam = D.scene.camera;
    if (!keepCamera) {
      cam.frustum.fov = FOV * D2R;
      ssc.enableInputs = true;
    } else ssc.enableInputs = ssc.enableInputs || D.camCtl.mode === "free" || D.camCtl.mode === "follow" || D.camCtl.mode === "chase";
    this.id = null;
    this.markCard();
    if (msg) D.api?.toast?.(msg, 3000);
  }

  /** switch to another aircraft with a short camera flight */
  retarget(id) {
    if (!this.active || !id) return false;
    if (id === this.id) return true;
    const e = this.D.layer.entry(id);
    if (!e || e.lat == null) return false;
    this.id = id;
    this.lost = 0;
    this.gA = null; this.gCam = null; this.gLast = e.gnd ? e.h : 0;
    this.resetSprings(e);
    this.flyIn(e, false);
    this.markCard();
    this.tickUi(e, true);
    return true;
  }

  setPreset(n) {
    if (!PRESETS[n] || !this.active) return;
    this.preset = n;
    this.uYaw = 0; this.uPitch = 0; this.zoom = 1;
    this.ui.dronePreset(n);
  }
  reset() { if (this.active) { this.uYaw = 0; this.uPitch = 0; this.zoom = 1; } }
  toggleLetterbox() { this.lb = !this.lb; this.ui.setLetterbox(this.lb); }

  resetSprings(e) {
    this.hU = Number.isFinite(e.hdg) ? e.hdg : 0;
    for (const d of [this.dH, this.dR, this.dPitch, this.dYaw, this.dAlpha, this.dBank, this.dG, this.ox, this.oy, this.oz]) d.ok = false;
  }

  flyIn(e, first) {
    const D = this.D, cam = D.scene.camera;
    this.compute(0, this.dest, e);
    const c = cam.positionCartographic;
    const dist = gcDist(c.latitude * R2D, c.longitude * R2D, e.lat, e.lon);
    // ~1.5 s when the aircraft is nearby, a little longer across continents
    const dur = clamp(1.5 + 0.9 * Math.log10(Math.max(1, dist / 40000)), 1.5, first ? 4 : 3);
    this.trans.start(cam, this.dest, performance.now(), { dur });
    this.flying = true;
  }

  /** flight card Drone / Overview toggle state */
  markCard() {
    for (const b of document.querySelectorAll("[data-view]")) {
      const on = this.active && b.dataset.drone === String(this.id);
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }

  // ------------------------------------------------------------------ input
  installInput() {
    const canvas = this.D.scene.canvas;
    canvas.addEventListener("pointerdown", e => {
      if (!this.active || (e.button !== 0 && e.button !== 2)) return;
      this.drag = { x: e.clientX, y: e.clientY };
    });
    window.addEventListener("pointermove", e => {
      const d = this.drag;
      if (!d || !this.active) return;
      const pr = PRESETS[this.preset];
      this.uYaw += (e.clientX - d.x) * 0.25;
      this.uPitch = clamp(this.uPitch + (e.clientY - d.y) * 0.18, 2 - pr.pitch, 89.5 - pr.pitch);
      d.x = e.clientX; d.y = e.clientY;
    }, { passive: true });
    window.addEventListener("pointerup", () => { this.drag = null; });
    window.addEventListener("blur", () => { this.drag = null; });
    canvas.addEventListener("wheel", e => {
      if (!this.active) return;
      e.preventDefault();
      this.zoom = clamp(this.zoom * (e.deltaY > 0 ? 1.12 : 1 / 1.12), 0.22, 7);
    }, { passive: false });
    canvas.addEventListener("dblclick", () => { if (this.active) this.reset(); });
  }

  // ------------------------------------------------------------------ camera
  /** Ground height under a point: globe tile height when loaded, else the best guess we have. */
  sampleGround(e, cam) {
    const globe = this.D.scene.globe;
    if (e.gnd) this.gLast = e.h;
    let g = globe?.show ? globe.getHeight(Cartographic.fromDegrees(e.lon, e.lat, 0, sC)) : undefined;
    this.gA = g != null && Number.isFinite(g) ? g : (e.gnd ? e.h : this.gLast);
    const c = Cartographic.fromCartesian(cam, WGS84, sC);
    g = c && globe?.show ? globe.getHeight(c) : undefined;
    this.gCam = g != null && Number.isFinite(g) ? g : this.gA;
  }

  /** Writes the drone pose for entry e into P (advances the springs by dt). */
  compute(dt, P, e) {
    const D = this.D;
    const m = metaOf(D, e), S = Math.max(m.length, m.span);
    targetOf(D, this.id, sT);
    const pr = PRESETS[this.preset];
    const g = this.dG.step(e.gnd ? 1 : 0, dt); // 1 = on the ground (smoothed)
    const agl = e.gnd ? 0 : Math.max(0, e.h - (this.gA ?? 0));
    const sz = Math.pow(clamp(S, 8, 90) / 38, 0.6);
    let R;
    if (this.preset === 1) R = lerp(2000 + Math.min(agl, 12000) * 0.04, 800, g);
    else if (this.preset === 2) R = lerp(290 * sz * (1 + 2.4 * smoothstep(300, 10000, agl)), 160 * sz, g);
    else R = 2.4 * S + 30;
    R = this.dR.step(R * this.zoom, dt);
    const th = this.dPitch.step(clamp(pr.pitch + this.uPitch, 2, 89.5), dt);
    const al = this.dAlpha.step(pr.alpha, dt);
    const yaw = this.dYaw.step(pr.yaw + this.uYaw, dt);
    const hs = this.dH.step(this.hU, dt);
    // bank gently into turns (heading rate from the heading spring, deg/s)
    const bank = this.dBank.step(this.preset === 1 ? 0 : clamp(this.dH.v * 1.6, -6, 6), dt) * D2R;

    const hc = (hs + yaw) * D2R, el = clamp(th + al, 1, 89.7) * D2R, b = hc + Math.PI;
    const ce = Math.cos(el) * R;
    const x = this.ox.step(Math.sin(b) * ce, dt), y = this.oy.step(Math.cos(b) * ce, dt);
    let z = this.oz.step(Math.sin(el) * R, dt);
    // keep clear of the ground under the camera
    const base = e.h + m.groundOffset;
    const minZ = (this.gCam ?? this.gA ?? -1e4) + lerp(25, 3, g) - base;
    if (z < minZ) z = minZ;
    const F = this.F.at(sT);
    F.toWorld(x, y, z, P.p);
    // orientation: heading hc, pitch -th, no roll except the subtle bank
    const t = th * D2R, sh = Math.sin(hc), ch = Math.cos(hc), st = Math.sin(t), ct = Math.cos(t);
    F.vecToWorld(sh * ct, ch * ct, -st, sD);
    F.vecToWorld(sh * st, ch * st, ct, sU);
    if (Math.abs(bank) > 1e-4) {
      Cartesian3.cross(sD, sU, sR);
      const cb = Math.cos(bank), sb = Math.sin(bank);
      sU.x = sU.x * cb + sR.x * sb; sU.y = sU.y * cb + sR.y * sb; sU.z = sU.z * cb + sR.z * sb;
      Cartesian3.normalize(sU, sU);
    }
    Cartesian3.clone(sD, P.d); Cartesian3.clone(sU, P.u);
    P.fov = FOV;
    return e;
  }

  frame() {
    if (!this.active) return;
    const D = this.D, cam = D.scene.camera;
    const now = performance.now();
    const dt = clamp((now - this.last) / 1000, 0, 0.25);
    this.last = now;
    try {
      // another camera mode (or camCtl.setMode("free") from elsewhere) took the camera
      if (D.camCtl.mode !== "free" || D.scene.screenSpaceCameraController.enableInputs) { this.stop(true); return; }
      const e = D.layer.entry(this.id);
      if (!e || e.lat == null) {
        this.lost += dt;
        if (this.lost > LOST_S) this.stop(true, "Drone cam ended: the aircraft left the radar");
        return;
      }
      this.lost = 0;
      if (Number.isFinite(e.hdg)) this.hU += angDiff(this.hU, e.hdg);
      if (now - this.gT > 300) { this.gT = now; this.sampleGround(e, this.flying ? this.dest.p : this.P.p); }
      if (this.flying) {
        this.compute(dt, this.dest, e);
        if (this.trans.step(now, this.dest, this.P)) this.flying = false;
      } else this.compute(dt, this.P, e);
      if (this.offset) { try { this.offset(this.P, e, dt, this); } catch { this.offset = null; } }
      const p = this.P.p;
      if (Number.isFinite(p.x + p.y + p.z + this.P.d.x + this.P.u.x)) applyPose(cam, this.P);
      else this.resetSprings(e); // never hand Cesium a NaN pose
      if (now - this.lastUi > 250) { this.lastUi = now; this.tickUi(e, false); }
    } catch (err) {
      console.error("[tour] drone frame", err);
      this.stop(false);
    }
  }

  // ------------------------------------------------------------------ HUD
  tickUi(e, force) {
    const D = this.D, now = performance.now();
    if (force) {
      const d = D.describe(e);
      this.ui.droneInfo({ cs: d.cs, fl: d.fl, sub: [d.airline, d.type].filter(Boolean).join(" · "), route: d.from && d.to ? `${d.from}  →  ${d.to}` : "" });
      this.ui.dronePreset(this.preset);
    }
    this.ui.droneChips(chipsOf(e));
    if (force || now - this.lastPlace > 3000) { this.lastPlace = now; this.ui.dronePlace(this.placeOf(e)); }
  }

  /** "Over Hounslow" / "12 km NE of Reading (RDG)" from the nearest airport within 80 km */
  placeOf(e) {
    const n = this.D.airports?.nearest(e.lat, e.lon, 80000, 1);
    if (!n) return e.gnd ? "On the ground" : "Remote area · no airport within 80 km";
    const ap = n.ap, city = shortCity(ap.city), code = ap.iata || ap.icao;
    if (n.d < 3500) return `${e.gnd ? "At" : "Over"} ${shortName(ap)} (${code})${city && !shortName(ap).includes(city) ? ` · ${city}` : ""}`;
    const brg = norm360(Math.atan2(
      (e.lon - ap.lon) * Math.cos(ap.lat * D2R),
      e.lat - ap.lat) * R2D);
    const dir = COMPASS[Math.round(brg / 45) % 8];
    const km = n.d < 10000 ? (n.d / 1000).toFixed(1) : String(Math.round(n.d / 1000));
    return `${km} km ${dir} of ${city || shortName(ap)} (${code})`;
  }
}

function chipsOf(e) {
  const kt = Math.round(e.gs / 0.514444), hdg = `HDG ${String(Math.round(norm360(e.hdg)) % 360).padStart(3, "0")}°`;
  if (e.gnd) return `${e.phase_ || "On ground"}  ·  ${kt} KT  ·  ${hdg}`.toUpperCase();
  const alt = e.altFt >= 18000 ? `FL${String(Math.round(e.altFt / 100)).padStart(3, "0")}` : `${fmtNum(Math.round(e.altFt / 10) * 10)} FT`;
  const vs = Math.round((e.vs || 0) / 0.00508 / 10) * 10;
  return `${alt}  ·  ${kt} KT  ·  ${hdg}${Math.abs(vs) >= 100 ? `  ·  ${vs > 0 ? "+" : ""}${fmtNum(vs)} FPM` : ""}`;
}
