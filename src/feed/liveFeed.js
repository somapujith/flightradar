// WebSocket client for the radar3d backend + per-aircraft dead reckoning so the
// traffic moves smoothly at 60 fps between position reports.
import { FT, KT, FPM, D2R, R2D, R_EARTH, clamp, angDiff, norm360, normLon } from "../core/geo.js";
import { categoryOf } from "../data/aircraftTypes.js";

const MAX_EXTRAP_S = 150; // airborne coasting between global sweeps
const BLEND_TAU = 1.4; // s, error-correction time constant

export class LiveTrack {
  constructor(id) {
    this.id = id;
    this.kind = "live";
    this.meta = { cs: "", fl: "", type: "", reg: "", from: "", to: "", al: "", sq: "", src: "", fr24Id: "", cat: "" };
    this.category = "narrow";
    this.fix = null;
    this.off = { lat: 0, lon: 0, h: 0, hdg: 0, t: 0 };
    this.rollS = 0;
    this.pitchS = 0;
    this.lastSampleT = 0;
    this.history = null; // recorded only while selected
  }

  setMeta(m) {
    const [, cs, fl, type, reg, from, to, al, sq, src, fr24Id, cat] = m;
    Object.assign(this.meta, { cs, fl, type, reg, from, to, al, sq, src, fr24Id, cat });
    this.category = categoryOf(type, cat);
  }

  /** p = [id, lat, lon, altFt, trk, gsKt, vsFpm, gnd, tMs, roll, trackRate]; skew = serverNow - clientNow */
  setFix(p, skew, heights, now) {
    const f = {
      lat: p[1], lon: p[2], altFt: p[3], trk: p[4], gs: p[5] * KT, vs: p[6] * FPM, gnd: !!p[7],
      t: p[8] - skew, roll: p[9], tr: p[10],
    };
    if (this.fix && this.fix.t >= f.t) return;
    const ap = heights.nearestAirport(f.lat, f.lon);
    f.groundH = heights.groundAt(f.lat, f.lon, ap);
    f.corr = heights.correctionAt(f.lat, f.lon, ap);
    // estimate track rate from consecutive fixes if not reported
    if (f.tr == null && this.fix && !f.gnd) {
      const dt = (f.t - this.fix.t) / 1000;
      if (dt > 0.8 && dt < 25) f.tr = clamp(angDiff(this.fix.trk, f.trk) / dt, -4, 4);
    }
    if (f.tr == null) f.tr = 0;
    if (this.fix) {
      // keep the displayed position continuous: remember the error and decay it
      const a = this.extrapolate(this.fix, now, {}), b = this.extrapolate(f, now, {});
      const dLat = a.lat - b.lat + this.off.lat * this.decay(now), dLon = normLon(a.lon - b.lon) + this.off.lon * this.decay(now);
      const dH = a.h - b.h + this.off.h * this.decay(now);
      const meters = Math.hypot(dLat * D2R * R_EARTH, dLon * D2R * R_EARTH * Math.cos(f.lat * D2R));
      if (meters < 8000 && Math.abs(dH) < 3000) {
        this.off = { lat: dLat, lon: dLon, h: dH, hdg: angDiff(b.hdg, a.hdg) + this.off.hdg * this.decay(now), t: now };
      } else this.off = { lat: 0, lon: 0, h: 0, hdg: 0, t: now };
    }
    this.fix = f;
    if (this.history) this.pushHistory(f);
  }

  decay(now) { return Math.exp(-Math.max(0, now - this.off.t) / 1000 / BLEND_TAU); }

  extrapolate(f, now, out) {
    let dt = clamp((now - f.t) / 1000, 0, MAX_EXTRAP_S);
    const v = f.gnd && f.gs < 1.5 ? 0 : f.gs;
    const w = f.gnd ? 0 : clamp(f.tr, -4, 4) * D2R * (dt < 20 ? 1 : 20 / dt);
    const th = f.trk * D2R;
    let dE, dN;
    if (Math.abs(w) < 1e-4) { dE = v * Math.sin(th) * dt; dN = v * Math.cos(th) * dt; }
    else {
      dE = (v / w) * (Math.cos(th) - Math.cos(th + w * dt));
      dN = (v / w) * (Math.sin(th + w * dt) - Math.sin(th));
    }
    out.lat = f.lat + (dN / R_EARTH) * R2D;
    out.lon = f.lon + (dE / (R_EARTH * Math.cos(f.lat * D2R))) * R2D;
    out.hdg = norm360(f.trk + w * dt * R2D);
    if (f.gnd) out.h = f.groundH;
    else {
      const vt = dt < 15 ? dt : 15 + (dt - 15) * 0.2;
      out.h = Math.max(f.groundH, f.altFt * FT + f.corr + f.vs * vt);
    }
    return out;
  }

  /** Fills `out` with the display state at time `now` (ms). */
  sample(now, out) {
    const f = this.fix;
    this.extrapolate(f, now, out);
    const k = this.decay(now);
    out.lat += this.off.lat * k;
    out.lon = normLon(out.lon + this.off.lon * k);
    out.h = Math.max(f.groundH, out.h + this.off.h * k);
    out.hdg = norm360(out.hdg + this.off.hdg * k);
    const dt = clamp((now - this.lastSampleT) / 1000, 0, 0.5);
    this.lastSampleT = now;
    const gs = f.gs;
    let rollT = 0, pitchT = 0;
    const agl = out.h - f.groundH;
    if (!f.gnd) {
      // positive = right bank (Cesium roll about +x, same sign as ADS-B roll)
      rollT = f.roll != null && now - f.t < 15000 ? f.roll : clamp(Math.atan(gs * f.tr * D2R / 9.81) * R2D, -32, 32);
      const fpa = Math.atan2(f.vs, Math.max(gs, 40)) * R2D;
      pitchT = clamp(fpa + (agl < 1500 ? 3.5 : 2.2), -8, 18);
    }
    this.rollS += clamp(rollT - this.rollS, -8 * dt, 8 * dt);
    this.pitchS += clamp(pitchT - this.pitchS, -4 * dt, 4 * dt);
    out.roll = this.rollS;
    out.pitch = this.pitchS;
    out.gs = gs;
    out.vs = f.gnd ? 0 : f.vs;
    out.gnd = f.gnd;
    out.altFt = f.gnd ? Math.round((f.groundH - f.corr) / FT) : f.altFt + (f.vs * clamp((now - f.t) / 1000, 0, 15)) / FT;
    out.agl = agl;
    out.groundH = f.groundH;
    out.stale = now - f.t > 90000;
    // lights & phase
    const moving = gs > 1.5;
    out.lights = {
      nav: true,
      beacon: !f.gnd || moving,
      strobe: !f.gnd || gs > 18,
      landing: (!f.gnd && f.altFt < 10000) || (f.gnd && gs > 22),
      taxi: f.gnd && moving && gs <= 22,
      logo: f.altFt < 12000,
    };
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
    if (msg.now) this.skew = this.skew ? this.skew * 0.9 + (msg.now - now) * 0.1 : msg.now - now;
    if (msg.type === "status") { this.status = msg; this.emit({ type: "status", status: msg }); return; }
    if (msg.type === "snap") this.tracks.clear();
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
  get(id) { return this.tracks.get(id); }
  get count() { return this.tracks.size; }
}
