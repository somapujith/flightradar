// Watched-flight state machine. Reads the live feed's tracks (R.ctx.live: the same LiveTrack objects
// the aircraft layer draws from). The feed is global, so off-screen flights keep updating; and unlike
// the layer's per-frame sampling (paused with requestAnimationFrame in a background tab, far traffic
// sampled every 3rd / 8th frame) the raw fixes keep arriving over the WebSocket while the tab is hidden.
//
// Events (each at most once per flight leg, ground / air changes confirmed over a few seconds so a
// flickering on-ground flag does not fire twice):
//   taxi     moving on the ground before departure (pushback / taxi-out)
//   takeoff  ground -> air            tod   top of descent (left cruise, descending)
//   landing  air -> ground            lost  no fresh position for 10 min (not after landing)
//   back     position again after "lost"
//   delay    FR24 schedule: estimated departure / arrival >= 15 min after scheduled (only when the
//            server's /api/flight/:id details carry time.schedDep / estDep / schedArr / estArr / eta)

export const CFG = {
  tickMs: 2000,
  confirmMs: 6000,        // a ground <-> air change must hold this long
  todMs: 30000,           // a descent from cruise must hold this long
  lostMs: 10 * 60e3,
  freshMs: 120e3,         // a fix older than this is not a position "now"
  taxiMs: 2.2,            // m/s (~4 kt) on the ground = on the move
  rebaseMs: 3 * 3600e3,   // a stored state older than this is re-learned silently
  detailsMs: 5 * 60e3,    // schedule poll per watched flight
  delayMin: 15,
  nearApM: 8000,          // "at" an airport
};

