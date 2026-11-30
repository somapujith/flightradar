import { wsUrl } from "../core/apiBase.js";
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
import { FT, KT, FPM, D2R, R2D, R_EARTH, clamp, angDiff, norm360, normLon } from "../core/geo.js";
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

// Exact fast paths of geo.js normLon / norm360 / angDiff / lerpAngle for the per-frame sampling: the
// same arithmetic, minus the floating-point remainders (libm calls) where the operand is already in
// range. There a % 360 === a, and for 360 <= b < 720 (b % 360) === b - 360 exactly (Sterbenz), so the
// results are bit-identical to the geo.js versions, which handle everything else.
const nLon = lon => {
  const a = lon + 180;
  if (a >= 0 && a < 360) { const b = a + 360; return (b < 720 ? b - 360 : 0) - 180; }
  return normLon(lon);
};
const n360 = a => {
  if (a >= 0 && a < 360) { const b = a + 360; return b < 720 ? b - 360 : 0; }
  if (a > -360 && a < 0) { const b = a + 360; return b < 360 ? b : 0; }
  return norm360(a);
};
const aDiff = (a, b) => {
  const x = b - a;
  if (x > -360 && x < 360) {
    const y = x + 540;
    const d = (y < 360 ? y : y < 720 ? y - 360 : y - 720) - 180;
    return d === -180 ? 180 : d;
  }
  return angDiff(a, b);
};
const lerpAng = (a, b, t) => n360(a + aDiff(a, b) * t);

// Per-fix constants of LiveTrack.extrapolate() (trig, caps, height limits): pure functions of the fix
// fields, computed once per fix instead of on every call (2 calls per sample, 4 while blending).
// setFix() attaches them to the fix / blend-source objects it creates (which are never written
// afterwards), under a symbol so they stay invisible to JSON / Object.keys. Fix objects made elsewhere
// (e.g. the replay hand-off's blend source, ReplayTrack's rewritten fix) carry none and are evaluated
// afresh on every call (into the shared scratch KX), exactly as before.
const FK = Symbol("extrapolate constants");
class FixConsts {
  constructor() {
    this.cap = 0; this.easeS = 0; this.full = 0; this.v = 0; this.w = 0; this.vw = 0; this.turnMax = -1;
    this.th = 0; this.cosTh = 0; this.sinTh = 0; this.hdgE = 0; this.vsE = 0; this.vcE = 0; this.dE0 = 0; this.dN0 = 0;
    this.lonDen = 1; this.climb = false; this.tFull = 0; this.kFade = 0; this.h0 = 0; this.hTop = 0; this.floor = 0; this.floorOn = false; this.vsFade = 0;
  }

  /** (every expression is the one extrapolate() evaluated per call before, same operand order: bit-identical) */
  fill(f) {
    const cap = f.gnd ? MAX_EXTRAP_GND_S : MAX_EXTRAP_S, easeS = f.gnd ? 8 : 30;
    const v = f.gnd && f.gs < 1.5 ? 0 : f.gs;
    const w = f.gnd ? 0 : clamp(f.tr, -3, 3) * D2R;
    this.cap = cap; this.easeS = easeS; this.full = cap - easeS; this.v = v; this.w = w; this.vw = v / w;
    // a turn lasts min(dt, turnMax); turnMax -1 = flying straight
    this.turnMax = Math.abs(w) < 1e-4 ? -1 : Math.min(MAX_TURN_S, (MAX_TURN_DEG * D2R) / Math.abs(w));
    const th = f.trk * D2R;
    this.th = th; this.cosTh = Math.cos(th); this.sinTh = Math.sin(th);
    // heading after the turn (or straight on) is constant, and so are its trig / the turn's offset
    const th2 = th + w * (this.turnMax < 0 ? 0 : this.turnMax);
    const cosE = Math.cos(th2), sinE = Math.sin(th2);
    this.hdgE = norm360(th2 * R2D);
    this.vsE = v * sinE; this.vcE = v * cosE;
    this.dE0 = this.turnMax > 0 ? this.vw * (this.cosTh - cosE) : 0;
    this.dN0 = this.turnMax > 0 ? this.vw * (sinE - this.sinTh) : 0;
    this.lonDen = R_EARTH * Math.max(0.01, Math.cos(f.lat * D2R));
    const climb = f.vs > 0;
    this.climb = climb; this.tFull = climb ? 30 : 15; this.kFade = climb ? 0.6 : 0.25;
    this.h0 = f.altFt * FT + f.corr;
    this.hTop = Math.max(this.h0, 12500); // ~41000 ft
    this.floor = f.groundH + 300;
    this.floorOn = this.h0 > this.floor;
    this.vsFade = f.vs * this.kFade;
    return this;
  }
}
/** freeze a fix created here: attach its extrapolation constants (the object must not change afterwards) */
const sealFix = f => { f[FK] = new FixConsts().fill(f); return f; };
// scratch outputs, shared by all tracks (each use is complete before the next starts; one module-wide
// set stays in cache, 12k per-track sets did not): A / B setFix, C position(), Q state() + setFix,
// KX constants of foreign fix objects
const SA = {}, SB = {}, SC = {}, SQ = {}, KX = new FixConsts();

