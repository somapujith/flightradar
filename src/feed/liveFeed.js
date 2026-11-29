// WebSocket client for the radar3d backend + per-aircraft dead reckoning so the
// traffic moves smoothly at 60 fps between position reports.
//
// Each track extrapolates its latest fix: a measured turn is continued for a limited
// time, then the aircraft flies straight on; vertical speed fades out; ground traffic
// eases to a stop after a few seconds. When a new fix arrives we don't jump to it:
// the on-screen state (position + velocity) becomes a virtual fix and the display is
// cross-faded from that trajectory to the new one ("projective velocity blending").
// Position *and* velocity stay continuous, the blend time grows with the error so the
// correction stays well below the aircraft's own speed, and the drawn heading is the
// direction the aircraft is actually seen moving (no crabbing sideways). Only huge
// errors snap.
import { FT, KT, FPM, D2R, R2D, R_EARTH, clamp, angDiff, norm360, normLon, lerpAngle } from "../core/geo.js";
import { categoryOf } from "../data/aircraftTypes.js";
import { heightCache } from "../core/heights.js";

const MAX_EXTRAP_S = 300; // airborne coasting between (rate-limited) global sweeps
const MAX_EXTRAP_GND_S = 14; // taxiing aircraft turn often: ease them to a stop instead of crossing the grass
const MAX_TURN_S = 20; // a measured turn rate is trusted for this long...
const MAX_TURN_DEG = 90; // ...and for at most this much heading change
const MAX_VS = 6000 * FPM; // vertical-rate spikes beyond this are noise
const BLEND_MIN = 1.2, BLEND_MAX = 40; // s, cross-fade duration bounds
const ACC_MAX = 5, ACC_V_MAX = 1.5; // m/s^2, max horizontal / vertical acceleration a correction may cause
const ease = x => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/** seconds of full-speed travel after dt seconds, easing to a stop over the last `easeS` before `cap` */
function travel(dt, cap, easeS) {
  const a = cap - easeS;
  if (dt <= a) return dt;
  const x = Math.min(dt, cap) - a;
  return a + x - (x * x) / (2 * easeS);
}

export class LiveTrack {
  constructor(id) {
    this.id = id;
    this.kind = "live";
    this.meta = { cs: "", fl: "", type: "", reg: "", from: "", to: "", al: "", sq: "", src: "", fr24Id: "", cat: "" };
    this.category = "narrow";
    this.fix = null;
    this.from = null; // virtual fix the display is cross-fading away from
    this.blend = { t0: 0, T: 1, TH: 1 };
    this.rollS = 0;
    this.pitchS = 0;
    this.hdgRate = 0;
    this.lastHdg = null;
    this.lastSampleT = 0;
    this.history = null; // recorded only while selected
    this._a = {}; this._b = {}; this._c = {}; this._q = {};
    this._hc = heightCache(); // cached nearest-airport lookup for the MSL correction
    this._lights = { nav: true, beacon: false, strobe: false, landing: false, taxi: false, logo: false }; // reused by sample()
  }

  setMeta(m) {
    const [, cs, fl, type, reg, from, to, al, sq, src, fr24Id, cat] = m;
    Object.assign(this.meta, { cs, fl, type, reg, from, to, al, sq, src, fr24Id, cat });
    this.category = categoryOf(type, cat);
  }

