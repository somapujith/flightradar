// Rain streaks and snowflakes around the camera (Cesium ParticleSystem), falling with wind drift.
// The emitter box follows the camera in its local east-north-up frame; particles live in world
// space so they stream past as you move, and anything that leaves the bubble is recycled.
import * as Cesium from "cesium";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function streakImage() {
  const c = document.createElement("canvas");
  c.width = 8; c.height = 96;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, 0, 96);
  grad.addColorStop(0, "rgba(255,255,255,0)");
  grad.addColorStop(0.55, "rgba(235,242,255,0.55)");
  grad.addColorStop(1, "rgba(255,255,255,0.95)");
  g.fillStyle = grad;
  g.beginPath(); g.ellipse(4, 48, 1.6, 47, 0, 0, Math.PI * 2); g.fill();
  return c.toDataURL(); // string id -> one shared texture-atlas entry for every particle
}
function flakeImage() {
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 15);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.35, "rgba(255,255,255,0.85)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad; g.fillRect(0, 0, 32, 32);
  return c.toDataURL();
}

const SPEC = {
  // half-sizes of the emitter box (m), fall speed (m/s), particles per mm/h, cap
  rain: { box: [140, 140, 90], fall: 13, perMm: 900, cap: 4200, size: [[2, 26], [3, 44]] },
  snow: { box: [70, 70, 45], fall: 1.4, perMm: 1500, cap: 3800, size: [[5, 5], [10, 10]] },
};

