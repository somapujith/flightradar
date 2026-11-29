// Easter eggs: small, self-contained and harmless. Cesium primitives are created lazily and only
// updated (preRender) while an effect is running; DOM effects live in the collection's overlay root.
import { fromLocal } from "../core/geo.js";

const KONAMI = ["arrowup", "arrowup", "arrowdown", "arrowdown", "arrowleft", "arrowright", "arrowleft", "arrowright", "b", "a"];
const TOWER_LINES = [
  "Tower: Unknown clicker, say intentions.",
  "Tower: Stop knocking — we're sequencing heavies up here!",
  "Tower: Roger, you are number five for the coffee machine.",
  "Tower: Cleared to explore. Readback correct, have a good one.",
  "Tower: Negative, the glass is not a touchscreen.",
];

function canvasImage(w, h, draw) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  draw(c.getContext("2d"), w, h);
  return c;
}
function ufoImage() {
  return canvasImage(128, 72, (g, w) => {
    const beam = g.createLinearGradient(0, 40, 0, 72);
    beam.addColorStop(0, "rgba(140,255,200,0.55)"); beam.addColorStop(1, "rgba(140,255,200,0)");
    g.fillStyle = beam; g.beginPath(); g.moveTo(52, 42); g.lineTo(76, 42); g.lineTo(96, 72); g.lineTo(32, 72); g.closePath(); g.fill();
    const dome = g.createRadialGradient(58, 18, 2, 64, 26, 22);
    dome.addColorStop(0, "#e8fbff"); dome.addColorStop(0.5, "#7fd8ff"); dome.addColorStop(1, "rgba(40,120,170,0.9)");
    g.fillStyle = dome; g.beginPath(); g.ellipse(64, 28, 20, 16, 0, Math.PI, 0); g.fill();
    const hull = g.createLinearGradient(0, 24, 0, 46);
    hull.addColorStop(0, "#d9e2ea"); hull.addColorStop(0.55, "#8a98a8"); hull.addColorStop(1, "#3b4652");
    g.fillStyle = hull; g.beginPath(); g.ellipse(w / 2, 34, 54, 11, 0, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "rgba(255,255,255,0.5)"; g.lineWidth = 1.2; g.stroke();
    ["#ff4d6d", "#ffd166", "#5ee7ff", "#7dff9a", "#ff4d6d"].forEach((c, i) => {
      g.fillStyle = c; g.shadowColor = c; g.shadowBlur = 8;
      g.beginPath(); g.arc(24 + i * 20, 36, 3.2, 0, Math.PI * 2); g.fill();
    });
  });
}
function sleighImage() {
  return canvasImage(200, 70, g => {
    g.lineCap = "round";
    // reindeer
    const deer = (x, nose) => {
      g.fillStyle = "#8a5a33"; g.beginPath(); g.ellipse(x, 36, 13, 6.5, -0.1, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.ellipse(x - 14, 27, 5, 4, -0.4, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "#8a5a33"; g.lineWidth = 3;
      g.beginPath(); g.moveTo(x - 6, 41); g.lineTo(x - 13, 50); g.moveTo(x + 7, 41); g.lineTo(x + 12, 50); g.stroke();
      g.strokeStyle = "#d9b68a"; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(x - 13, 23); g.lineTo(x - 10, 12); g.lineTo(x - 5, 9); g.moveTo(x - 11, 16); g.lineTo(x - 16, 11); g.stroke();
      if (nose) { g.fillStyle = "#ff2a2a"; g.shadowColor = "#ff2a2a"; g.shadowBlur = 12; g.beginPath(); g.arc(x - 19, 28, 3.2, 0, Math.PI * 2); g.fill(); g.shadowBlur = 0; }
    };
    deer(40, true); deer(78, false);
    g.strokeStyle = "rgba(255,214,102,0.9)"; g.lineWidth = 1.4;
    g.beginPath(); g.moveTo(52, 36); g.lineTo(66, 36); g.moveTo(90, 36); g.lineTo(122, 38); g.stroke();
    // sleigh
    g.fillStyle = "#c8102e"; g.beginPath(); g.moveTo(120, 30); g.lineTo(170, 26); g.quadraticCurveTo(182, 26, 180, 40); g.lineTo(176, 50); g.lineTo(128, 50); g.quadraticCurveTo(118, 44, 120, 30); g.fill();
    g.strokeStyle = "#ffd166"; g.lineWidth = 2.4; g.beginPath(); g.moveTo(118, 58); g.lineTo(178, 58); g.quadraticCurveTo(190, 58, 188, 48); g.stroke();
    g.beginPath(); g.moveTo(132, 50); g.lineTo(132, 58); g.moveTo(168, 50); g.lineTo(168, 58); g.stroke();
    // santa + sack
    g.fillStyle = "#6b4a2a"; g.beginPath(); g.ellipse(168, 20, 10, 11, 0.2, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#e0262e"; g.beginPath(); g.ellipse(146, 22, 9, 10, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#f3d2b3"; g.beginPath(); g.arc(144, 9, 5, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#ffffff"; g.beginPath(); g.ellipse(142, 14, 5, 4, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#e0262e"; g.beginPath(); g.moveTo(139, 6); g.lineTo(150, 5); g.lineTo(135, 0); g.fill();
    g.fillStyle = "#fff"; g.beginPath(); g.arc(135, 1, 2, 0, Math.PI * 2); g.fill();
  });
}

export class Eggs {
  constructor(R, book, ui) {
    this.R = R; this.book = book; this.ui = ui;
    this.keys = [];
    this.digits = "";
    this.towerClicks = [];
    this.brandClicks = [];
    this.fx = new Set();       // running Cesium effects { update(t) -> bool alive }
    this.bbs = null;
    this.installKeys();
    this.installClicks();
    this.installPaper();
    this.santaCheck = setInterval(() => this.maybeSanta(), 60000);
    setTimeout(() => this.maybeSanta(), 20000);
  }

  // ------------------------------------------------------------------ keyboard
  installKeys() {
    window.addEventListener("keydown", e => {
      const t = e.target;
      if (e.ctrlKey || e.metaKey || e.altKey || (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable))) return;
      const k = (e.key || "").toLowerCase();
      // Konami: swallow the final "b"/"a" so they do not toggle other panels
      const want = KONAMI[this.keys.length];
      if (k === want) {
        this.keys.push(k);
        if (this.keys.length > 8) e.stopImmediatePropagation();
        if (this.keys.length === KONAMI.length) { this.keys = []; this.ufo(); }
      } else this.keys = k === KONAMI[0] ? [k] : [];
      if (/^[0-9]$/.test(k)) {
        this.digits = (this.digits + k).slice(-4);
        if (this.digits.endsWith("747")) { this.digits = ""; this.jumbo(); }
      } else if (k.length === 1) this.digits = "";
    }, true);
  }

  // ------------------------------------------------------------------ clicks: UFO, Santa, tower, brand
  installClicks() {
    const R = this.R, C = R.Cesium, scene = R.viewer?.scene;
    if (scene && C) {
      const h = new C.ScreenSpaceEventHandler(scene.canvas);
      h.setInputAction(click => this.onClick(click.position), C.ScreenSpaceEventType.LEFT_CLICK);
    }
    document.addEventListener("click", e => {
      const b = e.target?.closest?.("#topbar .brand");
      if (!b) return;
      const now = performance.now();
      this.brandClicks = this.brandClicks.filter(t => now - t < 3500);
      this.brandClicks.push(now);
      b.animate([{ transform: "scale(1)" }, { transform: "scale(1.06)" }, { transform: "scale(1)" }], { duration: 180 });
      if (this.brandClicks.length >= 7) { this.brandClicks = []; this.wright(); }
    });
  }

  onClick(pos) {
    const R = this.R, scene = R.viewer.scene;
    let picked = null;
    try { picked = scene.pick(pos); } catch { /* ignore */ }
    const pid = picked?.id;
    if (pid?.type === "cl-egg") {
      if (pid.egg === "ufo") { this.book.egg("ufoclick"); this.ui.burst(pos.x, pos.y, ["👽", "🛸", "✨"]); this.ui.toast({ icon: "👽", title: "We come in peace", sub: "Take me to your tower." }); }
      if (pid.egg === "santa") { this.book.egg("santa"); this.ui.burst(pos.x, pos.y, ["🎁", "❄️", "⭐"]); this.ui.toast({ icon: "🎅", title: "Ho ho ho!", sub: "Santa waves from the sleigh." }); }
      return;
    }
    if (pid) return;
    this.checkTower(pos);
  }

  checkTower(pos) {
    const R = this.R, ctx = R.ctx, C = R.Cesium, scene = R.viewer.scene;
    const ap = R.state?.focusAirport;
    if (!ap) return;
    const lay = ctx.layoutStore?.get?.(ap.icao) || ctx.apMgr?.sceneFor?.(ap.icao)?.layout;
    const t = lay?.towers?.[0];
    if (!t) return;
    const [lat, lon] = fromLocal(ap.lat, ap.lon, t.x, t.y);
    const camPos = scene.camera.positionWC;
    const top = C.Cartesian3.fromDegrees(lon, lat, t.h), base = C.Cartesian3.fromDegrees(lon, lat, 0);
    if (C.Cartesian3.distance(camPos, top) > 12000) return;
    const toWin = C.SceneTransforms.worldToWindowCoordinates || C.SceneTransforms.wgs84ToWindowCoordinates;
    const a = toWin(scene, top), b = toWin(scene, base);
    if (!a || !b) return;
    const d = segDist(pos.x, pos.y, a.x, a.y, b.x, b.y);
    const halfW = Math.max(12, Math.abs(a.y - b.y) * 0.12);
    if (d > halfW) return;
    const now = performance.now();
    this.towerClicks = this.towerClicks.filter(x => now - x < 6000);
    this.towerClicks.push(now);
    this.ui.ripple(pos.x, pos.y);
    if (this.towerClicks.length >= 5) {
      this.towerClicks = [];
      this.book.egg("tower");
      const line = TOWER_LINES[Math.floor(Math.random() * TOWER_LINES.length)];
      this.ui.bubble(a.x, a.y, line.replace(/^Tower: /, ""), `${ap.icao} TWR`);
    }
  }

  // ------------------------------------------------------------------ Cesium billboards
  ensurePrims() {
    if (this.bbs) return;
    const R = this.R, C = R.Cesium, scene = R.viewer.scene;
    this.bbs = scene.primitives.add(new C.BillboardCollection({ scene }));
    this.labels = scene.primitives.add(new C.LabelCollection({ scene }));
    this.images = { ufo: ufoImage(), santa: sleighImage() };
    scene.preRender.addEventListener(() => {
      if (!this.fx.size) return;
      const t = performance.now();
      for (const f of this.fx) if (!f.update(t)) { f.dispose(); this.fx.delete(f); }
    });
  }

  /** Ground anchor for flybys: the focused airport if near, else the point under the screen centre. */
  anchor() {
    const R = this.R, C = R.Cesium, scene = R.viewer.scene, cam = scene.camera;
    const camC = cam.positionCartographic;
    const ap = R.state?.focusAirport;
    if (ap) {
      const d = C.Cartesian3.distance(cam.positionWC, C.Cartesian3.fromDegrees(ap.lon, ap.lat, 0));
      if (d < 80000) return { lat: ap.lat, lon: ap.lon, h: 0, camH: camC.height, span: Math.min(9000, Math.max(2500, d * 0.6)) };
    }
    const cv = scene.canvas;
    const p = cam.pickEllipsoid(new C.Cartesian2(cv.clientWidth / 2, cv.clientHeight / 2));
    if (p) {
      const c = C.Cartographic.fromCartesian(p);
      const d = C.Cartesian3.distance(cam.positionWC, p);
      return { lat: C.Math.toDegrees(c.latitude), lon: C.Math.toDegrees(c.longitude), h: 0, camH: camC.height, span: Math.min(400000, Math.max(2500, d * 0.6)) };
    }
    return { lat: C.Math.toDegrees(camC.latitude), lon: C.Math.toDegrees(camC.longitude), h: 0, camH: camC.height, span: 20000 };
  }

  /** Straight pass across the anchor, perpendicular-ish to the camera view so it crosses the screen. */
  flyby({ img, width, height, dur, alt, label, egg, wobble = 0, exitUp = false }) {
    this.ensurePrims();
    const R = this.R, C = R.Cesium, cam = R.viewer.scene.camera;
    const A = this.anchor();
    const hdg = cam.heading + Math.PI / 2; // screen-horizontal direction
    const span = A.span;
    const M = 111320, cosL = Math.cos(A.lat * Math.PI / 180);
    const at = (s, up) => {
      const dx = Math.sin(hdg) * s, dy = Math.cos(hdg) * s;
      return C.Cartesian3.fromDegrees(A.lon + dx / (M * cosL), A.lat + dy / M, (A.h || 0) + alt + up);
    };
    const bb = this.bbs.add({ image: img, width, height, position: at(-span, 0), id: { type: "cl-egg", egg }, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    const lb = label ? this.labels.add({ text: label, font: "600 12px 'IBM Plex Sans', Segoe UI, sans-serif", fillColor: C.Color.fromCssColorString("#ffd166"), outlineColor: C.Color.BLACK, outlineWidth: 3, style: C.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new C.Cartesian2(0, height * 0.62), disableDepthTestDistance: Number.POSITIVE_INFINITY, position: at(-span, 0), id: { type: "cl-egg", egg } }) : null;
    const t0 = performance.now();
    const self = this;
    const f = {
      seen: 0,
      update(t) {
        const u = (t - t0) / dur;
        if (u >= 1) return false;
        let s, up = 0;
        if (exitUp && u > 0.8) { const v = (u - 0.8) / 0.2; s = span * 0.6 + v * span * 0.2; up = v * v * alt * 40; }
        else s = -span + (exitUp ? u / 0.8 * span * 1.6 : u * span * 2);
        if (wobble) up += Math.sin(t / 260) * wobble;
        const p = at(s, up);
        bb.position = p;
        bb.rotation = wobble ? Math.sin(t / 400) * 0.12 : 0;
        if (lb) lb.position = p;
        return true;
      },
      dispose() { self.bbs.remove(bb); if (lb) self.labels.remove(lb); },
    };
    this.fx.add(f);
    return f;
  }

  ufo() {
    this.book.egg("ufo");
    this.ui.toast({ icon: "🛸", title: "Unidentified traffic", sub: "Radar contact… no transponder. Click it!" });
    this.ui.flash("rgba(140,255,200,0.16)");
    this.flyby({ img: this.images?.ufo || (this.ensurePrims(), this.images.ufo), width: 96, height: 54, dur: 14000, alt: 450, egg: "ufo", wobble: 40, exitUp: true });
  }

  santa(force) {
    this.ensurePrims();
    this.lastSanta = Date.now();
    this.ui.toast({ icon: "🎅", title: "Santa tracker", sub: "SLEIGH1 is passing overhead — click to wave!" });
    const f = this.flyby({ img: this.images.santa, width: 150, height: 52, dur: 26000, alt: 900, egg: "santa", label: "SLEIGH1 · R-NOSE · FL035 · 9 reindeer", wobble: 15 });
    // reaching the screen is enough to count as "tracked" on Christmas Eve
    if (!force) setTimeout(() => this.book.egg("santa"), 6000);
    return f;
  }
  maybeSanta() {
    const d = new Date();
    if (d.getMonth() !== 11 || d.getDate() !== 24) return;
    if (this.lastSanta && Date.now() - this.lastSanta < 4 * 60000) return;
    if (this.R.ctx?.layer) this.santa();
  }

  // ------------------------------------------------------------------ DOM eggs
  wright() {
    this.book.egg("wright");
    this.ui.toast({ icon: "🪁", title: "Kitty Hawk, 17 Dec 1903", sub: "Wright Flyer: 12 seconds, 37 metres. Everything since is a footnote." });
    this.ui.biplane();
  }
  jumbo() {
    this.book.egg("jumbo");
    this.ui.toast({ icon: "🐘", title: "Queen of the Skies", sub: "First flight 9 Feb 1969 · 1,574 built · 6 engines? No — 4." });
    this.ui.rain();
  }

  installPaper() {
    let pts = 0, last = null;
    window.addEventListener("pointermove", e => {
      if (!e.shiftKey) { last = null; return; }
      if (last && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 18) return;
      const ang = last ? Math.atan2(e.clientY - last.y, e.clientX - last.x) : 0;
      last = { x: e.clientX, y: e.clientY };
      this.ui.paperPlane(e.clientX, e.clientY, ang);
      if (++pts === 40) this.book.egg("paper");
    }, { passive: true });
  }
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const u = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - u * dx, py - ay - u * dy);
}