const D2R = Math.PI / 180;
const FPM = 0.00508;
function dist(la1, lo1, la2, lo2) {
  const p1 = la1 * D2R, p2 = la2 * D2R;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * D2R / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export class Monitor {
  /** emit(w, kind, extra) is called for every event */
  constructor(R, store, emit) {
    this.R = R;
    this.store = store;
    this.emit = emit;
    this.sessionT = 0; // first moment this session the feed had data (the "lost" clock starts here)
    this.fetching = false;
  }

  /** the live track for a watch; re-acquired by callsign / registration if its id disappeared */
  track(w, now) {
    const live = this.R.ctx.live;
    const t = live.get(w.id);
    if (t) return t;
    if (!w.cs && !w.reg) return null;
    if (now - (w._findT || 0) < 10000) return null;
    w._findT = now;
    for (const c of live.tracks.values()) {
      if (!c.fix || c.id === w.id || this.store.has(c.id)) continue;
      const m = c.meta;
      if ((w.cs && m.cs === w.cs && (!w.reg || !m.reg || m.reg === w.reg)) || (!w.cs && w.reg && m.reg === w.reg)) {
        const old = w.id;
        if (this.store.rekey(w, c.id)) this.emit(w, "rekey", { old });
        return c;
      }
    }
    return null;
  }

  tick(now = Date.now()) {
    const live = this.R.ctx.live;
    const feedOk = !!live?.connected && live.count > 0;
    if (feedOk && !this.sessionT) this.sessionT = now;
    for (const w of this.store.list()) {
      const t = this.track(w, now);
      const f = t?.fix;
      if (t) this.meta(w, t);
      if (f && now - f.t < CFG.freshMs) this.observe(w, f, now);
      else if (feedOk) this.checkLost(w, now);
      this.details(w, now);
    }
  }

  meta(w, t) {
    const m = t.meta;
    for (const k of ["cs", "reg", "fl", "from", "to"]) if (m[k] && m[k] !== w[k]) { w[k] = m[k]; this.store.dirty = true; }
  }

  /** nearest airport code within `r` m, or "" */
  airportAt(lat, lon, r = CFG.nearApM) {
    const n = this.R.ctx.airports?.nearest?.(lat, lon, r, 1);
    return n?.ap ? n.ap.iata || n.ap.icao : "";
  }
  near(code, lat, lon) {
    const ap = code && this.R.ctx.airports?.get?.(code);
    return !!ap && dist(lat, lon, ap.lat, ap.lon) < CFG.nearApM;
  }

  observe(w, f, now) {
    const s = w.st, gnd = !!f.gnd, gs = f.gs || 0, alt = f.altFt || 0, vsFpm = (f.vs || 0) / FPM;
    const first = !w._s0; // first look this session: a stored state that disagrees changed while the page was closed
    if (first) w._s0 = now;
    if (f.t > s.seenT) { s.seenT = f.t; if (now - (w._saveT || 0) > 60e3) { w._saveT = now; this.store.dirty = true; } }
    if (s.lost) { s.lost = false; this.store.dirty = true; this.emit(w, "back"); }
    if (!s.init || s.gnd === null || now - s.obsT > CFG.rebaseMs) {
      // first look (or a long-stale stored state): learn the current state, no events
      Object.assign(s, { init: true, gnd, obsT: now, maxAlt: gnd ? 0 : alt });
      if (!gnd) s.airborne = true;
      if (gnd && gs > CFG.taxiMs) w.ev.taxi = now; // already rolling when watched: no taxi-out alert
      // on the ground at its destination (not its origin): it has arrived
      if (gnd && !s.landedAt && this.near(w.to, f.lat, f.lon) && !this.near(w.from, f.lat, f.lon)) { s.airborne = true; s.landedAt = now; }
      w._pg = null; w._pt = 0; w._pd = 0;
      this.store.dirty = true;
      return;
    }
    s.obsT = now;
    // ground <-> air
    if (gnd !== s.gnd) {
      if (!w._pg || w._pg.gnd !== gnd) w._pg = { gnd, since: now, late: first };
      else if (now - w._pg.since >= CFG.confirmMs) {
        const late = w._pg.late;
        w._pg = null;
        s.gnd = gnd;
        this.store.dirty = true;
        if (gnd) {
          s.landedAt = now; w.ev.landing = now;
          this.emit(w, "landing", { at: this.airportAt(f.lat, f.lon) || w.to, late });
        } else {
          s.airborne = true; s.landedAt = 0; s.maxAlt = alt; w.ev.takeoff = now; w.ev.tod = 0; w.ev.lost = 0;
          this.emit(w, "takeoff", { at: this.airportAt(f.lat, f.lon, 15000) || w.from, late });
        }
      }
    } else w._pg = null;

    if (s.gnd === false) {
      if (alt > s.maxAlt + 100) { s.maxAlt = alt; this.store.dirty = true; }
      // top of descent: well below the highest level since take-off and descending, sustained
      const descending = !w.ev.tod && s.maxAlt >= 15000 && alt < s.maxAlt - 2500 && vsFpm < -500;
      if (!descending) w._pd = 0;
      else if (!w._pd) w._pd = now;
      else if (now - w._pd >= CFG.todMs) { w._pd = 0; w.ev.tod = now; this.store.dirty = true; this.emit(w, "tod"); }
    } else if (s.gnd === true && !s.airborne && !w.ev.taxi) {
      // pushback / taxi-out: on the move before departure
      if (gs <= CFG.taxiMs) w._pt = 0;
      else if (!w._pt) w._pt = now;
      else if (now - w._pt >= CFG.confirmMs) {
        w._pt = 0; w.ev.taxi = now; this.store.dirty = true;
        this.emit(w, "taxi", { at: this.airportAt(f.lat, f.lon) || w.from });
      }
    }
  }

  checkLost(w, now) {
    const s = w.st;
    if (s.lost || s.landedAt || !this.sessionT) return;
    if (now - Math.max(s.seenT || 0, this.sessionT) <= CFG.lostMs) return;
    s.lost = true; w.ev.lost = now; this.store.dirty = true;
    this.emit(w, "lost", { min: Math.round((now - (s.seenT || this.sessionT)) / 60e3) });
  }

  // ---------------------------------------------------------------- schedule (delays)
  details(w, now) {
    if (this.fetching || w.st.landedAt || now - (w._dT || 0) < CFG.detailsMs) return;
    w._dT = now;
    this.fetching = true;
    const id = w.id;
    fetch(`/api/flight/${encodeURIComponent(id)}`)
      .then(r => (r.ok ? r.json() : null))
      .then(r => { if (this.store.get(id) === w) this.onDetails(w, r?.details); })
      .catch(() => { /* schedule is optional */ })
      .finally(() => { this.fetching = false; });
  }

  onDetails(w, d) {
    if (!d || d.error || typeof d !== "object") return;
    if (!w.from && (d.origin?.iata || d.origin?.icao)) w.from = d.origin.iata || d.origin.icao;
    if (!w.to && (d.destination?.iata || d.destination?.icao)) w.to = d.destination.iata || d.destination.icao;
    const T = d.time || {};
    const ok = v => Number.isFinite(v) && v > 0;
    const departed = w.st.airborne || ok(T.realDep);
    if (!departed && ok(T.schedDep) && ok(T.estDep)) this.delay(w, "dlyDep", "departure", T.estDep, T.schedDep);
    else if (departed && !ok(T.realArr) && ok(T.schedArr) && (ok(T.estArr) || ok(T.eta))) this.delay(w, "dlyArr", "arrival", ok(T.estArr) ? T.estArr : T.eta, T.schedArr);
  }

  delay(w, key, kind, est, sched) {
    const min = Math.round((est - sched) / 60);
    if (min < CFG.delayMin || min < (w.ev[key] || 0) + CFG.delayMin) return;
    w.ev[key] = min;
    this.store.dirty = true;
    this.emit(w, "delay", { kind, min, est });
  }
}