export class LiveTrack {
  constructor(id) {
    this.id = id;
    this.kind = "live";
    this.meta = { cs: "", fl: "", type: "", reg: "", from: "", to: "", al: "", sq: "", src: "", fr24Id: "", cat: "" };
    this.category = "narrow";
    this.fix = null;
    this._layerNext = 0; // render/aircraftLayer.js: next frame its tier is due (next to `fix`: both read per frame)
    this.from = null; // virtual fix the display is cross-fading away from
    this.blend = { t0: 0, T: 1, TH: 1 };
    this.rollS = 0;
    this.pitchS = 0;
    this.hdgRate = 0;
    this.lastHdg = null;
    this.lastSampleT = 0;
    this.history = null; // recorded only while selected
    this._layerEntry = null; // render/aircraftLayer.js: this track's layer entry (lookup cache, owned by the layer)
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
    sealFix(f); // complete: never written again
    if (this.fix) {
      // on-screen state now, turned into a virtual fix moving with the on-screen velocity
      const cur = this.state(now, SA), nxt = this.extrapolate(f, now, SB);
      const errM = Math.hypot((cur.lat - nxt.lat) * D2R * R_EARTH, normLon(cur.lon - nxt.lon) * D2R * R_EARTH * Math.cos(f.lat * D2R));
      const dH = cur.h - nxt.h;
      const snapM = f.gnd ? 600 : Math.max(3000, Math.min(20000, f.gs * 60));
      if (errM < snapM && Math.abs(dH) < 3000) {
        const moving = cur.speed > 1.5;
        this.from = sealFix({
          lat: cur.lat, lon: cur.lon, altFt: cur.h / FT, corr: 0, groundH: Math.min(cur.groundH, f.groundH),
          trk: moving ? cur.track : cur.hdg, gs: moving ? cur.speed : 0,
          // vertical: on-screen rate, but never more than the reported one (no runaway climb from chained blends)
          vs: clamp(cur.vz, -Math.abs(this.fix.vs) - 2, Math.abs(this.fix.vs) + 2),
          gnd: this.fix.gnd && f.gnd, tr: 0, t: now,
        });
        // blend duration: smoothstep peaks at 1.5x its mean rate and 6x gap/T^2 acceleration, so
        // keep the correction below ~1/3 of the speed and the felt acceleration below ~0.5 g
        const nx2 = this.extrapolate(f, now + 100, SQ);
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
    // per-fix constants (see FixConsts): only the time-dependent part is evaluated here
    const k = f[FK] || KX.fill(f);
    const ageS = Math.max(0, (now - f.t) / 1000);
    const cap = k.cap, easeS = k.easeS;
    const dt = travel(ageS, cap, easeS);
    const v = k.v;
    // constant turn for tTurn seconds, then straight ahead on the resulting heading
    let dE = 0, dN = 0, tTurn;
    if (k.turnMax < 0 || dt >= k.turnMax) {
      // straight on (no turn, or the turn is complete): constant heading
      if (k.turnMax < 0) tTurn = 0;
      else { tTurn = k.turnMax; dE = k.dE0; dN = k.dN0; }
      const rest = dt - tTurn;
      dE += k.vsE * rest; dN += k.vcE * rest;
      out.hdg = k.hdgE;
    } else {
      tTurn = Math.min(dt, k.turnMax); // = dt (0 before the turn starts)
      const th2 = k.th + k.w * tTurn, sin2 = Math.sin(th2), cos2 = Math.cos(th2);
      if (tTurn > 0) {
        dE = k.vw * (k.cosTh - cos2);
        dN = k.vw * (sin2 - k.sinTh);
      }
      const rest = dt - tTurn;
      dE += v * sin2 * rest; dN += v * cos2 * rest;
      out.hdg = n360(th2 * R2D);
    }
    out.lat = clamp(f.lat + (dN / R_EARTH) * R2D, -89.9, 89.9);
    out.lon = nLon(f.lon + (dE / k.lonDen) * R2D);
    // analytic velocity of this trajectory: no second evaluation needed when not blending
    out.speed = v * (ageS <= k.full ? 1 : ageS >= cap ? 0 : 1 - (ageS - cap + easeS) / easeS);
    if (f.gnd) { out.h = f.groundH; out.vz = 0; }
    else {
      // full vertical rate at first, then fading: climbs usually go on for minutes (up to
      // cruise), descents level off / get vectored, so they fade sooner and stop at 300 m AGL
      const tFull = k.tFull;
      const a = Math.min(ageS, cap);
      const vt = a < tFull ? a : tFull + (a - tFull) * k.kFade;
      const raw = k.h0 + f.vs * vt;
      let h = raw;
      if (k.climb) h = Math.min(h, k.hTop); // ~41000 ft
      else if (k.floorOn) h = Math.max(h, k.floor);
      h = Math.max(f.groundH, h);
      out.h = h;
      out.vz = h !== raw ? 0 : a < tFull ? f.vs : a < cap ? k.vsFade : 0;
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
    const p0 = this.extrapolate(from, now, SC);
    const s = ease(x / this.blend.T), sh = ease(x / this.blend.TH);
    out.lat = p0.lat + (out.lat - p0.lat) * s;
    out.lon = nLon(p0.lon + nLon(out.lon - p0.lon) * s);
    out.h = Math.max(Math.min(f.groundH, from.groundH), p0.h + (out.h - p0.h) * sh);
    out.hdg = lerpAng(p0.hdg, out.hdg, s);
    return out;
  }

  /** display state incl. on-screen velocity: speed (m/s), track (deg), vz (m/s) */
  state(now, out) {
    if (this.from && now - this.blend.t0 > 1000 * Math.max(this.blend.T, this.blend.TH)) this.from = null;
    this.position(now, out);
    out.groundH = this.fix.groundH;
    if (!this.from) { out.track = out.hdg; return out; } // fast path: analytic velocity from extrapolate()
    const q = this.position(now + 100, SQ);
    const dE = nLon(q.lon - out.lon) * D2R * R_EARTH * Math.cos(out.lat * D2R), dN = (q.lat - out.lat) * D2R * R_EARTH;
    out.speed = Math.hypot(dE, dN) * 10;
    out.track = n360(Math.atan2(dE, dN) * R2D);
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
    if (this.lastHdg != null && dt > 0) this.hdgRate += (clamp(aDiff(this.lastHdg, out.hdg) / dt, -6, 6) - this.hdgRate) * Math.min(1, dt * 3);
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

// ---------------------------------------------------------------- live feed (WebSocket)
// Asks for the compact binary protocol (/ws?v=2&z=1, see src/feed/wire.js / server/wire.js); a
// server that does not speak it (older backend, the JSON mock feed) answers in JSON, which is
// handled exactly as before. The view message tells the server what this tab looks at (coarse
// camera, ids to keep fresh, hidden / replay) so it can send far-away traffic less often.
import { WireDecoder, KIND_SNAP, isGzip, canGunzip, gunzip } from "./wire.js";

const VIEW_MS = 1500;
const R2D_ = 180 / Math.PI;
const round5 = v => Math.round(v * 5) / 5; // 0.2 deg grid (~22 km): the camera position is never sent precisely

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
    this.proto = 0; // protocol the server answered with: 1 JSON, 2 binary
    this.rx = { bytes: 0, msgs: 0, since: Date.now() }; // received payload (diagnostics)
    this.byIdx = []; // binary protocol: aircraft index -> LiveTrack
    this.sink = this.makeSink();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => this.sendView(true));
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) fn(ev); }

  connect() {
    const base = wsUrl();
    const ws = new WebSocket(`${base}${base.includes("?") ? "&" : "?"}v=2${canGunzip() ? "&z=1" : ""}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    const dec = new WireDecoder();
    let pending = null; // a gunzip in flight: later messages queue behind it (order matters)
    const settle = p => {
      const w = p.catch(e => this.dropped(ws, e)).then(() => { if (pending === w) pending = null; });
      pending = w;
    };
    ws.onopen = () => { this.connected = true; this.retry = 0; this.viewLists = ""; this.emit({ type: "connection", ok: true }); this.sendView(true); };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.emit({ type: "connection", ok: false });
      setTimeout(() => this.connect(), Math.min(15000, 1000 * 2 ** this.retry++));
    };
    ws.onerror = () => ws.close();
    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      const d = ev.data;
      this.rx.bytes += typeof d === "string" ? d.length : d.byteLength;
      this.rx.msgs++;
      if (pending) { settle(pending.then(() => (this.ws === ws ? this.receive(d, dec, ws) : null))); return; }
      let r;
      try { r = this.receive(d, dec, ws); } catch (e) { this.dropped(ws, e); return; }
      if (r) settle(r);
    };
  }

  /** one message of either protocol; returns a promise while a gzipped frame is being inflated */
  receive(d, dec, ws) {
    if (typeof d === "string") { if (!this.proto) this.proto = 1; this.onMessage(JSON.parse(d)); return null; }
    const u = new Uint8Array(d);
    if (isGzip(u)) return gunzip(u).then(b => { if (this.ws === ws) this.onFrame(b, dec); });
    this.onFrame(u, dec);
    return null;
  }

  /** an undecodable message: start over with a fresh connection (and snapshot) */
  dropped(ws, e) {
    console.warn("[feed] bad message, reconnecting:", e?.message || e);
    if (this.ws === ws) try { ws.close(); } catch { /* ignore */ }
  }

  clock(serverNow, now) {
    // clock skew (server - client): transport delay only makes the observed value smaller,
    // so follow the largest observation and relax slowly downwards (clock drift)
    const s = serverNow - now;
    this.skew = !this.skewInit ? s : s > this.skew ? s : this.skew + (s - this.skew) * 0.02;
    this.skewInit = true;
  }

  onMessage(msg) {
    const now = Date.now();
    this.lastMsg = now;
    if (msg.now) this.clock(msg.now, now);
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

  /** binary frame (src/feed/wire.js) */
  onFrame(u, dec) {
    this.proto = 2;
    dec.decode(u, this.sink);
  }

  /** applies decoded binary frames to the tracks (same LiveTrack API as the JSON path) */
  makeSink() {
    const self = this;
    let now = 0, ids = null;
    return {
      begin(kind, serverNow) {
        now = Date.now();
        self.lastMsg = now;
        self.clock(serverNow, now);
        // snapshot: indices start over; tracks that are not in it are dropped at the end
        if (kind === KIND_SNAP) { self.byIdx = []; ids = new Set(); } else ids = null;
      },
      remove(idx) {
        const t = self.byIdx[idx];
        if (!t) return;
        if (self.tracks.get(t.id) === t) self.tracks.delete(t.id);
        self.byIdx[idx] = undefined;
      },
      def(idx, full, id, v, has) {
        let t = self.byIdx[idx];
        if (full) {
          if (t && t.id !== id) { if (self.tracks.get(t.id) === t) self.tracks.delete(t.id); t = undefined; }
          if (!t) {
            t = self.tracks.get(id);
            if (!t) { t = new LiveTrack(id); self.tracks.set(id, t); }
            self.byIdx[idx] = t;
          }
          ids?.add(id);
        } else if (!t) return;
        const M = t.meta;
        // same layout as the JSON protocol's metadata rows (fr24Id is not sent: the browser never uses it)
        t.setMeta([t.id, has & 1 ? v[0] : M.cs, has & 2 ? v[1] : M.fl, has & 4 ? v[2] : M.type, has & 8 ? v[3] : M.reg,
          has & 16 ? v[4] : M.from, has & 32 ? v[5] : M.to, has & 64 ? v[6] : M.al, has & 128 ? v[7] : M.sq,
          M.src, full ? "" : M.fr24Id, has & 256 ? v[8] : M.cat]);
      },
      pos(idx, p, src) {
        const t = self.byIdx[idx];
        if (!t) return;
        p[0] = t.id;
        t.setFix(p, self.skew, self.heights, now);
        t.meta.src = src;
      },
      end(kind) {
        if (kind === KIND_SNAP && ids) for (const id of self.tracks.keys()) if (!ids.has(id)) self.tracks.delete(id);
        ids = null;
        self.emit({ type: "data" });
      },
    };
  }

  setView(lat, lon, r) { this.view = { lat, lon, r }; this.sendView(); }

  /** what the server needs to pace this tab's updates (coarse camera and ids only; no precise location) */
  viewExtras() {
    const R = typeof window !== "undefined" ? window.__radar : null;
    const hid = typeof document !== "undefined" && document.hidden ? 1 : 0;
    const x = { hid, bg: hid, cam: null, keep: [], pts: [] };
    try {
      if (R?.replay?.controller?.active) x.bg = 1; // replay draws recorded traffic, not the feed
      const c = R?.viewer?.camera?.positionCartographic;
      if (c && Number.isFinite(c.height)) x.cam = [round5(c.latitude * R2D_), round5(c.longitude * R2D_), Math.round(c.height / 100) / 10];
      const keep = new Set([R?.state?.selected, R?.ctx?.camCtl?.targetId, R?.tour?.droneId, window.__nearme?.skyState?.target]);
      for (const w of R?.watch?.list?.() || []) keep.add(w.id);
      x.keep = [...keep].filter(id => typeof id === "string" && id).slice(0, 40).sort();
      // "flights near me" (alerts / open panel): its area stays fresh too, on the same coarse grid the
      // nearme add-on already uses when the view is close to the user's location
      const nm = window.__nearme, s = nm?.settings;
      if (s?.loc && (s.alerts || nm._self?.panel?.open)) x.pts = [[round5(s.loc.lat), round5(s.loc.lon), (s.radiusKm || 25) + 30]];
    } catch { /* add-on state is optional */ }
    return x;
  }

  sendView(force) {
    if (!this.connected || this.ws?.readyState !== 1) return;
    const now = Date.now();
    const x = this.viewExtras();
    const lists = JSON.stringify([x.keep, x.pts]);
    const key = `${x.bg}|${x.hid}|${lists}`;
    if (!force && now - (this.lastView || 0) < VIEW_MS && key === this.viewKey) return;
    if (!this.view && !x.hid) return;
    this.lastView = now;
    this.viewKey = key;
    // hidden tab: no lat / lon, so the server neither refreshes its fetch focus for it (as before:
    // a hidden tab sent nothing) nor sends it more than the keep-list / "near me" area
    const msg = x.hid ? { type: "view", hid: 1, bg: 1 } : { type: "view", ...this.view, bg: x.bg };
    if (x.cam && !x.hid) msg.cam = x.cam;
    if (lists !== this.viewLists) { msg.keep = x.keep; msg.pts = x.pts; this.viewLists = lists; }
    this.ws.send(JSON.stringify(msg));
  }

  *aircraft() { for (const t of this.tracks.values()) if (t.fix) yield t; }
  /** per-frame iteration without generator allocations: includes tracks without a fix yet (fix === null), skip those */
  aircraftValues() { return this.tracks.values(); }
  get(id) { return this.tracks.get(id); }
  get count() { return this.tracks.size; }
}
