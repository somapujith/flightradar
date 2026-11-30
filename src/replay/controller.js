// Replay controller: the replay clock, history loading for the open airport, and the narrow hooks
// that let the existing app show the past without fighting the live feed.
//
// While replay is active:
//  - the aircraft layer draws ReplayTracks: ctx.live.aircraftValues() (whose only caller is the
//    layer's update loop) returns them instead of the live tracks;
//  - selection resolves replayed aircraft that are no longer live: main.js looks aircraft up with
//    ctx.live.get(id) || ctx.sim.get(id), and the (never activated) sim's get() falls back to replay;
//  - the selected aircraft's trail is its replayed path (layer.setTrail is substituted);
//  - the sun follows the replay clock: env.offsetHours = state.timeOffset + (replay - now), so the
//    "Layers & time" sun preview still works on top of it.
// The live feed itself is never touched: its tracks keep receiving fixes in the background (the
// watch add-on and anything else reading ctx.live see live data), so returning to live is instant,
// and reaching the live edge while playing hands every aircraft over with the live track's own
// cross-fade (no jump). The hooks are installed once and are inert while replay is off (same
// wrapping pattern as the nearme / cloudgate add-ons).
import { ReplayTrack, decodeAircraft } from "./track.js";
import { FT, clamp, dist } from "../core/geo.js";

const R_KM = 80; // history area around the airport
const WINDOW_MIN = 60;
const REFRESH_MS = 15000; // incremental refresh while replaying
const STALE_MS = 10 * 60e3; // reuse loaded history for the same airport this long (then reload)
const EDGE_MS = 400; // this close to live = live
const HIST_BINS = 60;
export const SPEEDS = [1, 4, 16];

