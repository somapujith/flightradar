// Sky view: the camera stands at the user's location ~2 m above the ground and looks up at the
// nearest / selected aircraft — like stepping outside. Own camera handling (scene.camera.setView
// every frame) with Cesium's mouse controls disabled; drag to look around, wheel to zoom, ←/→ to
// switch aircraft, Esc to return to the previous view. Any other camera mode / fly-to ends it.
import { compass, fmtDist, fmtAlt } from "./nearby.js";

const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const EYE_H = 2;
const norm360 = a => ((a % 360) + 360) % 360;
const angDiff = (a, b) => ((b - a) % 360 + 540) % 360 - 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export class SkyView {
  /** host: { loc(), candidates() -> rows (nearest first), describe(id) -> row|null, onChange(active) } */
  constructor(R, host) {
    this.R = R; this.C = R.Cesium; this.viewer = R.viewer; this.scene = R.viewer.scene; this.host = host;
    this.active = false; this.flying = false;
    this.yaw = 0; this.pitch = 25; this.fov = 70;
    this.tracking = true; this.targetId = null;
    this.drag = null; this.lastT = 0; this.lastUi = 0;
    const C = this.C;
    this.eye = new C.Cartesian3(); this.enu = new C.Matrix4(); this.inv = new C.Matrix4();
    this.d = new C.Cartesian3(); this.u = new C.Cartesian3(); this.v = new C.Cartesian3(); this.w = new C.Cartesian2();
    this.buildUi();
    this.bindInput();
    this.scene.preUpdate.addEventListener(() => this.frame());
  }

  // ---------------------------------------------------------------- lifecycle
  start(targetId) {
    const L = this.host.loc();
    if (!L) return false;
    const C = this.C, cam = this.scene.camera, ssc = this.scene.screenSpaceCameraController;
    const ctx = this.R.ctx;
    if (!this.active) {
      this.saved = { p: C.Cartesian3.clone(cam.positionWC), d: C.Cartesian3.clone(cam.directionWC), u: C.Cartesian3.clone(cam.upWC) };
    }
    this.selfCancel = true;
    ctx.camCtl?.setMode("free");
    cam.cancelFlight();
    this.selfCancel = false;
    this.lost = false; this.reclaim = false;
    ssc.enableInputs = false;
    this.active = true;
    C.Cartesian3.fromDegrees(L.lon, L.lat, EYE_H, C.Ellipsoid.WGS84, this.eye);
    C.Transforms.eastNorthUpToFixedFrame(this.eye, C.Ellipsoid.WGS84, this.enu);
    C.Matrix4.inverseTransformation(this.enu, this.inv);
    this.fov = 70; this.tracking = true;
    this.setTarget(targetId || this.pickDefault());
    // initial orientation: toward the target, else up toward the southern / northern sky
    const look = this.targetId && this.lookAt(this.targetId);
    if (look) { this.yaw = look[0]; this.pitch = clamp(look[1], 3, 85); } else { this.yaw = L.lat >= 0 ? 180 : 0; this.pitch = 28; }
    this.flying = true;
    // Cesium re-enables the mouse controls when any flight ends: take them back on the next frame.
    // A flight cancelled by somebody else (fly-to airport…) means the camera has been taken over.
    const done = () => { this.flying = false; this.myFlight = null; this.reclaim = true; };
    cam.flyTo({
      destination: this.eye,
      orientation: { heading: this.yaw * D2R, pitch: this.pitch * D2R, roll: 0 },
      duration: 2.4, easingFunction: C.EasingFunction.QUADRATIC_IN_OUT,
      complete: done,
      cancel: () => { done(); if (!this.selfCancel && this.active) this.lost = true; },
    });
    this.myFlight = cam._currentFlight || null;
    this.root.hidden = false;
    document.body.classList.add("nm-sky-on");
    this.host.onChange?.(true);
    return true;
  }

  /** restore: ease back to where the camera was before (Esc). false: someone else took the camera. */
  stop(restore = true) {
    if (!this.active) return;
    const C = this.C, cam = this.scene.camera, ssc = this.scene.screenSpaceCameraController;
    if (this.flying) { this.selfCancel = true; cam.cancelFlight(); this.selfCancel = false; }
    this.active = false; this.flying = false; this.drag = null; this.myFlight = null;
    this.root.hidden = true;
    document.body.classList.remove("nm-sky-on");
    cam.frustum.fov = 60 * D2R;
    if (restore) {
      ssc.enableInputs = true;
      cam.cancelFlight();
      const s = this.saved;
      if (s) cam.flyTo({ destination: s.p, orientation: { direction: s.d, up: s.u }, duration: 1.6, easingFunction: C.EasingFunction.QUADRATIC_IN_OUT });
    }
    this.host.onChange?.(false);
  }

  setTarget(id) {
    this.targetId = id || null;
    this.tracking = !!id;
    this.paintTarget(true);
  }
  cycle(dir) {
    const list = this.host.candidates().filter(r => !r.gnd);
    if (!list.length) return;
    const i = list.findIndex(r => r.id === this.targetId);
    const next = list[(i + dir + list.length) % list.length] || list[0];
    this.setTarget(next.id);
  }
  pickDefault() {
    const sel = this.R.api?.selected;
    if (sel && this.host.describe(sel)) return sel;
    const air = this.host.candidates().filter(r => !r.gnd);
    if (!air.length) return null;
    // nearest by slant range, preferring something above the horizon trees (elev > 4°)
    air.sort((a, b) => Math.hypot(a.d, a.altFt * 0.3048) - Math.hypot(b.d, b.altFt * 0.3048));
    return (air.find(r => r.elev > 4) || air[0]).id;
  }

  /** [yaw, pitch] (deg) from the eye to an aircraft, or null */
  lookAt(id) {
    const e = this.R.ctx.layer.entries.get(id);
    if (!e || !e.pos) return null;
    const v = this.C.Matrix4.multiplyByPoint(this.inv, e.pos, this.v);
    return [norm360(Math.atan2(v.x, v.y) * R2D), Math.atan2(v.z, Math.hypot(v.x, v.y)) * R2D, Math.hypot(v.x, v.y, v.z)];
  }

  // ---------------------------------------------------------------- per frame
  frame() {
    if (!this.active) return;
    const scene = this.scene, cam = scene.camera, C = this.C;
    const ssc = scene.screenSpaceCameraController;
    if (this.reclaim) { this.reclaim = false; ssc.enableInputs = false; }
    // someone else (fly-to airport, camera mode, quick chip…) took the camera: hand over
    const foreign = cam._currentFlight && cam._currentFlight !== this.myFlight;
    if (this.lost || foreign || ssc.enableInputs) { this.stop(false); return; }
    const now = performance.now();
    const dt = clamp((now - (this.lastT || now)) / 1000, 0, 0.25);
    this.lastT = now;
    let look = null;
    if (this.targetId) {
      look = this.lookAt(this.targetId);
      if (!look) { this.setTarget(this.pickDefault()); look = this.targetId && this.lookAt(this.targetId); }
    }
    if (this.flying) { this.paintUi(now, look); return; }
    if (look && this.tracking && !this.drag) {
      const k = 1 - Math.exp(-dt / 0.3);
      this.yaw = norm360(this.yaw + angDiff(this.yaw, look[0]) * k);
      this.pitch += (clamp(look[1], -5, 88) - this.pitch) * k;
    }
    const cp = Math.cos(this.pitch * D2R), sp = Math.sin(this.pitch * D2R), sh = Math.sin(this.yaw * D2R), ch = Math.cos(this.yaw * D2R);
    const ld = this.v; ld.x = sh * cp; ld.y = ch * cp; ld.z = sp;
    C.Matrix4.multiplyByPointAsVector(this.enu, ld, this.d);
    ld.x = -sh * sp; ld.y = -ch * sp; ld.z = cp;
    C.Matrix4.multiplyByPointAsVector(this.enu, ld, this.u);
    cam.setView({ destination: this.eye, orientation: { direction: this.d, up: this.u } });
    cam.frustum.fov = this.fov * D2R;
    this.paintUi(now, look);
  }

  // ---------------------------------------------------------------- input
  bindInput() {
    const canvas = this.scene.canvas;
    canvas.addEventListener("pointerdown", e => {
      if (!this.active || e.button !== 0) return;
      if (this.flying) { this.selfCancel = true; this.scene.camera.cancelFlight(); this.selfCancel = false; }
      this.drag = { x: e.clientX, y: e.clientY, moved: 0 };
    });
    window.addEventListener("pointermove", e => {
      const g = this.drag;
      if (!g || !this.active) return;
      const k = this.fov / 70 * 0.2;
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      g.moved += Math.abs(dx) + Math.abs(dy);
      if (g.moved > 4) this.tracking = false;
      // "grab the sky": dragging right turns the view left
      this.yaw = norm360(this.yaw - dx * k);
      this.pitch = clamp(this.pitch + dy * k, -10, 89);
      g.x = e.clientX; g.y = e.clientY;
    });
    window.addEventListener("pointerup", () => { this.drag = null; });
    canvas.addEventListener("wheel", e => {
      if (!this.active) return;
      e.preventDefault();
      this.fov = clamp(this.fov * (e.deltaY > 0 ? 1.12 : 0.89), 8, 100);
    }, { passive: false });
    // capture phase: Esc / arrows must not also reach the HUD (Esc there would deselect the flight)
    window.addEventListener("keydown", e => {
      if (!this.active || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || ""))) return;
      const k = e.key;
      if (k === "Escape") this.stop(true);
      else if (k === "ArrowRight") this.cycle(1);
      else if (k === "ArrowLeft") this.cycle(-1);
      else if (k === " " && this.targetId) this.tracking = true;
      else return;
      e.preventDefault(); e.stopImmediatePropagation();
    }, true);
  }

  // ---------------------------------------------------------------- overlay
  buildUi() {
    const el = document.createElement("div");
    el.id = "nm-sky"; el.hidden = true;
    let ticks = "";
    for (let d = -180; d <= 540; d += 15) {
      const n = norm360(d), lab = n % 45 === 0 ? compass(n) : "";
      ticks += `<i style="left:${(d + 180) * 4}px" class="${lab ? "maj" : ""}">${lab ? `<b class="${n === 0 ? "n" : ""}">${lab}</b>` : ""}</i>`;
    }
    el.innerHTML = `
      <div class="nm-tape" aria-hidden="true"><div class="nm-tape-in">${ticks}</div><span class="nm-tape-c"></span><output class="nm-tape-v"></output></div>
      <div class="nm-bracket" hidden><span></span><em></em></div>
      <div class="nm-sky-bar" role="status">
        <span class="nm-sky-tag">SKY VIEW</span>
        <span class="nm-sky-info">Looking up from your location</span>
        <button class="nm-sky-btn" data-sk="prev" aria-label="Previous aircraft">&#8592;</button>
        <button class="nm-sky-btn" data-sk="track" aria-label="Track aircraft">Track</button>
        <button class="nm-sky-btn" data-sk="next" aria-label="Next aircraft">&#8594;</button>
        <button class="nm-sky-btn x" data-sk="exit" aria-label="Exit sky view">Exit <kbd>Esc</kbd></button>
      </div>
      <div class="nm-sky-hint">Drag to look around · wheel to zoom · ←/→ switch aircraft · click a plane to track it</div>`;
    (document.getElementById("hud") || document.body).appendChild(el);
    this.root = el;
    this.$tape = el.querySelector(".nm-tape-in");
    this.$tapeV = el.querySelector(".nm-tape-v");
    this.$br = el.querySelector(".nm-bracket");
    this.$brLab = this.$br.querySelector("em");
    this.$info = el.querySelector(".nm-sky-info");
    this.$track = el.querySelector('[data-sk="track"]');
    el.addEventListener("click", e => {
      const b = e.target.closest("[data-sk]");
      if (!b) return;
      const a = b.dataset.sk;
      if (a === "exit") this.stop(true);
      else if (a === "next") this.cycle(1);
      else if (a === "prev") this.cycle(-1);
      else if (a === "track") { if (this.targetId) this.tracking = true; else this.setTarget(this.pickDefault()); }
    });
  }

  paintTarget() { this.lastUi = 0; }

  paintUi(now, look) {
    // compass tape: 4 px per degree, centred on the current heading
    this.$tape.style.transform = `translateX(${170 - (this.yaw + 180) * 4}px)`;
    // target bracket follows the aircraft on screen
    const e = this.targetId && this.R.ctx.layer.entries.get(this.targetId);
    let shown = false;
    if (e && look) {
      const p = this.C.SceneTransforms.worldToWindowCoordinates(this.scene, e.pos, this.w);
      const inFront = Math.cos((look[1] - this.pitch) * D2R) * Math.cos(angDiff(this.yaw, look[0]) * D2R) > 0.2;
      if (p && inFront && p.x > -40 && p.y > -40 && p.x < innerWidth + 40 && p.y < innerHeight + 40) {
        this.$br.style.transform = `translate(${p.x}px, ${p.y}px)`;
        shown = true;
      }
    }
    this.$br.hidden = !shown;
    if (now - this.lastUi < 200) return;
    this.lastUi = now;
    this.$tapeV.textContent = `${String(Math.round(this.yaw) % 360).padStart(3, "0")}°  ↑${Math.round(this.pitch)}°`;
    this.$track.classList.toggle("on", this.tracking && !!this.targetId);
    const r = this.targetId && this.host.describe(this.targetId);
    if (r && look) {
      const slant = look[2];
      this.$info.innerHTML = `<b>${esc(r.cs)}</b>${r.type ? ` <span>${esc(r.type)}</span>` : ""} · ${fmtAlt(r)} · ${fmtDist(r.d)} ${r.dir} · <span title="elevation above the horizon">↑${Math.max(0, Math.round(look[1]))}°</span>`;
      this.$brLab.textContent = `${r.cs} · ${fmtDist(slant)}`;
    } else {
      this.$info.textContent = this.host.candidates().some(c => !c.gnd) ? "Free look — ←/→ to pick an aircraft" : "No aircraft overhead right now — drag to look around";
    }
  }
}

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