  /** p = [id, lat, lon, altFt, trk, gsKt, vsFpm, gnd, tMs, roll, trackRate]; skew = serverNow - clientNow */
  setFix(p, skew, heights, now) {
    const f = {
      lat: p[1], lon: p[2], altFt: p[3] || 0, trk: p[4] || 0, gs: Math.max(0, (p[5] || 0) * KT), vs: clamp((p[6] || 0) * FPM, -MAX_VS, MAX_VS), gnd: !!p[7],
      t: p[8] - skew, roll: p[9], tr: p[10],
    };
    if (!Number.isFinite(f.lat) || !Number.isFinite(f.lon)) return;
    if (this.fix && this.fix.t >= f.t) return;
    if (f.gnd) f.vs = 0;
    // cached nearest-airport search (redone after moving > 2 km): no lookup per fix for 10k+ tracks
    f.corr = heights.correctionCached(f.lat, f.lon, this._hc);
    f.groundH = heights.groundAt(f.lat, f.lon, this._hc);
    // estimate track rate from consecutive fixes if not reported
    if (f.tr == null && this.fix && !f.gnd && !this.fix.gnd) {
      const dt = (f.t - this.fix.t) / 1000;
      if (dt > 0.8 && dt < 25) f.tr = clamp(angDiff(this.fix.trk, f.trk) / dt, -3, 3);
    }
    if (f.tr == null || !Number.isFinite(f.tr)) f.tr = 0;
    if (this.fix) {
      // on-screen state now, turned into a virtual fix moving with the on-screen velocity
      const cur = this.state(now, this._a), nxt = this.extrapolate(f, now, this._b);
      const errM = Math.hypot((cur.lat - nxt.lat) * D2R * R_EARTH, normLon(cur.lon - nxt.lon) * D2R * R_EARTH * Math.cos(f.lat * D2R));
      const dH = cur.h - nxt.h;
      const snapM = f.gnd ? 600 : Math.max(3000, Math.min(20000, f.gs * 60));
      if (errM < snapM && Math.abs(dH) < 3000) {
        const moving = cur.speed > 1.5;
        this.from = {
          lat: cur.lat, lon: cur.lon, altFt: cur.h / FT, corr: 0, groundH: Math.min(cur.groundH, f.groundH),
          trk: moving ? cur.track : cur.hdg, gs: moving ? cur.speed : 0,
          // vertical: on-screen rate, but never more than the reported one (no runaway climb from chained blends)
          vs: clamp(cur.vz, -Math.abs(this.fix.vs) - 2, Math.abs(this.fix.vs) + 2),
          gnd: this.fix.gnd && f.gnd, tr: 0, t: now,
        };
        // blend duration: smoothstep peaks at 1.5x its mean rate and 6x gap/T^2 acceleration, so
        // keep the correction below ~1/3 of the speed and the felt acceleration below ~0.5 g
        const nx2 = this.extrapolate(f, now + 100, this._q);
        const vE = normLon(nx2.lon - nxt.lon) * D2R * R_EARTH * Math.cos(nxt.lat * D2R) * 10, vN = (nx2.lat - nxt.lat) * D2R * R_EARTH * 10;
        const cE = cur.speed * Math.sin(cur.track * D2R), cN = cur.speed * Math.cos(cur.track * D2R);
        const dv = Math.hypot(vE - cE, vN - cN);
        let T = Math.max((1.5 * errM) / (0.33 * Math.max(f.gs, cur.speed) + 1.5), (1.5 * dv) / ACC_MAX, Math.sqrt((6 * errM) / ACC_MAX));
        T = Math.max(T, Math.sqrt((6 * (errM + dv * T * 0.5)) / ACC_MAX));
        const TH = Math.max((1.5 * Math.abs(dH)) / (Math.abs(f.vs) + 4), Math.sqrt((6 * Math.abs(dH)) / ACC_V_MAX));
        this.blend = { t0: now, T: clamp(T, BLEND_MIN, BLEND_MAX), TH: clamp(TH, BLEND_MIN, BLEND_MAX) };
      } else this.from = null;
    }
    this.fix = f;
    if (this.history) this.pushHistory(f);
  }

  /** dead-reckoned position of a (possibly virtual) fix at time `now` */
  extrapolate(f, now, out) {
    const ageS = Math.max(0, (now - f.t) / 1000);
    const cap = f.gnd ? MAX_EXTRAP_GND_S : MAX_EXTRAP_S;
    const easeS = f.gnd ? 8 : 30;
    const dt = travel(ageS, cap, easeS);
    const v = f.gnd && f.gs < 1.5 ? 0 : f.gs;
    const w = f.gnd ? 0 : clamp(f.tr, -3, 3) * D2R;
    // constant turn for tTurn seconds, then straight ahead on the resulting heading
    const tTurn = Math.abs(w) < 1e-4 ? 0 : Math.min(dt, MAX_TURN_S, (MAX_TURN_DEG * D2R) / Math.abs(w));
    const th = f.trk * D2R, th2 = th + w * tTurn;
    let dE = 0, dN = 0;
    if (tTurn > 0) {
      dE = (v / w) * (Math.cos(th) - Math.cos(th2));
      dN = (v / w) * (Math.sin(th2) - Math.sin(th));
    }
    const rest = dt - tTurn;
    dE += v * Math.sin(th2) * rest; dN += v * Math.cos(th2) * rest;
    out.lat = clamp(f.lat + (dN / R_EARTH) * R2D, -89.9, 89.9);
    out.lon = normLon(f.lon + (dE / (R_EARTH * Math.max(0.01, Math.cos(f.lat * D2R)))) * R2D);
    out.hdg = norm360(th2 * R2D);
    // analytic velocity of this trajectory: no second evaluation needed when not blending
    out.speed = v * (ageS <= cap - easeS ? 1 : ageS >= cap ? 0 : 1 - (ageS - cap + easeS) / easeS);
    if (f.gnd) { out.h = f.groundH; out.vz = 0; }
    else {
      // full vertical rate at first, then fading: climbs usually go on for minutes (up to
      // cruise), descents level off / get vectored, so they fade sooner and stop at 300 m AGL
      const climb = f.vs > 0, tFull = climb ? 30 : 15, kFade = climb ? 0.6 : 0.25;
      const a = Math.min(ageS, cap);
      const vt = a < tFull ? a : tFull + (a - tFull) * kFade;
      const h0 = f.altFt * FT + f.corr;
      const raw = h0 + f.vs * vt;
      let h = raw;
      if (climb) h = Math.min(h, Math.max(h0, 12500)); // ~41000 ft
      else if (h0 > f.groundH + 300) h = Math.max(h, f.groundH + 300);
      h = Math.max(f.groundH, h);
      out.h = h;
      out.vz = h !== raw ? 0 : a < tFull ? f.vs : a < cap ? f.vs * kFade : 0;
    }
    return out;
  }