export class Replay {
  constructor(R) {
    this.R = R;
    this.tracks = new Map();
    this.area = null; // { icao, lat, lon, r }
    this.data = null; // { from, to, oldest, gap, gapPark, fetchedAt }
    this.hist = new Float32Array(HIST_BINS); // moving aircraft per minute bin (0..1 normalised)
    this.active = false;
    this.loading = false;
    this.T0 = 0; this.W0 = 0; this.speed = 1; this.paused = false;
    this.lastRefresh = 0; this.trailAt = 0;
    this.listeners = new Set();
    const self = this;
    this.clock = { T: now => self.T(now) };
    this._st = {};
    this.installHooks();
    // the clock ticks right before scene.render() (whose preUpdate runs main.js's layer update):
    // visibility is decided before the layer samples the tracks in the same frame
    this.R.viewer.clock.onTick.addEventListener(() => this.frame());
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) { try { fn(ev); } catch (e) { console.error("[replay] listener", e); } } }

  get ctx() { return this.R.ctx; }
  serverNow(now = Date.now()) { return now + (this.ctx.live?.skew || 0); }
  /** replay time (server ms) at client time `now` */
  T(now = Date.now()) { return this.paused ? this.T0 : this.T0 + (now - this.W0) * this.speed; }
  lagMs(now = Date.now()) { return this.active ? Math.max(0, this.serverNow(now) - this.T(now)) : 0; }
  /** earliest replayable moment */
  get availFrom() { return this.data ? Math.max(this.data.from, this.data.oldest) : this.serverNow() - WINDOW_MIN * 60e3; }

  // ---------------------------------------------------------------- hooks (installed once, inert when off)
  installHooks() {
    const { live, sim, layer } = this.ctx;
    const self = this;
    const av = live.aircraftValues.bind(live);
    live.aircraftValues = () => (self.active ? self.tracks.values() : av());
    if (sim?.get) {
      const sg = sim.get.bind(sim);
      sim.get = id => sg(id) || (self.active ? self.tracks.get(id) : undefined);
    }
    this._setTrail = layer.setTrail.bind(layer);
    layer.setTrail = pts => self._setTrail(self.active && pts ? self.trailPoints() : pts);
  }

  // ---------------------------------------------------------------- data
  airport() { return this.R.state.focusAirport || null; }
  coversAirport(ap) { return !!ap && !!this.area && dist(ap.lat, ap.lon, this.area.lat, this.area.lon) < 25000; }

  async load(ap) {
    this.loading = true; this.emit("loading");
    try {
      const url = `/api/history?lat=${ap.lat.toFixed(4)}&lon=${ap.lon.toFixed(4)}&r=${R_KM}&mins=${WINDOW_MIN}`;
      const r = await fetch(url);
      if (r.status === 404) this.disabled = true; // server without history (HISTORY_ENABLED=false / older backend)
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      this.tracks = new Map();
      this.data = null; // a new area: nothing carried over from the previous one
      this.area = { icao: ap.icao, lat: ap.lat, lon: ap.lon, r: j.r };
      this.merge(j);
      this.data.fetchedAt = Date.now();
      return true;
    } catch (e) {
      console.debug("[replay] history unavailable", e.message);
      return false;
    } finally { this.loading = false; this.emit("loaded"); }
  }

  async refresh() {
    if (!this.area || !this.data || this.refreshing) return;
    this.refreshing = true;
    this.lastRefresh = Date.now();
    try {
      const a = this.area, since = Math.max(0, this.data.to - 30e3);
      const r = await fetch(`/api/history?lat=${a.lat.toFixed(4)}&lon=${a.lon.toFixed(4)}&r=${R_KM}&mins=${WINDOW_MIN}&since=${Math.round(since)}`);
      if (r.ok) this.merge(await r.json());
    } catch { /* next refresh */ } finally { this.refreshing = false; }
  }

  merge(j) {
    for (const a of j.ac || []) {
      let t = this.tracks.get(a.id);
      if (!t) { t = new ReplayTrack(a.id, this.ctx.heights); t.clock = this.clock; this.tracks.set(a.id, t); }
      if (Array.isArray(a.m)) t.setMeta(a.m);
      t.append(decodeAircraft(a, j.from), j.gap, j.gapPark, a.live, Math.max(j.from, j.oldest));
    }
    const prev = this.data;
    this.data = {
      from: prev ? Math.min(prev.from, j.from) : j.from, to: j.to, oldest: j.oldest, gap: j.gap, gapPark: j.gapPark,
      fetchedAt: prev?.fetchedAt || Date.now(),
    };
    if (this.data.from < this.serverNow() - WINDOW_MIN * 60e3) this.data.from = this.serverNow() - WINDOW_MIN * 60e3;
    this.histogram();
    this.emit("data");
  }

  /** moving traffic (airborne or taxiing) per minute over the window, for the scrubber */
  histogram() {
    const end = this.serverNow(), start = end - WINDOW_MIN * 60e3, w = (end - start) / HIST_BINS;
    const c = new Float32Array(HIST_BINS);
    for (const t of this.tracks.values()) {
      let last = -1;
      for (let i = 0; i < t.n; i++) {
        if (t.gnd[i] && t.gs[i] < 3) continue;
        const b = Math.floor((t.t[i] - start) / w);
        if (b < 0 || b >= HIST_BINS || b === last) continue;
        c[b]++; last = b;
      }
    }
    let mx = 1;
    for (const v of c) mx = Math.max(mx, v);
    for (let i = 0; i < HIST_BINS; i++) this.hist[i] = c[i] / mx;
    this.histStart = start; this.histEnd = end;
  }

  /** make sure history for `ap` is loaded (and fresh enough); resolves false when unavailable */
  async ensure(ap) {
    if (this.coversAirport(ap) && this.data && Date.now() - this.data.fetchedAt < STALE_MS) {
      if (Date.now() - this.lastRefresh > 5000) await this.refresh();
      return true;
    }
    if (this._loadP) return this._loadP;
    this._loadP = this.load(ap).finally(() => { this._loadP = null; });
    return this._loadP;
  }

  // ---------------------------------------------------------------- transport
  /** enter replay at server time T (or seek when already replaying) */
  async enter(T) {
    this.wantT = T;
    if (this.active) { this.seek(T); return true; }
    const ap = this.airport() || (this.area && { icao: this.area.icao, lat: this.area.lat, lon: this.area.lon });
    if (!ap) return false;
    const ok = await this.ensure(ap);
    if (!ok) { this.R.api?.toast?.("Replay is not available right now", 2500); return false; }
    if (!this.tracks.size) { this.R.api?.toast?.(`No recorded traffic around ${ap.iata || ap.icao} yet`, 2500); return false; }
    if (this.active) return true;
    this.active = true;
    this.lastRefresh = Date.now();
    this.seek(this.wantT);
    if (this.active) this.emit("enter");
    return this.active;
  }

  seek(T) {
    const now = Date.now(), edge = this.serverNow(now);
    T = clamp(T, this.availFrom, edge);
    if (edge - T < 1500) { if (this.active) this.goLive(true); return; }
    this.T0 = T; this.W0 = now;
    this.applyNow(now);
    this.emit("seek");
  }
  setSpeed(x) {
    const now = Date.now();
    this.T0 = this.T(now); this.W0 = now;
    this.speed = SPEEDS.includes(x) ? x : 1;
    this.emit("speed");
  }
  cycleSpeed() { this.setSpeed(SPEEDS[(SPEEDS.indexOf(this.speed) + 1) % SPEEDS.length]); }
  setPaused(p) {
    const now = Date.now();
    this.T0 = this.T(now); this.W0 = now;
    this.paused = !!p;
    this.emit("pause");
  }

  /** back to live. blend: hand each aircraft over with the live track's own cross-fade */
  goLive(blend = false) {
    if (!this.active) return;
    const now = Date.now();
    if (blend) this.handoff(now);
    this.active = false;
    this.paused = false;
    const { env } = this.ctx;
    if (env) env.offsetHours = this.R.state.timeOffset || 0;
    this._setTrail(null); // main.js redraws the live trail on its next HUD tick
    this.emit("live");
  }

  handoff(now) {
    const live = this.ctx.live, st = this._st;
    for (const rt of this.tracks.values()) {
      if (!rt.fix) continue;
      const lt = live.get(rt.id);
      if (!lt?.fix || lt.fix.gnd !== rt._fx.gnd) continue;
      rt.state(now, st);
      const cur = lt.position(now, {});
      if (dist(cur.lat, cur.lon, st.lat, st.lon) > 3000) continue;
      lt.from = {
        lat: st.lat, lon: st.lon, altFt: st.h / FT, corr: 0, groundH: Math.min(st.groundH, lt.fix.groundH),
        trk: st.track, gs: st.speed > 1.5 ? st.speed : 0, vs: st.vz, gnd: lt.fix.gnd, tr: 0, t: now,
      };
      lt.blend = { t0: now, T: 2.5, TH: 2.5 };
    }
  }

  /** visibility of every track at the replay time (before the layer's next update) */
  applyNow(now = Date.now()) {
    const T = this.T(now);
    for (const t of this.tracks.values()) t.update(T);
    const { env } = this.ctx;
    if (env) env.offsetHours = (this.R.state.timeOffset || 0) + (T - this.serverNow(now)) / 3600e3;
    return T;
  }

  frame() {
    if (!this.active) return;
    const now = Date.now();
    // playing into the live edge: seamless return
    if (!this.paused && this.serverNow(now) - this.T(now) < EDGE_MS) { this.goLive(true); return; }
    if (this.T(now) < this.availFrom) { this.T0 = this.availFrom; this.W0 = now; }
    this.applyNow(now);
    if (this.R.state.selected && now - this.trailAt > 1000) { this.trailAt = now; this._setTrail(this.trailPoints()); }
    // fresh data before reaching the live edge (the handoff then starts from the latest fixes)
    if (now - this.lastRefresh > (this.lagMs(now) < 30e3 ? 3000 : REFRESH_MS)) this.refresh();
    // the user opened another airport: follow it with its own history, same replay time
    const ap = this.airport();
    if (ap && !this.coversAirport(ap) && !this._loadP && now - (this._moveT || 0) > 3000) {
      this._moveT = now;
      const T = this.T(now);
      this._loadP = this.load(ap).finally(() => { this._loadP = null; });
      this._loadP.then(ok => { if (ok && this.active) this.seek(T); });
    }
  }

  /** setTrail points [lon, lat, h, altFt] of the selected aircraft's replayed path */
  trailPoints() {
    const id = this.R.state.selected, t = id && this.tracks.get(id);
    if (!t) return [];
    const pts = t.trail(this.T()).map(p => [p.lon, p.lat, p.h, p.altFt]);
    const e = this.ctx.layer.entry(id);
    if (e && e.ac === t && e.lat != null) pts.push([e.lon, e.lat, e.h, e.altFt]);
    return pts;
  }

  /** debug / automation snapshot */
  snapshot() {
    const now = Date.now();
    let visible = 0;
    for (const t of this.tracks.values()) if (t.fix) visible++;
    return {
      active: this.active, loading: this.loading, paused: this.paused, speed: this.speed,
      T: this.active ? Math.round(this.T(now)) : null, lagS: Math.round(this.lagMs(now) / 1000),
      availFromMinAgo: +((this.serverNow(now) - this.availFrom) / 60e3).toFixed(1),
      area: this.area?.icao || null, tracks: this.tracks.size, visible,
      offsetHours: +(this.ctx.env?.offsetHours || 0).toFixed(4),
    };
  }
}
