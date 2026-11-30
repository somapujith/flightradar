// Lightning for the volumetric clouds: each stroke is placed inside a cumulonimbus cell (from the
// cloud noise the shader uses), lights the cloud from inside with flash() pulses and, for
// cloud-to-ground strokes, shows a short-lived jagged bolt (opaque polylines: they write depth, so
// the cloud composite keeps the part inside the cloud hidden and the part below the base visible).
import * as Cesium from "cesium";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const finite3 = c => !!c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z);
const BOLT_COLOR = new Cesium.Color(0.9, 0.92, 1.0, 1.0);
const FLASH_RGB = [0.8, 0.85, 1.0];

export class Lightning {
  constructor(viewer, vol) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.vol = vol;
    this.coll = null;
    this.lines = [];
    this.cur = null;
    this.boltUntil = 0;
    this.groundH = 0;
  }

  owns(o) { return !!this.coll && o === this.coll; }
  rebuild() { this.destroy(); }

  /** start a stroke near the camera; returns false when there is nowhere sensible to put it */
  strike(now, forceCG = false) {
    const vol = this.vol;
    if (!vol?.usable || !vol.active) { this.cur = null; return false; }
    const camA = vol.toLocal(this.scene.camera.positionWC);
    if (!camA) return false;
    let cell = vol.findCell(camA.x, camA.y, 30000, 48);
    if (!cell) {
      const base = vol.layers[0]?.base ?? 900;
      const a = Math.random() * Math.PI * 2, r = 7000 + Math.random() * 18000;
      cell = { x: camA.x + Math.cos(a) * r, y: camA.y + Math.sin(a) * r, base, top: Math.max(base + 3000, vol.layers.at(-1)?.top ?? 6000) };
    }
    const dist = Math.hypot(cell.x - camA.x, cell.y - camA.y);
    const cg = forceCG || (Math.random() < 0.38 && dist > 2500);
    const jx = (Math.random() - 0.5) * 2500, jy = (Math.random() - 0.5) * 2500;
    const h = cg ? cell.base + 300 + Math.random() * 1200 : cell.base + (cell.top - cell.base) * (0.2 + 0.45 * Math.random());
    const pos = vol.fromLocal(cell.x + jx, cell.y + jy, h);
    if (!finite3(pos)) return false;
    this.cur = { pos, cg, t0: now, radius: cg ? 2600 : 3400 };
    if (cg) this.makeBolt(cell.x + jx, cell.y + jy, cell.base);
    else this.hideBolt();
    return true;
  }

  /** one pulse of the current stroke (k 0..1) */
  pulse(k, now) {
    const c = this.cur;
    if (!c) return;
    this.vol.flash(c.pos, FLASH_RGB, 2.5 + 5 * clamp(k, 0, 1), c.radius);
    if (c.cg && this.lines.length) {
      for (const l of this.lines) l.show = true;
      this.boltUntil = now + 55 + Math.random() * 110;
    }
  }

  update(now) {
    if (this.lines.length && now > this.boltUntil) this.hideBolt();
    if (this.cur && now - this.cur.t0 > 1500) this.cur = null;
  }

  hideBolt() { for (const l of this.lines) l.show = false; }

  makeBolt(x, y, base) {
    const vol = this.vol;
    const g = this.groundH || 0;
    const len = Math.max(300, base - g);
    // main channel: midpoint displacement from the cloud base to the ground
    const top = { x, y, h: base + 250 };
    const lean = Math.random() * Math.PI * 2;
    const bot = { x: x + Math.cos(lean) * len * 0.25 * Math.random(), y: y + Math.sin(lean) * len * 0.25 * Math.random(), h: g - 5 };
    const main = jagged(top, bot, 7, len * 0.09);
    const paths = [main];
    // one or two branches that fade out half way down
    const nb = 1 + (Math.random() < 0.5 ? 1 : 0);
    for (let b = 0; b < nb; b++) {
      const i = 6 + Math.floor(Math.random() * (main.length * 0.4));
      const s = main[Math.min(i, main.length - 2)];
      const a = Math.random() * Math.PI * 2, l = len * (0.18 + Math.random() * 0.2);
      paths.push(jagged(s, { x: s.x + Math.cos(a) * l * 0.6, y: s.y + Math.sin(a) * l * 0.6, h: s.h - l }, 5, l * 0.12));
    }
    if (!this.coll) this.coll = this.scene.primitives.add(new Cesium.PolylineCollection());
    paths.forEach((pts, i) => {
      const positions = pts.map(p => vol.fromLocal(p.x, p.y, p.h)).filter(finite3);
      if (positions.length < 2) return;
      let line = this.lines[i];
      if (!line) {
        line = this.coll.add({ positions, width: i ? 1.4 : 2.4, material: Cesium.Material.fromType("Color", { color: BOLT_COLOR }) });
        this.lines[i] = line;
      } else line.positions = positions;
      line.show = false;
    });
    for (let i = paths.length; i < this.lines.length; i++) this.lines[i].show = false;
  }

  destroy() {
    if (this.coll) { try { this.scene.primitives.remove(this.coll); } catch { /* ignore */ } }
    this.coll = null; this.lines = []; this.cur = null;
  }
}

function jagged(a, b, levels, amp) {
  let pts = [a, b];
  for (let l = 0; l < levels; l++) {
    const next = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1], q = pts[i];
      next.push({ x: (p.x + q.x) / 2 + (Math.random() - 0.5) * amp, y: (p.y + q.y) / 2 + (Math.random() - 0.5) * amp, h: (p.h + q.h) / 2 + (Math.random() - 0.5) * amp * 0.3 }, q);
    }
    pts = next;
    amp *= 0.55;
  }
  return pts;
}
