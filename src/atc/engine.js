// ATC engine for the focused airport: METAR -> ATIS (letter advances on change), radio transcript
// generated from real events (sim flights: exact timelines; live traffic: phase/geometry inference),
// movement counters and the "next movements" lists. Runs at ~2 Hz, no per-frame work.
import { toLocal, angDiff, dist, bearing, hashStr, KT } from "../core/geo.js";
import { PHASE, PHASE_NAMES, STRIDE } from "../sim/planner.js";
import { buildAtis, frequencies, isUS, stationNames, unitCall, LETTERS, CS, L, tok, finish } from "./phrase.js";
import { telephony } from "./telephony.js";
import * as D from "./dialog.js";

const MAX_LINES = 260;
const BACKFILL_S = 300;     // on tune-in, replay the last 5 min of sim radio traffic
const LS_KEY = "aeroscope.atc.atis";
const store = {
  get() { try { return JSON.parse(localStorage.getItem(LS_KEY) || "{}"); } catch { return {}; } },
  set(v) { try { localStorage.setItem(LS_KEY, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const lineDur = l => 1.4 + l.t.length / 15; // seconds of air time
// telephony() (regex + table lookups) memoised per callsign / registration; no wake suffix is
// requested here, so the type does not change the result
const telCache = new Map();
const tel = (cs, reg) => {
  const k = `${cs || ""}|${reg || ""}`;
  let v = telCache.get(k);
  if (!v) { if (telCache.size > 5000) telCache.clear(); v = telephony(cs, reg); telCache.set(k, v); }
  return v;
};

export class AtcEngine {
  constructor(R) {
    this.R = R;
    this.ctx = R.ctx;
    this.ap = null;
    this.lines = [];
    this.pending = [];
    this.listeners = new Set();
    this.seq = 0;
    this.timelines = new WeakMap();
    this.live = new Map();
    this.metar = null;
    this.metarT = 0;
    this.atis = null;
    this.busy = {};
    this.acBusy = new Map();
    this.moves = { dep: new Map(), arr: new Map() };
    this.tunedAt = 0;
    this.segIndex = new WeakMap();
    this.exitCache = new WeakMap();
    this._s = {};
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) { try { fn(ev); } catch (e) { console.error("[atc] listener", e); } } }

  // ---------------------------------------------------------------- airport / METAR / ATIS
  setAirport(ap) {
    if (ap === this.ap) return;
    this.ap = ap && ap.runways?.length ? ap : null;
    this.lines = []; this.pending = []; this.busy = {}; this.acBusy = new Map();
    this.live.clear();
    this.moves = { dep: new Map(), arr: new Map() };
    this.metar = null; this.metarT = 0; this.atis = null;
    this.tunedAt = Date.now();
    this.backfilled = false;
    this.geo = this.ap ? this.buildGeo(this.ap) : null;
    this.freqs = this.ap ? frequencies(this.ap) : null;
    this.emit({ type: "reset", ap: this.ap });
    if (this.ap) { this.refreshAtis(); this.fetchMetar(); }
  }

  async fetchMetar() {
    const ap = this.ap;
    if (!ap) return;
    this.metarT = Date.now();
    let m = null;
    try { m = await fetch(`/api/metar/${ap.icao}`).then(r => (r.ok ? r.json() : null)); } catch { m = null; }
    if (ap !== this.ap) return;
    if (m && m.error) m = null;
    const changed = (m?.raw || "") !== (this.metar?.raw || "");
    this.metar = m;
    if (m && changed && Number.isFinite(m.wdir)) {
      // keep the simulator's runway choice in step with refreshed weather (same as the HUD does on open)
      const ops = this.ctx.sim?.ops?.get(ap);
      if (ops && (ops.wind.dir !== m.wdir || ops.wind.spd !== m.wspd)) ops.setWind(m.wdir, m.wspd);
    }
    this.refreshAtis();
  }

  ops() { return this.ap ? this.ctx.sim?.ops?.get(this.ap) : null; }

  refreshAtis() {
    const ap = this.ap;
    if (!ap) return;
    const ops = this.ops();
    const arr = [...new Set((ops?.arrEnds || []).map(e => e.ident))];
    const dep = [...new Set((ops?.depEnds || []).map(e => e.ident))];
    const key = `${this.metar?.raw || "nometar"}|${arr}|${dep}`;
    if (this.atis && this.atis.key === key) return;
    const all = store.get();
    let rec = all[ap.icao];
    const base = hashStr(ap.icao + new Date().toISOString().slice(0, 13)) % 26;
    if (!rec || Date.now() - (rec.t || 0) > 12 * 3600e3) rec = { n: base, key };
    else if (rec.key !== key) {
      // the letter advances whenever the weather or runway configuration changes
      // (the first real METAR after a "no METAR" placeholder keeps the letter)
      rec = { n: rec.key.startsWith("nometar|") ? rec.n : (rec.n + 1) % 26, key };
    }
    rec.t = Date.now();
    all[ap.icao] = rec;
    const keys = Object.keys(all);
    if (keys.length > 60) for (const k of keys.sort((a, b) => (all[a].t || 0) - (all[b].t || 0)).slice(0, keys.length - 60)) delete all[k];
    store.set(all);
    const prev = this.atis;
    const letter = LETTERS[rec.n % 26];
    this.atis = { ...buildAtis({ ap, metar: this.metar, letter, arr, dep, wind: ops?.wind }), key, arr, dep, src: this.metar ? "METAR" : "simulated wind" };
    this.C = {
      ap, us: isUS(ap), freqs: this.freqs, letter, wind: this.atis.wind || ops?.wind, qnh: this.atis.qnh || 1013,
      inhg: this.atis.inhg || 29.92, ta: isUS(ap) ? 18000 : 6000, initAlt: ap.icao === "EGLL" ? 6000 : 5000,
    };
    if (prev && prev.letter !== letter) {
      this.push({ unit: "ATIS", who: "atc", ...finish(L`Information ${tok(this.atis.letter, this.atis.letter)} now current: ${this.atis.t.split(" · ").slice(1).join(" · ")}`), s: `Information ${letter} is now current` }, Date.now(), false);
    }
    this.emit({ type: "atis", atis: this.atis });
  }

  // ---------------------------------------------------------------- transcript plumbing
  /** queue the lines of an exchange starting at time t (ms), serialised per frequency */
  schedule(lines, t, meta, backfill) {
    // one exchange at a time per aircraft (a pilot finishes reading back before calling the next unit)
    const ak = meta?.acId;
    let at = ak ? Math.max(t, this.acBusy.get(ak) || 0) : t;
    for (const l of lines) {
      const u = l.unit;
      const start = Math.max(at, this.busy[u] || 0);
      if (start - t > 45000 && l.who === "pilot") continue; // frequency congested: drop the late readback
      const dur = lineDur(l) * 1000;
      this.busy[u] = start + dur + 600;
      this.pending.push({ ...l, ...meta, ts: start, backfill });
      at = start + dur + 700 + (l.who === "pilot" ? 900 : 400);
    }
    if (ak) {
      this.acBusy.set(ak, at);
      if (this.acBusy.size > 400) for (const [k, v] of this.acBusy) if (v < Date.now() - 60000) this.acBusy.delete(k);
    }
  }

  push(line, ts, backfill) {
    const l = { id: ++this.seq, ts, freq: this.freqOf(line.unit), station: line.who === "atc" ? unitCall(this.ap, line.unit) : line.cs || "", ...line, backfill };
    this.lines.push(l);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    this.emit({ type: "line", line: l });
  }

  freqOf(u) {
    const f = this.freqs || {};
    return { DEL: f.del, GND: f.gnd, TWR: f.twr, APP: f.app, DEP: f.dep, ATIS: f.atis }[u];
  }

  flushPending(now) {
    if (!this.pending.length) return;
    this.pending.sort((a, b) => a.ts - b.ts);
    let i = 0;
    while (i < this.pending.length && this.pending[i].ts <= now) i++;
    if (!i) return;
    const due = this.pending.splice(0, i);
    for (const l of due) this.push(l, l.ts, l.backfill || now - l.ts > 8000);
  }

  // ---------------------------------------------------------------- tick (2 Hz)
  tick(now) {
    const fa = this.R.state?.focusAirport || null;
    if (fa !== this.ap && (fa?.runways?.length || !fa)) this.setAirport(fa);
    if (!this.ap) return;
    if (now - this.metarT > 5 * 60e3) this.fetchMetar();
    this.refreshAtis(); // cheap unless the runway config changed
    const mode = this.R.api?.mode || this.R.state?.mode;
    const simOn = mode === "sim" || this.R.state?.airportSim;
    if (simOn) this.tickSim(now);
    if (mode !== "sim") this.tickLive(now);
    this.backfilled = true;
    this.flushPending(now);
  }

  // ---------------------------------------------------------------- simulated flights (exact timelines)
  tickSim(now) {
    const ap = this.ap, t = now / 1000;
    const flights = this.ctx.sim?.flights;
    if (!flights) return;
    const due = [];
    for (const f of flights.values()) {
      const dep = f.origin === ap, arr = f.dest === ap;
      if (!dep && !arr) continue;
      if (dep && f.tTakeoff <= t && f.tTakeoff > t - 3600) this.moves.dep.set(f.id, f.tTakeoff * 1000);
      if (arr) { const td = f.tArr + (f.arr?.tTouch ?? f.arr?.dur ?? 0); if (td <= t && td > t - 3600) this.moves.arr.set(f.id, td * 1000); }
      let tl = this.timelines.get(f);
      const key = `${f.tTakeoff}|${f.tRoll}`;
      if (!tl || tl.key !== key) {
        tl = { key, evs: this.buildTimeline(f, dep, arr) };
        this.timelines.set(f, tl);
        // a flight that pops up after its first call (fresh spawn / tune-in): make that initial call now
        // when its next step is still well ahead, so the frequency comes alive without waiting minutes
        for (const kind of ["clearance", "appCheck"]) {
          const i = tl.evs.findIndex(ev => ev.kind === kind);
          const nxt = tl.evs[i + 1];
          if (i >= 0 && tl.evs[i].t < t - 20 && nxt && nxt.t > t + 45) tl.evs[i].t = t + 3 + (hashStr(f.id + kind) % 30);
        }
        tl.evs.sort((a, b) => a.t - b.t);
      }
      for (const ev of tl.evs) {
        if (ev.done || ev.t > t) continue;
        ev.done = true;
        const age = t - ev.t;
        if (age > (this.backfilled ? 20 : BACKFILL_S)) continue;
        due.push({ ev, f, age });
      }
    }
    // chronological across flights, so the per-frequency serialisation keeps the real order
    due.sort((a, b) => a.ev.t - b.ev.t);
    for (const { ev, f, age } of due) {
      let lines = null;
      try { lines = ev.fn(); } catch (e) { console.warn("[atc] event", ev.kind, e); }
      if (lines?.length) this.schedule(lines, ev.t * 1000, { acId: f.id, kind: ev.kind }, age > 8);
    }
  }

  flightDesc(f, dep) {
    const m = f.meta;
    const other = dep ? f.dest : f.origin;
    return {
      id: f.id, cs: CS(m.cs, m.reg, m.type, false), csW: CS(m.cs, m.reg, m.type, true),
      other: other?.city || other?.name || other?.icao || "destination", squawk: m.sq || "2000",
      stand: dep ? f.standOut?.ref || "" : f.standIn?.ref || "", rwy: dep ? f.depEnd?.ident : f.arrEnd?.ident,
    };
  }

  windNow(seed) {
    const w = this.C?.wind;
    if (!w || w.dir === "VRB" || !w.spd) return w;
    const r = hashStr(String(seed));
    const dir = Math.round((w.dir + ((r % 5) - 2) * 10) / 10) * 10 % 360 || 360;
    const spd = Math.max(1, w.spd + ((r >> 4) % 5) - 2);
    return { dir, spd, gst: w.gst && w.gst > spd + 5 ? w.gst : 0 };
  }

  buildTimeline(f, dep, arr) {
    const evs = [];
    const add = (t, kind, fn, need) => { if (Number.isFinite(t)) evs.push({ t, kind, fn, need }); };
    const C = () => this.C;
    if (dep && f.groundOut) {
      const g = f.groundOut, T0 = f.tPush, n = g.n;
      let lastPush = -1, hold = -1;
      for (let i = 0; i < n; i++) {
        if (g.phase[i] === PHASE.PUSHBACK) lastPush = i;
        if (hold < 0 && g.phase[i] === PHASE.HOLDING) hold = i;
      }
      const taxiIdx = g.pushback && lastPush >= 0 ? lastPush : 0;
      const tTaxi = T0 + g.tOut[taxiIdx];
      const tHold = hold >= 0 ? T0 + g.tIn[hold] : f.tTakeoff - 70;
      const tLine = hold >= 0 ? T0 + g.tOut[hold] : f.tTakeoff - 45;
      const tLined = T0 + g.tIn[n - 1];
      const desc = () => this.flightDesc(f, true);
      const rwy = f.depEnd.ident;
      add(T0 - 300, "clearance", () => D.clearance(C(), desc()));
      add(T0 - 28, "push", () => D.push(C(), desc(), { facing: g.hdg[Math.max(0, taxiIdx)], pushback: !!g.pushback }));
      add(tTaxi - 14, "taxi", () => D.taxiOut(C(), desc(), { rwy, route: this.routeRefs(g, taxiIdx, hold >= 0 ? hold : n - 1) }));
      const tHand = Math.max(tTaxi + 25, tHold - 55);
      if (tHand < tHold - 5) add(tHand, "toTower", () => D.toTower(C(), desc()));
      const quick = tLine - tHold < 22;
      const quickTo = quick && f.tTakeoff - tLine < 40;
      add(tHold + 2, "ready", () => {
        const number = 1 + this.depQueue(f, rwy);
        return D.holdReady(C(), desc(), { rwy, number, lineupNow: quickTo ? "takeoff" : quick, wind: this.windNow(f.id + "to") });
      });
      if (!quick) add(tLine - 4, "lineup", () => D.lineUp(C(), desc(), { rwy }));
      if (!quickTo) add(Math.max(tLine + 6, Math.min(tLined, f.tTakeoff - 16)), "takeoff", () => D.takeoff(C(), desc(), { rwy, wind: this.windNow(f.id + "to") }));
      // contact departure once established in the climb (~1500 ft above the field)
      const s = f.dep?.s;
      let tDep = f.tTakeoff + 70;
      if (s) for (let k = 0; k < s.length; k += STRIDE) if (s[k + 3] - s[3] > 460) { tDep = f.tTakeoff + s[k]; break; }
      add(tDep, "toDep", () => D.toDeparture(C(), desc()));
      add(tDep + 16, "depCheck", () => {
        const alt = this.altFtOf(f, (tDep + 16) * 1000);
        return D.depCheckIn(C(), desc(), { altFt: Math.max(1500, Math.round(alt / 100) * 100), climbFt: C().us ? 5000 : C().initAlt || 6000 });
      });
    }
    if (arr && f.arr?.s) {
      const s = f.arr.s, T = f.tArr;
      let tApp = null, tFin = null;
      for (let k = 0; k < s.length; k += STRIDE) {
        const ph = s[k + 9];
        if (tApp == null && ph === PHASE.APPROACH) tApp = T + s[k];
        if (tFin == null && ph === PHASE.FINAL) { tFin = T + s[k]; break; }
      }
      const tTouch = T + (f.arr.tTouch ?? f.arr.dur);
      if (tFin == null) tFin = tTouch - 180;
      if (tApp == null || tApp > tFin - 90) tApp = Math.max(T, tFin - 420);
      const rwy = f.arrEnd.ident;
      const desc = () => this.flightDesc(f, false);
      add(tApp + 4, "appCheck", () => D.appCheckIn(C(), desc(), { altFt: this.altFtOf(f, (tApp + 4) * 1000), rwy }));
      const tIls = tApp + (tFin - tApp) * 0.55;
      add(tIls, "ils", () => {
        const k = sampleIdx(s, tIls - T), h = s[k + 4], rh = f.arrEnd.hdg;
        const diff = angDiff(h, rh);
        let hdg = null;
        if (Math.abs(diff) > 35) { const v = Math.round((rh - Math.sign(diff) * 30) / 10) * 10; hdg = { h: ((v % 360) + 360) % 360, dir: angDiff(h, v) > 0 ? "right" : "left" }; }
        const spd = [180, 170, 160, 0][hashStr(f.id + "spd") % 4];
        return D.ilsClear(C(), desc(), { rwy, hdg, spd });
      });
      add(tFin + 3, "toTwr", () => D.appToTower(C(), desc()));
      const tLand = Math.max(tFin + 45, tTouch - 115);
      const clearNow = tLand - (tFin + 16) < 25;
      add(tFin + 16, "twrCheck", () => D.towerCheckIn(C(), desc(), { rwy, number: 1 + this.arrQueue(f, rwy, tTouch), clearNow, wind: this.windNow(f.id + "ld") }));
      if (!clearNow) add(tLand, "land", () => D.landClear(C(), desc(), { rwy, wind: this.windNow(f.id + "ld") }));
      add(f.tRoll - 9, "vacate", () => {
        const ex = this.exitInfo(f);
        return D.vacate(C(), desc(), { exit: ex.exit, side: ex.side });
      });
      add(f.tRoll + 16, "gndIn", () => {
        const ex = this.exitInfo(f);
        return D.gndCheckIn(C(), { ...desc(), stand: f.standIn?.ref || "" }, { rwy, exit: ex.exit, stand: f.standIn?.ref || "", route: ex.route });
      });
    }
    evs.sort((a, b) => a.t - b.t);
    return evs;
  }

  altFtOf(f, ms) {
    try { return f.sample(ms, this._s).altFt; } catch { return 3000; }
  }

  depQueue(f, rwy) {
    let n = 0;
    for (const o of this.ctx.sim.flights.values()) if (o !== f && o.origin === this.ap && o.depEnd?.ident === rwy && o.tTakeoff < f.tTakeoff && o.tTakeoff > Date.now() / 1000) n++;
    return Math.min(n, 6);
  }
  arrQueue(f, rwy, tTouch) {
    let n = 0;
    const t = Date.now() / 1000;
    for (const o of this.ctx.sim.flights.values()) {
      if (o === f || o.dest !== this.ap || o.arrEnd?.ident !== rwy) continue;
      const td = o.tArr + (o.arr?.tTouch ?? 0);
      if (td > t && td < tTouch) n++;
    }
    return Math.min(n, 6);
  }

  exitInfo(f) {
    const c = this.exitCache.get(f);
    if (c) return c;
    const g = f.groundIn;
    if (!g) return { exit: "", side: "", route: [] };
    let i0 = 0;
    for (let i = 0; i < g.n; i++) if (g.phase[i] === PHASE.TAXI_IN) { i0 = i; break; }
    const refs = this.routeRefs(g, Math.max(0, i0 - 1), Math.max(i0, g.n - 3), true);
    const turn = angDiff(f.arrEnd.hdg, g.hdg[Math.min(g.n - 1, i0 + 1)]);
    const side = Math.abs(turn) > 20 ? (turn > 0 ? "right" : "left") : "";
    const exit = refs[0] || "";
    const out = { exit, side, route: refs.slice(exit ? 1 : 0, 6) };
    this.exitCache.set(f, out);
    return out;
  }

  // ---------------------------------------------------------------- taxi route -> taxiway designators
  segsFor(lay) {
    let idx = this.segIndex.get(lay);
    if (idx) return idx;
    idx = new Map();
    const CELL = 60;
    for (const tw of lay.taxiways || []) {
      const ref = String(tw.ref || "").trim();
      if (!ref || tw.lane || ref.length > 8) continue;
      const p = tw.pts;
      for (let k = 0; k + 1 < p.length; k++) {
        const ax = p[k][0], ay = p[k][1], bx = p[k + 1][0], by = p[k + 1][1];
        const seg = [ax, ay, bx, by, ref];
        const x0 = Math.floor(Math.min(ax, bx) / CELL), x1 = Math.floor(Math.max(ax, bx) / CELL);
        const y0 = Math.floor(Math.min(ay, by) / CELL), y1 = Math.floor(Math.max(ay, by) / CELL);
        if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) continue;
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const key = x * 100003 + y;
          let a = idx.get(key);
          if (!a) idx.set(key, (a = []));
          a.push(seg);
        }
      }
    }
    this.segIndex.set(lay, idx);
    return idx;
  }

  refAt(lay, x, y, maxD = 20) {
    const idx = this.segsFor(lay);
    const CELL = 60, cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    let best = null, bd = maxD * maxD;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const a = idx.get((cx + i) * 100003 + cy + j);
      if (!a) continue;
      for (const [ax, ay, bx, by, ref] of a) {
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
        const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
        const ex = ax + dx * u - x, ey = ay + dy * u - y, d2 = ex * ex + ey * ey;
        if (d2 < bd) { bd = d2; best = ref; }
      }
    }
    return best;
  }

  /** ordered taxiway designators along a ground path between two vertex indices */
  routeRefs(g, i0, i1, keepShortFirst) {
    const lay = g.lay;
    if (!lay?.taxiways?.length) return [];
    const runs = [];
    for (let i = Math.max(0, i0); i < Math.min(i1, g.n - 1); i++) {
      const ax = g.x[i], ay = g.y[i], bx = g.x[i + 1], by = g.y[i + 1];
      const len = Math.hypot(bx - ax, by - ay), steps = Math.max(1, Math.ceil(len / 12));
      for (let k = 0; k < steps; k++) {
        const u = k / steps, ref = this.refAt(lay, ax + (bx - ax) * u, ay + (by - ay) * u);
        if (!ref) continue;
        const last = runs[runs.length - 1];
        if (last && last.ref === ref) last.n++; else runs.push({ ref, n: 1 });
      }
    }
    const keep = runs.filter((r, i) => r.n >= 3 || (keepShortFirst && i === 0) || (i === runs.length - 1 && r.n >= 2));
    const out = [];
    for (const r of keep) if (out[out.length - 1] !== r.ref) out.push(r.ref);
    return out.length > 6 ? [...out.slice(0, 4), ...out.slice(-2)] : out;
  }

  // ---------------------------------------------------------------- live traffic (inferred events)
  buildGeo(ap) {
    const ends = [];
    for (const rw of ap.runways) for (const e of rw.ends || []) {
      const [sx, sy] = toLocal(ap.lat, ap.lon, e.startLat, e.startLon);
      const [tx, ty] = toLocal(ap.lat, ap.lon, e.thrLat, e.thrLon);
      const h = e.hdg * Math.PI / 180;
      ends.push({ e, ident: e.ident, hdg: e.hdg, sx, sy, tx, ty, dx: Math.sin(h), dy: Math.cos(h), len: rw.lenM, half: (rw.widthM || 45) / 2 });
    }
    return { ends, coslat: Math.cos(ap.lat * Math.PI / 180) };
  }

  /** runway relation of a local point: best-aligned end the point is on (or near) */
  rwyAt(x, y, hdg, moving) {
    let best = null;
    for (const g of this.geo.ends) {
      const along = (x - g.sx) * g.dx + (y - g.sy) * g.dy;
      const cross = (x - g.sx) * -g.dy + (y - g.sy) * g.dx;
      if (along < -80 || along > g.len + 80) continue;
      const ac = Math.abs(cross);
      const aligned = Math.abs(angDiff(hdg, g.hdg)) < 25;
      if (moving && !aligned && ac < g.half + 10) continue; // on the runway but facing the other way: the opposite end matches
      const sc = ac + (aligned ? 0 : 30);
      if (!best || sc < best.sc) best = { g, along, cross, ac, aligned, sc, on: ac < g.half + 12, near: ac < g.half + 110 };
    }
    return best;
  }

  tickLive(now) {
    const ap = this.ap, geo = this.geo, entries = this.ctx.layer?.entries;
    if (!entries || !geo) return;
    const C = this.C;
    if (!C) return;
    const ops = this.ops();
    const seen = new Set();
    const dLat = 0.5, dLon = 0.5 / Math.max(0.2, geo.coslat);
    for (const e of entries.values()) {
      const a = e.ac;
      if (!a || a.kind === "sim" || e.lat == null) continue;
      if (Math.abs(e.lat - ap.lat) > dLat || Math.abs(e.lon - ap.lon) > dLon) continue;
      const [x, y] = toLocal(ap.lat, ap.lon, e.lat, e.lon);
      const d = Math.hypot(x, y);
      const agl = (e.altFt || 0) - (ap.elevFt || 0);
      if (e.gnd ? d > 6000 : (d > 55000 || agl > 15000)) continue;
      const m = a.meta || {};
      if (!tel(m.cs, m.reg).ok) continue;
      seen.add(a.id);
      let st = this.live.get(a.id);
      if (!st) { st = { ev: new Set(), first: now, gnd: e.gnd, parkedSince: e.gnd && e.gs / KT < 1.5 ? now : 0, taxied: false, landed: false, rolled: false }; this.live.set(a.id, st); }
      st.last = now;
      const kt = (e.gs || 0) / KT;
      const F = () => ({ id: a.id, cs: CS(m.cs, m.reg, m.type, false), csW: CS(m.cs, m.reg, m.type, true), other: this.cityOf(m.to) || this.cityOf(m.from) || "", squawk: m.sq || "", stand: "" });
      const fire = (kind, lines, extra) => { st.ev.add(kind); if (lines?.length) this.schedule(lines, now, { acId: a.id, kind, live: true, ...extra }, false); };
      const depRwy = ops?.depEnds?.[0]?.ident || geo.ends[0]?.ident;
      if (e.gnd) {
        const r = this.rwyAt(x, y, e.hdg, kt > 3);
        if (st.gnd === false && r?.on) { st.landed = true; st.landEnd = r.g.ident; this.moves.arr.set(a.id, now); }
        if (kt < 1.5) { if (!st.parkedSince) st.parkedSince = now; } else if (kt > 4 && !r?.on) st.taxied = true;
        if (r?.on && r.aligned && !st.landed) {
          if (kt > 40 && !st.ev.has("roll")) {
            st.rolled = true; st.depEnd = r.g.ident;
            fire("roll", D.takeoff(C, F(), { rwy: r.g.ident, wind: this.windNow(a.id) }));
          } else if (kt < 25 && r.along < r.g.len * 0.4 && !st.ev.has("lineup") && !st.ev.has("roll")) fire("lineup", D.lineUp(C, F(), { rwy: r.g.ident }));
        } else if (st.landed && r?.on && kt < 70 && kt > 8 && !st.ev.has("vacate")) {
          fire("vacate", D.vacate(C, F(), { exit: "", side: "" }));
        } else if (st.landed && !r?.on && !st.ev.has("gndIn") && kt > 2) {
          const ref = this.liveRef(x, y);
          fire("gndIn", D.gndCheckIn(C, F(), { rwy: st.landEnd, exit: ref, stand: "", route: [] }));
        } else if (!st.landed && !r?.on && r?.near && kt < 2 && st.taxied && !st.ev.has("ready") && !st.ev.has("roll")) {
          fire("ready", D.holdReady(C, F(), { rwy: this.holdEnd(r, ops), number: 1, lineupNow: false }));
        } else if (!st.landed && !r?.on && kt > 3 && kt < 30 && st.parkedSince && now - st.parkedSince > 8000 && !st.ev.has("taxi")) {
          const ref = this.liveRef(x, y);
          fire("taxi", D.taxiOut(C, F(), { rwy: depRwy, route: ref ? [ref] : [] }));
        }
      } else {
        if (st.gnd && st.rolled && !st.ev.has("airborne")) { st.ev.add("airborne"); this.moves.dep.set(a.id, now); }
        if (st.rolled && agl > 1300 && !st.ev.has("toDep")) fire("toDep", D.toDeparture(C, F()));
        // final approach: aligned with a runway end, before its threshold, roughly on the extended centreline
        let fin = null;
        for (const g of geo.ends) {
          const along = (x - g.tx) * g.dx + (y - g.ty) * g.dy;
          if (along > 300 || along < -18500) continue;
          const cross = Math.abs((x - g.tx) * -g.dy + (y - g.ty) * g.dx);
          if (cross > 350 + 0.1 * -along || Math.abs(angDiff(e.hdg, g.hdg)) > 25 || agl > 5200) continue;
          fin = { g, dist: -along };
          break;
        }
        if (fin && !st.rolled) {
          const rwy = fin.g.ident;
          if (fin.dist < 16500 && !st.ev.has("twrCheck")) {
            const number = 1 + [...this.live.values()].filter(o => o !== st && o.finEnd === rwy && o.finDist < fin.dist && now - o.last < 5000 && !o.landed).length;
            fire("twrCheck", [...(st.ev.has("appCheck") ? D.appToTower(C, F()) : []), ...D.towerCheckIn(C, F(), { rwy, number, clearNow: fin.dist < 8000 && number === 1, wind: this.windNow(a.id) })]);
            if (fin.dist < 8000 && number === 1) st.ev.add("land");
          } else if (fin.dist < 7500 && !st.ev.has("land")) fire("land", D.landClear(C, F(), { rwy, wind: this.windNow(a.id) }));
          st.finEnd = rwy; st.finDist = fin.dist;
          if (fin.dist < 4500) st.shortFinal = now;
        }
        // go-around: was on short final, now climbing away without touching down
        if (st.shortFinal && now - st.shortFinal < 60000 && (e.vs || 0) > 4 && agl > 300 && !st.ev.has("ga") && !st.landed) {
          fire("ga", D.goAround(C, F(), { rwy: st.finEnd, alt: C.us ? 3000 : 3000 }), { ga: true });
          st.ev.delete("land"); st.ev.delete("twrCheck"); st.shortFinal = 0;
        }
        // approach check-in: descending inbound within ~50 km
        if (!fin && !st.rolled && !st.ev.has("appCheck") && !st.ev.has("twrCheck") && d > 16000 && d < 50000 && agl > 1500 && agl < 14000 && (e.vs || 0) < -1.5) {
          const brg = bearing(e.lat, e.lon, ap.lat, ap.lon);
          if (Math.abs(angDiff(e.hdg, brg)) < 75) fire("appCheck", D.appCheckIn(C, F(), { altFt: e.altFt, rwy: ops?.arrEnds?.[0]?.ident || depRwy }));
        }
      }
      st.gnd = e.gnd;
    }
    for (const [id, st] of this.live) if (!seen.has(id) && now - st.last > 90000) this.live.delete(id);
  }

  /** which end of the runway an aircraft holding beside it will depart from: the active one, else the nearer end */
  holdEnd(r, ops) {
    const rwy = r.g.e.rw;
    const act = (ops?.depEnds || []).find(e => e.rw === rwy);
    if (act) return act.ident;
    return r.along < r.g.len / 2 ? r.g.ident : (r.g.e.opposite?.ident || r.g.ident);
  }

  liveRef(x, y) {
    const lay = this.ctx.layoutStore?.get(this.ap.icao) || this.ctx.apMgr?.sceneFor?.(this.ap.icao)?.layout;
    return lay ? this.refAt(lay, x, y, 30) || "" : "";
  }
  cityOf(code) { const a = code && this.ctx.airports?.get(code); return a?.city || ""; }

  // ---------------------------------------------------------------- info card data
  info(now = Date.now()) {
    const ap = this.ap;
    if (!ap) return null;
    const hr = now - 3600e3;
    for (const k of ["dep", "arr"]) for (const [id, t] of this.moves[k]) if (t < hr) this.moves[k].delete(id);
    const mode = this.R.api?.mode || this.R.state?.mode;
    const simOn = mode === "sim" || this.R.state?.airportSim;
    const nextDep = [], nextArr = [];
    const t = now / 1000;
    if (simOn && this.ctx.sim?.flights) {
      // pick the next 5 each way by time first; names / phases only for the rows actually shown
      const deps = [], arrs = [];
      for (const f of this.ctx.sim.flights.values()) {
        if (f.origin === ap && f.tTakeoff > t) deps.push({ f, t: f.tTakeoff * 1000 });
        if (f.dest === ap) { const td = f.tArr + (f.arr?.tTouch ?? 0); if (td > t) arrs.push({ f, t: td * 1000 }); }
      }
      deps.sort((a, b) => a.t - b.t); arrs.sort((a, b) => a.t - b.t);
      for (const { f, t: ms } of deps.slice(0, 5)) nextDep.push({ id: f.id, cs: tel(f.meta.cs, f.meta.reg).t || f.meta.cs, fl: f.meta.fl, t: ms, rwy: f.depEnd?.ident, other: f.dest?.iata || f.dest?.icao, status: PHASE_NAMES[f.phaseAt(t)] });
      for (const { f, t: ms } of arrs.slice(0, 5)) nextArr.push({ id: f.id, cs: tel(f.meta.cs, f.meta.reg).t || f.meta.cs, fl: f.meta.fl, t: ms, rwy: f.arrEnd?.ident, other: f.origin?.iata || f.origin?.icao, status: PHASE_NAMES[f.phaseAt(t)] });
    }
    if (mode !== "sim" && this.ctx.layer?.entries) {
      // live: inbound aircraft by time-to-go, outbound = taxiing / holding at the airport.
      // Cheap lat/lon box + distance/phase tests first; the radio name only for the survivors.
      const dLat = 0.85, dLon = 0.85 / Math.max(0.2, Math.cos(ap.lat * Math.PI / 180));
      for (const e of this.ctx.layer.entries.values()) {
        const a = e.ac;
        if (!a || a.kind === "sim" || e.lat == null) continue;
        if (Math.abs(e.lat - ap.lat) > dLat || Math.abs(e.lon - ap.lon) > dLon) continue;
        const d = dist(e.lat, e.lon, ap.lat, ap.lon);
        const m = a.meta || {};
        const toHere = m.to && (m.to === ap.iata || m.to === ap.icao);
        const arr = !e.gnd && d < 90000 && (toHere || (e.vs < -1 && d < 50000 && (e.altFt - ap.elevFt) < 12000));
        const dep = !arr && e.gnd && d < 5000 && (e.gs / KT) > 2 && !this.live.get(a.id)?.landed;
        if (!arr && !dep) continue;
        const name = tel(m.cs, m.reg).t || m.cs || m.reg;
        if (!name) continue;
        if (arr) nextArr.push({ id: a.id, cs: name, fl: m.fl, t: now + (d / Math.max(70, e.gs || 70)) * 1000 + 60e3, rwy: this.live.get(a.id)?.finEnd || "", other: m.from || "", status: e.phase_ || "", est: true });
        else nextDep.push({ id: a.id, cs: name, fl: m.fl, t: null, rwy: this.live.get(a.id)?.depEnd || "", other: m.to || "", status: e.phase_ || "Taxiing" });
      }
    }
    nextDep.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
    nextArr.sort((a, b) => a.t - b.t);
    return {
      ap, names: stationNames(ap), freqs: this.freqs, atis: this.atis, metar: this.metar,
      deps1h: this.moves.dep.size, arrs1h: this.moves.arr.size, since: Math.min(60, Math.round((now - this.tunedAt) / 60e3)),
      exact: simOn && mode === "sim", nextDep: nextDep.slice(0, 5), nextArr: nextArr.slice(0, 5),
    };
  }
}

function sampleIdx(s, tRel) {
  let k = 0;
  for (let i = 0; i < s.length; i += STRIDE) { if (s[i] > tRel) break; k = i; }
  return k;
}