  /** blended display position (lat, lon, h, hdg) at `now` */
  position(now, out) {
    const f = this.fix;
    this.extrapolate(f, now, out);
    const from = this.from;
    if (!from) return out;
    const x = (now - this.blend.t0) / 1000;
    if (x >= this.blend.T && x >= this.blend.TH) return out;
    const p0 = this.extrapolate(from, now, this._c);
    const s = ease(x / this.blend.T), sh = ease(x / this.blend.TH);
    out.lat = p0.lat + (out.lat - p0.lat) * s;
    out.lon = normLon(p0.lon + normLon(out.lon - p0.lon) * s);
    out.h = Math.max(Math.min(f.groundH, from.groundH), p0.h + (out.h - p0.h) * sh);
    out.hdg = lerpAngle(p0.hdg, out.hdg, s);
    return out;
  }

  /** display state incl. on-screen velocity: speed (m/s), track (deg), vz (m/s) */
  state(now, out) {
    if (this.from && now - this.blend.t0 > 1000 * Math.max(this.blend.T, this.blend.TH)) this.from = null;
    this.position(now, out);
    out.groundH = this.fix.groundH;
    if (!this.from) { out.track = out.hdg; return out; } // fast path: analytic velocity from extrapolate()
    const q = this.position(now + 100, this._q);
    const dE = normLon(q.lon - out.lon) * D2R * R_EARTH * Math.cos(out.lat * D2R), dN = (q.lat - out.lat) * D2R * R_EARTH;
    out.speed = Math.hypot(dE, dN) * 10;
    out.track = norm360(Math.atan2(dE, dN) * R2D);
    out.vz = (q.h - out.h) * 10;
    out.groundH = this.fix.groundH;
    // drawn heading = direction of motion (smooth through blends); stationary: reported heading
    if (out.speed > 1.5) out.hdg = out.track;
    return out;
  }

  /** Fills `out` with the display state at time `now` (ms). */
  sample(now, out) {
    const f = this.fix;
    this.state(now, out);
    const dt = clamp((now - this.lastSampleT) / 1000, 0, 0.5);
    this.lastSampleT = now;
    const gs = out.speed;
    const age = (now - f.t) / 1000;
    // turn rate actually shown on screen (drives the bank angle), lightly smoothed
    if (this.lastHdg != null && dt > 0) this.hdgRate += (clamp(angDiff(this.lastHdg, out.hdg) / dt, -6, 6) - this.hdgRate) * Math.min(1, dt * 3);
    this.lastHdg = out.hdg;
    let rollT = 0, pitchT = 0;
    const agl = out.h - f.groundH;
    if (!f.gnd) {
      // positive = right bank (Cesium roll about +x, same sign as ADS-B roll)
      rollT = f.roll != null && age < 15 ? f.roll : clamp(Math.atan(gs * this.hdgRate * D2R / 9.81) * R2D, -30, 30);
      const fpa = Math.atan2(out.vz, Math.max(gs, 40)) * R2D;
      pitchT = clamp(fpa + (agl < 1500 ? 3.5 : 2.2), -8, 18);
    }
    this.rollS += clamp(rollT - this.rollS, -8 * dt, 8 * dt);
    this.pitchS += clamp(pitchT - this.pitchS, -4 * dt, 4 * dt);
    out.roll = this.rollS;
    out.pitch = this.pitchS;
    out.gs = gs;
    out.vs = f.gnd ? 0 : this.from ? f.vs : out.vz; // reported (fading) rate, not blend motion
    out.gnd = f.gnd;
    // reported altitude consistent with the drawn height (MSL feet)
    out.altFt = f.gnd ? Math.round((f.groundH - f.corr) / FT) : Math.round((out.h - f.corr) / FT);
    out.agl = agl;
    out.groundH = f.groundH;
    out.stale = now - f.t > 90000;
    // lights & phase
    const moving = gs > 1.5;
    const L = this._lights; // per-track object, rewritten in place (no allocation per sample)
    L.nav = true;
    L.beacon = !f.gnd || moving;
    L.strobe = !f.gnd || gs > 18;
    L.landing = (!f.gnd && f.altFt < 10000) || (f.gnd && gs > 22);
    L.taxi = f.gnd && moving && gs <= 22;
    L.logo = f.altFt < 12000;
    out.lights = L;
    out.gear = f.gnd || (agl < 900 && (f.vs < 1 || agl < 300)) ? 1 : 0;
    out.phase = phaseOf(f, agl);
  }

