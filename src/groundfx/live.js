// Live aircraft on the apron: a small state machine per real (ADS-B) aircraft on the ground near an
// active airport, driven by the poses the aircraft layer actually draws (so everything we place
// lines up with the model on screen):
//   taxi -> park       came to rest with its nose gear on a stand (or was first seen parked there)
//   park -> push       starts moving backwards off the stand (pushback)
//   park -> out        drives forward off the stand (or vanishes from the feed)
//   push -> pushed     pushback finished (stopped, or moving forward again): the tug disconnects
//   pushed -> out      taxis away under its own power
// While parked / pushing the drawn heading is held (parked aircraft don't rotate; during a pushback
// the ADS-B track points backwards, which would otherwise spin the model round).
const D2R = Math.PI / 180, R2D = 180 / Math.PI, R_EARTH = 6371008.8;
const norm360 = a => ((a % 360) + 360) % 360;
const angDiff = (a, b) => ((b - a) % 360 + 540) % 360 - 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export const REST_GS = 0.35; // m/s: "at rest"

/** hold (or release with null) the heading a live track reports to the renderer */
export function holdHeading(ac, hdg) {
  if (!ac) return;
  if (hdg == null) {
    if (ac.__gfxHold) { delete ac.sample; ac.__gfxHold = false; }
    ac.__gfxHdg = null;
    return;
  }
  ac.__gfxHdg = hdg;
  if (ac.__gfxHold) return;
  const proto = Object.getPrototypeOf(ac)?.sample;
  if (typeof proto !== "function" || Object.prototype.hasOwnProperty.call(ac, "sample")) return;
  ac.sample = function (now, out) {
    proto.call(this, now, out);
    if (this.__gfxHdg != null && out) out.hdg = this.__gfxHdg;
  };
  ac.__gfxHold = true;
}

export class LiveAc {
  constructor(id) {
    this.id = id;
    this.ac = null; this.e = null;
    this.state = "new";
    this.x = 0; this.y = 0; this.hdg = 0; this.gs = 0; this.s = 1;
    this.vx = 0; this.vy = 0; this.lt = 0; this.lx = NaN; this.ly = NaN;
    this.tStill = null; this.first = true;
    this.park = null; this.push = null; this.appr = null; this.turn = null;
    this.g = null; this.seen = 0; this.tState = 0;
  }

  /** current drawn pose (airport-local metres) from the layer entry; false if unusable */
  read(rec) {
    const e = this.e;
    if (!e || !Number.isFinite(e.lat) || !Number.isFinite(e.lon) || !Number.isFinite(e.hdg)) return false;
    this.x = (e.lon - rec.ap.lon) * D2R * R_EARTH * rec.cosLat;
    this.y = (e.lat - rec.ap.lat) * D2R * R_EARTH;
    this.hdg = e.hdg; this.gs = Number.isFinite(e.gs) ? e.gs : 0; this.s = e.s > 0 ? e.s : 1;
    return true;
  }

  /** smoothed planar velocity from successive drawn positions */
  track(t) {
    if (this.lx === this.lx) {
      const dt = t - this.lt;
      if (dt > 0.02) {
        const k = Math.min(1, dt / 0.6);
        this.vx += ((this.x - this.lx) / dt - this.vx) * k;
        this.vy += ((this.y - this.ly) / dt - this.vy) * k;
        this.lx = this.x; this.ly = this.y; this.lt = t;
      }
    } else { this.lx = this.x; this.ly = this.y; this.lt = t; this.vx = 0; this.vy = 0; }
  }

  setState(s, t) { this.state = s; this.tState = t; }
}

/** stand under a resting aircraft: the stand point (≈ nose-wheel stop position) lies on the
 *  aircraft's centre line between its tail and a little ahead of its nose, heading roughly aligned */
export function matchStand(rec, lv) {
  const g = lv.g; if (!g) return null;
  const h = lv.hdg * D2R, fx = Math.sin(h), fy = Math.cos(h);
  let best = null, bs = Infinity;
  for (const s of rec.standList) {
    const dx = s.x - lv.x, dy = s.y - lv.y;
    if (dx * dx + dy * dy > 120 * 120) continue;
    const along = dx * fx + dy * fy, lat = Math.abs(dx * fy - dy * fx);
    if (lat > 9 || along < g.tailA * 0.6 || along > g.noseA + 14) continue;
    if (s.hdg != null && Math.abs(angDiff(lv.hdg, s.hdg)) > 50) continue;
    const sc = lat * 2 + Math.abs(along - g.noseGearA) * 0.5;
    if (sc < bs) { bs = sc; best = s; }
  }
  return best;
}

/** free stand straight ahead of a slowly taxiing aircraft (it is about to park there) */
export function standAhead(rec, lv) {
  const g = lv.g; if (!g) return null;
  const h = lv.hdg * D2R, fx = Math.sin(h), fy = Math.cos(h);
  const nx = lv.x + fx * g.noseGearA, ny = lv.y + fy * g.noseGearA;
  let best = null, bd = 130;
  for (const s of rec.standList) {
    if (s.hdg == null || Math.abs(angDiff(lv.hdg, s.hdg)) > 22) continue;
    const dx = s.x - nx, dy = s.y - ny;
    const along = dx * fx + dy * fy;
    if (along < 1 || along > bd) continue;
    if (Math.abs(dx * fy - dy * fx) > 6) continue;
    if (rec.parkedAt.has(s)) continue;
    bd = along; best = s;
  }
  return best;
}

export { D2R, R2D, norm360, angDiff, clamp };
