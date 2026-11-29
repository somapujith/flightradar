// "You are here" marker: a dot with two pulsing rings (screen-space billboards, so they read at
// every zoom; drawn over buildings / models but hidden behind the globe's horizon), a small label,
// optional ground range rings (5/10/25/50 km) and the GPS accuracy circle.
import { destPoint } from "./nearby.js";

const RING_KM = [5, 10, 25, 50];
const ACCENT = "#5ee7ff", GOLD = "#ffd166";

function canvas(n, draw) {
  const c = document.createElement("canvas");
  c.width = c.height = n;
  draw(c.getContext("2d"), n);
  return c;
}
// dark halo + white rim + cyan core: legible on bright daytime imagery and on the night side
const dotImage = () => canvas(64, (g, n) => {
  const c = n / 2;
  const halo = g.createRadialGradient(c, c, 8, c, c, 30);
  halo.addColorStop(0, "rgba(94,231,255,0.55)"); halo.addColorStop(1, "rgba(94,231,255,0)");
  g.fillStyle = halo; g.beginPath(); g.arc(c, c, 30, 0, Math.PI * 2); g.fill();
  g.fillStyle = "rgba(3,8,14,0.85)"; g.beginPath(); g.arc(c, c, 15, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#ffffff"; g.beginPath(); g.arc(c, c, 13, 0, Math.PI * 2); g.fill();
  const core = g.createRadialGradient(c - 3, c - 3, 1, c, c, 10);
  core.addColorStop(0, "#c9f8ff"); core.addColorStop(1, ACCENT);
  g.fillStyle = core; g.beginPath(); g.arc(c, c, 9.5, 0, Math.PI * 2); g.fill();
});
const ringImage = () => canvas(128, (g, n) => {
  const c = n / 2;
  g.lineWidth = 5; g.strokeStyle = "rgba(3,8,14,0.55)"; g.beginPath(); g.arc(c, c, 58, 0, Math.PI * 2); g.stroke();
  g.lineWidth = 3; g.strokeStyle = "#ffffff"; g.beginPath(); g.arc(c, c, 58, 0, Math.PI * 2); g.stroke();
});

export class LocationMarker {
  constructor(R) {
    const C = this.C = R.Cesium;
    this.viewer = R.viewer;
    const scene = this.scene = R.viewer.scene;
    this.bbs = scene.primitives.add(new C.BillboardCollection());
    this.labels = scene.primitives.add(new C.LabelCollection());
    this.lines = scene.primitives.add(new C.PolylineCollection());
    this.pos = new C.Cartesian3();
    this.loc = null;
    this.ringsOn = true;
    this.highlightKm = 0;
    this.suspended = false; // sky view: the eye is at the marker
    const id = { type: "nearme" };
    const sbd = new C.NearFarScalar(1500, 1.0, 1.2e7, 0.62);
    const common = { show: false, id, disableDepthTestDistance: Number.POSITIVE_INFINITY, scaleByDistance: sbd };
    const ringImg = ringImage();
    this.pulses = [0, 0.5].map(phase => Object.assign(this.bbs.add({ ...common, image: ringImg, scale: 0.4, color: C.Color.fromCssColorString(ACCENT) }), { _phase: phase }));
    this.dot = this.bbs.add({ ...common, image: dotImage(), scale: 0.5 });
    this.label = this.labels.add({
      show: false, id, text: "YOU", font: "700 11px 'JetBrains Mono', Consolas, monospace",
      fillColor: C.Color.WHITE, outlineColor: C.Color.fromBytes(3, 8, 14, 235), outlineWidth: 3, style: C.LabelStyle.FILL_AND_OUTLINE,
      pixelOffset: new C.Cartesian2(0, 19), verticalOrigin: C.VerticalOrigin.TOP, horizontalOrigin: C.HorizontalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY, scaleByDistance: sbd,
      showBackground: true, backgroundColor: C.Color.fromBytes(9, 13, 20, 190), backgroundPadding: new C.Cartesian2(6, 3),
    });
    this.ringLines = [];
    this.ringLabels = [];
    this.accLine = null;
    this.occluder = new C.EllipsoidalOccluder(C.Ellipsoid.WGS84, scene.camera.positionWC);
    this.tick = () => this.frame();
    scene.preRender.addEventListener(this.tick);
  }

  set(loc) {
    this.loc = loc;
    this.clearRings();
    if (!loc) { this.applyShow(); return; }
    const C = this.C;
    C.Cartesian3.fromDegrees(loc.lon, loc.lat, 2, C.Ellipsoid.WGS84, this.pos);
    for (const b of [this.dot, ...this.pulses]) b.position = this.pos;
    this.label.position = this.pos;
    // range rings: polylines 25 m above the ellipsoid (the globe surface is the ellipsoid here)
    for (const km of RING_KM) {
      const pts = [];
      for (let i = 0; i <= 128; i++) { const [la, lo] = destPoint(loc.lat, loc.lon, (i / 128) * 360, km * 1000); pts.push(lo, la, 25); }
      const line = this.lines.add({
        positions: C.Cartesian3.fromDegreesArrayHeights(pts), width: 1.6, show: false,
        material: C.Material.fromType("Color", { color: C.Color.fromCssColorString(ACCENT).withAlpha(0.55) }),
        distanceDisplayCondition: new C.DistanceDisplayCondition(0, Math.max(160000, km * 9000)),
      });
      line._km = km;
      this.ringLines.push(line);
      const [la, lo] = destPoint(loc.lat, loc.lon, 0, km * 1000);
      this.ringLabels.push(this.labels.add({
        show: false, text: `${km} km`, position: C.Cartesian3.fromDegrees(lo, la, 30), font: "600 11px 'JetBrains Mono', Consolas, monospace",
        fillColor: C.Color.fromCssColorString("#bff6ff"), outlineColor: C.Color.fromBytes(3, 8, 14, 230), outlineWidth: 3, style: C.LabelStyle.FILL_AND_OUTLINE,
        verticalOrigin: C.VerticalOrigin.BOTTOM, pixelOffset: new C.Cartesian2(0, -3),
        distanceDisplayCondition: new C.DistanceDisplayCondition(0, Math.max(90000, km * 5000)), disableDepthTestDistance: 0,
      }));
    }
    // GPS accuracy (dashed), only when it is meaningful at map scale
    if (loc.acc && loc.acc >= 40 && loc.acc <= 30000) {
      const pts = [];
      for (let i = 0; i <= 96; i++) { const [la, lo] = destPoint(loc.lat, loc.lon, (i / 96) * 360, loc.acc); pts.push(lo, la, 20); }
      this.accLine = this.lines.add({
        positions: C.Cartesian3.fromDegreesArrayHeights(pts), width: 2,
        material: C.Material.fromType("PolylineDash", { color: C.Color.WHITE.withAlpha(0.7), gapColor: C.Color.TRANSPARENT, dashLength: 12 }),
        distanceDisplayCondition: new C.DistanceDisplayCondition(0, Math.max(8000, loc.acc * 40)),
      });
    }
    this.styleRings();
    this.applyShow();
  }

  clearRings() {
    for (const l of this.ringLines) this.lines.remove(l);
    for (const l of this.ringLabels) this.labels.remove(l);
    if (this.accLine) this.lines.remove(this.accLine);
    this.ringLines = []; this.ringLabels = []; this.accLine = null;
  }

  setRings(on) { this.ringsOn = !!on; this.applyShow(); }
  /** the panel's search radius ring is drawn in gold */
  setHighlight(km) { this.highlightKm = km; this.styleRings(); }
  styleRings() {
    const C = this.C;
    this.ringLines.forEach((l, i) => {
      const hi = l._km === this.highlightKm;
      l.material.uniforms.color = C.Color.fromCssColorString(hi ? GOLD : ACCENT).withAlpha(hi ? 0.85 : 0.5);
      l.width = hi ? 2.2 : 1.5;
      this.ringLabels[i].fillColor = C.Color.fromCssColorString(hi ? "#ffe3a3" : "#bff6ff");
    });
  }
  suspend(v) { this.suspended = !!v; this.applyShow(); }
  applyShow() {
    const on = !!this.loc && !this.suspended;
    for (const l of this.ringLines) l.show = on && this.ringsOn;
    for (const l of this.ringLabels) l.show = on && this.ringsOn;
    if (this.accLine) this.accLine.show = on;
    if (!on) { this.dot.show = false; this.label.show = false; for (const p of this.pulses) p.show = false; }
  }

  frame() {
    if (!this.loc || this.suspended) return;
    const cam = this.scene.camera;
    this.occluder.cameraPosition = cam.positionWC;
    const vis = this.occluder.isPointVisible(this.pos);
    this.dot.show = vis; this.label.show = vis;
    const t = performance.now() / 2200;
    for (const p of this.pulses) {
      p.show = vis;
      if (!vis) continue;
      const f = (t + p._phase) % 1;
      p.scale = 0.16 + 0.5 * f;
      // Billboard.color compares by value: write a scratch colour, never mutate the getter's object
      const c = this._pc || (this._pc = this.C.Color.fromCssColorString(ACCENT));
      c.alpha = 0.95 * (1 - f) ** 1.6;
      p.color = c;
    }
  }

  destroy() {
    this.scene.preRender.removeEventListener(this.tick);
    for (const p of [this.bbs, this.labels, this.lines]) this.scene.primitives.remove(p);
  }
}