export class PrecipSystem {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.images = { rain: streakImage(), snow: flakeImage() };
    this.systems = {};
    this.level = { rain: 0, snow: 0 }; // smoothed intensity in mm/h
    this.target = { rain: 0, snow: 0 };
    this.enabled = true;
    this.fall = new Cesium.Cartesian3();
    this.wind = new Cesium.Cartesian3();
    this._m = new Cesium.Matrix4();
    this._s = new Cesium.Cartesian3();
    this.radius = { rain: 160, snow: 95 };
    this.t = 0;
  }

  make(kind) {
    const s = SPEC[kind];
    const ps = new Cesium.ParticleSystem({
      image: this.images[kind],
      startColor: Cesium.Color.WHITE.withAlpha(kind === "rain" ? 0.5 : 0.85),
      endColor: Cesium.Color.WHITE.withAlpha(kind === "rain" ? 0.5 : 0.85),
      startScale: 1, endScale: 1,
      minimumParticleLife: kind === "rain" ? 1.2 : 18, maximumParticleLife: kind === "rain" ? 2.2 : 34,
      minimumSpeed: 0, maximumSpeed: 0,
      minimumImageSize: new Cesium.Cartesian2(...s.size[0]), maximumImageSize: new Cesium.Cartesian2(...s.size[1]),
      emissionRate: 0, lifetime: 4, loop: true,
      emitter: new Cesium.BoxEmitter(new Cesium.Cartesian3(s.box[0] * 2, s.box[1] * 2, s.box[2] * 2)),
      sizeInMeters: false,
      updateCallback: this.bindCb(kind),
    });
    ps.show = false;
    this.scene.primitives.add(ps);
    return ps;
  }

  setWeather(type, rateMmH) {
    this.target.rain = type === "rain" ? clamp(rateMmH, 0, 30) : 0;
    this.target.snow = type === "snow" ? clamp(rateMmH, 0, 12) : 0;
  }

  /** f: { dt, camH, windDir, windMs, ceilingM (highest base precipitating from), night, look } */
  update(f) {
    const allowed = this.enabled && f.camH < Math.max(2500, (f.ceilingM || 2500) + 300);
    this.alphaK = f.night ? 0.55 : 1;
    const cam = this.scene.camera;
    const up = Cesium.Cartesian3.normalize(cam.positionWC, this._s);
    for (const kind of ["rain", "snow"]) {
      const tgt = allowed ? this.target[kind] : 0;
      this.level[kind] += (tgt - this.level[kind]) * Math.min(1, f.dt * 0.6);
      const lvl = this.level[kind];
      let ps = this.systems[kind];
      if (lvl < 0.03) { if (ps) ps.show = false; continue; }
      if (!ps) ps = this.systems[kind] = this.make(kind);
      ps.show = true;
      const s = SPEC[kind];
      // intensity -> particle budget (sqrt so drizzle is still visible and downpours don't explode)
      const n = Math.min(s.cap, s.perMm * Math.sqrt(lvl) * (kind === "rain" ? 1.6 : 1));
      const life = kind === "rain" ? 1.7 : 26;
      ps.emissionRate = n / life;
    }
    if (!this.systems.rain?.show && !this.systems.snow?.show) return;
    // shared fall + wind vectors in world space
    const toward = (f.windDir + 180) * Math.PI / 180;
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(cam.positionWC, Cesium.Ellipsoid.WGS84, this._m);
    const east = Cesium.Matrix4.getColumn(enu, 0, new Cesium.Cartesian4());
    const north = Cesium.Matrix4.getColumn(enu, 1, new Cesium.Cartesian4());
    const w = Math.min(25, f.windMs);
    this.wind.x = (east.x * Math.sin(toward) + north.x * Math.cos(toward)) * w;
    this.wind.y = (east.y * Math.sin(toward) + north.y * Math.cos(toward)) * w;
    this.wind.z = (east.z * Math.sin(toward) + north.z * Math.cos(toward)) * w;
    for (const kind of ["rain", "snow"]) {
      const ps = this.systems[kind];
      if (!ps?.show) continue;
      const s = SPEC[kind];
      Cesium.Cartesian3.multiplyByScalar(up, -s.fall * (kind === "rain" ? 1 + Math.min(0.4, this.level.rain / 40) : 1), this.fall);
      // emitter box centred slightly upwind and above the camera so drops stream into view
      const m = Cesium.Matrix4.clone(enu, (this._pm ||= {})[kind] ||= new Cesium.Matrix4());
      m[12] += up.x * s.box[2] * 0.5 - this.wind.x * 1.2;
      m[13] += up.y * s.box[2] * 0.5 - this.wind.y * 1.2;
      m[14] += up.z * s.box[2] * 0.5 - this.wind.z * 1.2;
      ps.modelMatrix = m;
      if (kind === "snow") this._snowFall = Cesium.Cartesian3.clone(this.fall, this._snowFall);
      else this._rainFall = Cesium.Cartesian3.clone(this.fall, this._rainFall);
    }
  }

  bindCb(kind) {
    if (this[`_cb_${kind}`]) return this[`_cb_${kind}`];
    const cam = this.scene.camera, scratch = new Cesium.Cartesian3(), self = this, radius = this.radius;
    const cb = (p, dt) => {
      const fall = kind === "rain" ? self._rainFall : self._snowFall;
      if (kind === "snow") {
        if (p._ph === undefined) p._ph = Math.random() * 6.28;
        const k = 1 + 0.45 * Math.sin((p._age || 0) * 1.4 + p._ph);
        Cesium.Cartesian3.multiplyByScalar(self.wind, k, scratch);
        Cesium.Cartesian3.add(fall, scratch, p.velocity);
      } else {
        Cesium.Cartesian3.add(fall, self.wind, p.velocity);
      }
      const d = Cesium.Cartesian3.distance(cam.positionWC, p.position);
      if (d > radius[kind]) p.life = 0;
      else {
        const a = (kind === "rain" ? 0.5 : 0.92) * self.alphaK * (1 - 0.6 * (d / radius[kind]));
        p.startColor.alpha = a; p.endColor.alpha = a;
      }
    };
    this[`_cb_${kind}`] = cb;
    return cb;
  }

  setEnabled(v) { this.enabled = v; }
  get active() { return this.level.rain > 0.05 || this.level.snow > 0.05; }

  destroy() { for (const ps of Object.values(this.systems)) this.scene.primitives.remove(ps); this.systems = {}; }
}