  pushHistory(f) {
    const h = this.history;
    const last = h[h.length - 1];
    if (last && f.t - last.t < 3000) return;
    h.push({ t: f.t, lat: f.lat, lon: f.lon, h: f.gnd ? f.groundH : f.altFt * FT + f.corr });
    if (h.length > 1500) h.shift();
  }
}

function phaseOf(f, agl) {
  const kt = f.gs / KT;
  if (f.gnd) return kt < 2 ? "Parked" : kt < 35 ? "Taxiing" : "Runway roll";
  const fpm = f.vs / FPM;
  if (agl < 900 && fpm > 300) return "Departure";
  if (agl < 1200 && fpm < -300) return "Final approach";
  if (fpm > 400) return "Climbing";
  if (fpm < -400) return "Descending";
  return f.altFt > 18000 ? "Cruise" : "Level flight";
}

export class LiveFeed {
  constructor(heights) {
    this.heights = heights;
    this.tracks = new Map();
    this.skew = 0;
    this.status = null;
    this.connected = false;
    this.listeners = new Set();
    this.lastMsg = 0;
    this.retry = 0;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) fn(ev); }

  connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => { this.connected = true; this.retry = 0; this.emit({ type: "connection", ok: true }); this.sendView(true); };
    ws.onclose = () => {
      this.connected = false;
      this.emit({ type: "connection", ok: false });
      setTimeout(() => this.connect(), Math.min(15000, 1000 * 2 ** this.retry++));
    };
    ws.onerror = () => ws.close();
    ws.onmessage = ev => this.onMessage(JSON.parse(ev.data));
  }

  onMessage(msg) {
    const now = Date.now();
    this.lastMsg = now;
    // clock skew (server - client): transport delay only makes the observed value smaller,
    // so follow the largest observation and relax slowly downwards (clock drift)
    if (msg.now) {
      const s = msg.now - now;
      this.skew = !this.skewInit ? s : s > this.skew ? s : this.skew + (s - this.skew) * 0.02;
      this.skewInit = true;
    }
    if (msg.type === "status") { this.status = msg; this.emit({ type: "status", status: msg }); return; }
    if (msg.type === "snap") {
      // keep existing tracks (and their smoothing state) across reconnects; drop the rest
      const ids = new Set(msg.p?.map(p => p[0]));
      for (const id of this.tracks.keys()) if (!ids.has(id)) this.tracks.delete(id);
    }
    for (const m of msg.m || []) {
      let t = this.tracks.get(m[0]);
      if (!t) { t = new LiveTrack(m[0]); this.tracks.set(m[0], t); }
      t.setMeta(m);
    }
    for (const p of msg.p || []) {
      let t = this.tracks.get(p[0]);
      if (!t) { t = new LiveTrack(p[0]); this.tracks.set(p[0], t); }
      t.setFix(p, this.skew, this.heights, now);
    }
    for (const id of msg.r || []) this.tracks.delete(id);
    this.emit({ type: "data" });
  }

  setView(lat, lon, r) { this.view = { lat, lon, r }; this.sendView(); }
  sendView(force) {
    if (!this.view || !this.connected) return;
    const now = Date.now();
    if (!force && now - (this.lastView || 0) < 1500) return;
    this.lastView = now;
    this.ws.send(JSON.stringify({ type: "view", ...this.view }));
  }

  *aircraft() { for (const t of this.tracks.values()) if (t.fix) yield t; }
  /** per-frame iteration without generator allocations: includes tracks without a fix yet (fix === null), skip those */
  aircraftValues() { return this.tracks.values(); }
  get(id) { return this.tracks.get(id); }
  get count() { return this.tracks.size; }
}
