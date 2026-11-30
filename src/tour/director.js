// Cinematic auto-director ("best shot"): finds the most cinematic moment near the camera (events.js:
// a heavy landing in rain, a golden-hour take-off, a go-around, arrivals stacked on the approach,
// a pushback with the jet bridge pulling back, contrails at sunset, a thunderstorm), predicts when
// its key moment happens (touchdown, lift-off) and times the shots so the camera is already in
// place with a few seconds of pre-roll: approach fillers on the same aircraft are cut exactly when
// the money shot is due, and an exceptional event further out is reserved while other moments
// play. When nothing special is happening it falls back to the classic scan (short finals,
// climb-outs, heavies at the gate, golden-hour cruise, airports at night).
//
// Decisions are logged for tuning: R.tour.log (scored candidates, the pick, predicted vs actual
// time of the key moment) and R.tour.timing() (summary).
import { Pose, applyPose, clamp, gcDist, D2R } from "./math.js";
import { Transition } from "./transition.js";
import {
  SpotterShot, ChaseShot, TrailShot, OrbitShot, EstablishShot, TowerShot, AirToAirShot, FlybyShot,
  DroneShot, LineupShot, ApronShot, StormShot,
} from "./shots.js";
import { shortCity, shortName, fmtNum } from "./context.js";
import { EventScanner } from "./events.js";

const CUT_MS = 420;
const CUT_S = CUT_MS / 1000;
const LONG_FLIGHT = 40000; // m: beyond this a transition shows the destination title card
const KIND_LABEL = {
  spotter: "Spotter view", chase: "Takeoff chase", trail: "Chase cam", orbit: "Walkaround", establish: "Establishing",
  tower: "Tower view", air2air: "Air-to-air", flyby: "Flyby", drone: "Drone chase", lineup: "Long lens", apron: "Apron cam", storm: "Storm cam",
};
// seconds of pre-roll before the key moment for each money-shot framing
const PRE = { tdz: 10, threshold: 15, lowangle: 8 };
// how much same-aircraft build-up (s) an event may have before its key moment; beyond that it is
// reserved and other moments play until it is due
const FILL_MAX = { landing: 52, takeoff: 60, lineup: 40, storm: 30 };
const RESERVE_MAX = 330; // s: furthest event worth reserving
const RESERVE_MIN = 74; // cine score an event needs to be reserved
const DUE_FILL = 16; // s of approach build-up wanted when a reservation comes due
const LOG_MAX = 500;

export class Director {
  constructor(D, ui) {
    this.D = D; this.ui = ui;
    this.active = false;
    this.P = new Pose(); this.dest = new Pose();
    this.trans = new Transition();
    this.events = new EventScanner(D);
    this.recentIds = []; this.recentAps = [];
    this.hist = []; // {kind, id, t} of the moments shown (variety)
    this.log = []; // decision log
    this.count = 0;
    this.frame = this.frame.bind(this);
    this.lb = true;
    this.reserved = null;
  }

  // ------------------------------------------------------------------ lifecycle
  start(opts = {}) {
    if (this.active) return;
    const D = this.D, cam = D.scene.camera;
    this.only = opts.only || null;
    this.active = true;
    D.camCtl.setMode("free");
    D.scene.screenSpaceCameraController.enableInputs = false;
    this.prevLabels = D.R.state.labels;
    D.R.state.labels = false;
    if (D.R.state.selected) D.api?.deselect?.();
    this.ui.setTour(true);
    this.ui.setLetterbox(this.lb);
    this.last = performance.now();
    this.lastUi = 0; this.lastClock = 0; this.lastTick = 0; this.lastOpp = performance.now();
    this.moment = null; this.shot = null; this.phase = "idle";
    this.reserved = null;
    this.removeFrame = D.scene.preUpdate.addEventListener(this.frame);
    this.P.fromCamera(cam);
    this.events.update();
    this.nextMoment(true);
  }

  stop(keepCamera) {
    if (!this.active) return;
    const D = this.D;
    this.active = false;
    clearTimeout(this.retry);
    this.removeFrame?.(); this.removeFrame = null;
    this.trans.active = false;
    this.shot = null; this.moment = null; this.phase = "idle";
    if (this.reserved) this.note("reserve-drop", { why: "tour stopped", k: this.reserved.kind, id: this.reserved.id });
    this.reserved = null;
    this.events.watch.clear();
    D.R.state.labels = this.prevLabels ?? true;
    this.ui.setTour(false);
    this.ui.setLetterbox(false);
    this.ui.tag(""); this.ui.clock("");
    if (!keepCamera) {
      D.camCtl.setMode("free"); // re-enables mouse controls
      D.scene.camera.frustum.fov = 60 * D2R;
    }
    D.scene.screenSpaceCameraController.enableInputs = D.camCtl.mode === "free" || D.camCtl.mode === "follow" || D.camCtl.mode === "chase";
  }

  toggleLetterbox() { this.lb = !this.lb; this.ui.setLetterbox(this.lb); }
  skip() { if (this.active) this.nextMoment(false); }

  // ------------------------------------------------------------------ candidates
  /** classic candidates (fallback when nothing special is happening); scores scaled to the events' range */
  scanFallback(skipIds) {
    const D = this.D, layer = D.layer;
    const nowS = Date.now() / 1000;
    const cam = D.camLatLon();
    const out = [];
    const globetrot = this.count > 0 && this.count % 5 === 4;
    const lastAp = this.recentAps[this.recentAps.length - 1] || null;
    const streak = lastAp ? countTail(this.recentAps, lastAp) : 0;
    const resv = this.reserved;
    const add = (c) => {
      const d = gcDist(cam.lat, cam.lon, c.lat, c.lon);
      c.camDist = d;
      c.T = d < 8000 ? 0.5 : Transition.duration(d, cam.h, 60);
      const sun = D.sunAt(c.lat, c.lon);
      c.sun = sun;
      let s = c.base + Math.random() * 14;
      if (sun > -4 && sun < 9) s += 20; // golden hour
      else if (sun < -7) s += c.kind === "cruise" ? 2 : 13; // lights at night
      if (c.ap) s += [0, 6, 16, 24][D.builtLevel(c.ap)];
      if (c.heavy) s += 16; else if (c.cat === "wide") s += 8;
      if (globetrot && !resv) s += d > 1.5e6 ? 32 : d > 3e5 ? 10 : -6;
      else { s -= clamp(d / 3.5e5, 0, 20); if (d < 40000) s += 9; }
      if (c.ap && c.ap === lastAp && streak >= 2) s -= 26;
      if (c.ap && this.recentAps.includes(c.ap) && c.ap !== lastAp) s -= 6;
      if (c.kind === this.lastKind) s -= 12;
      // while an event is reserved: stay close to it (short hop when it comes due)
      if (resv) { const dr = gcDist(c.lat, c.lon, resv.lat, resv.lon); s += dr < 15000 ? 22 : dr < 60000 ? 6 : -20; }
      c.score = 0.72 * s;
      out.push(c);
    };
    for (const e of layer.entries.values()) {
      if (e.lat == null || !e.ac) continue;
      const ac = e.ac;
      const id = ac.id;
      if (this.recentIds.includes(id) || skipIds.has(id)) continue;
      const cat = ac.category, heavy = cat === "heavy";
      if (!e.gnd) {
        if (e.h < 1600 && e.vs < -0.8) {
          const r = D.arrivalInfo(e);
          if (r && r.dist > 1200 && r.dist < 22000) {
            const eta = r.dist / Math.max(45, e.gs);
            add({ kind: "arrival", e, id, ap: r.ap, end: r.end, eta, dist: r.dist, base: 72, lat: e.lat, lon: e.lon, heavy, cat });
          }
        } else if (e.h < 900 && e.vs > 3 && e.gs > 60) {
          const ap = ac.kind === "sim" ? ac.origin : D.nearestAirport(e.lat, e.lon, 12000);
          add({ kind: "climb", e, id, ap, base: 48, lat: e.lat, lon: e.lon, heavy, cat });
        } else if (e.altFt > 20000 && e.gs > 150 && (cat === "heavy" || cat === "wide" || cat === "narrow")) {
          // only a sample of the cruise traffic is considered (it is everywhere)
          if ((hash(id) + this.count) % 9 !== 0) continue;
          const sun = D.sunAt(e.lat, e.lon);
          if (sun > 12) continue; // cruise is only special at golden hour / night
          add({ kind: "cruise", e, id, ap: null, base: 34, lat: e.lat, lon: e.lon, heavy, cat });
        }
      } else if (ac.kind === "sim") {
        const lead = ac.tTakeoff - nowS;
        if (lead > 1 && lead < 34 && ac.groundOut?.takeoff) {
          add({ kind: "takeoff", e, id, ap: ac.origin, end: ac.depEnd, lead, base: 74, lat: e.lat, lon: e.lon, heavy, cat });
        } else if (e.gs < 0.5 && (heavy || cat === "wide") && (e.phase_ === "Parked at stand" || e.phase_ === "Arrived")) {
          const ap = e.phase_ === "Arrived" ? ac.dest : ac.origin;
          if (D.builtLevel(ap) >= 2 && (hash(id) + this.count) % 3 === 0) add({ kind: "parked", e, id, ap, base: 36, lat: e.lat, lon: e.lon, heavy, cat });
        }
      } else {
        // live ground traffic
        if (e.gs > 22) {
          // (a landing roll-out decelerates on the runway too: not a take-off)
          const T = this.events.trk.get(id);
          if (T && ((T.tTouch && Date.now() - T.tTouch < 90000) || (T.an >= 3 && T.a < -0.3))) continue;
          const r = D.runwayOf(e);
          if (r && r.along < r.len * 0.42) add({ kind: "liveroll", e, id, ap: r.ap, end: r.end, base: 66, lat: e.lat, lon: e.lon, heavy, cat });
        } else if (e.gs < 0.5 && (heavy || cat === "wide") && (hash(id) + this.count) % 3 === 0) {
          const ap = D.nearestAirport(e.lat, e.lon, 5000);
          if (ap) add({ kind: "parked", e, id, ap, base: 32, lat: e.lat, lon: e.lon, heavy, cat });
        }
      }
    }
    // airports for establishing shots: the ones built around the camera + a random sample
    const aps = new Set();
    for (const sc of D.apMgr?.scenes?.values() || []) if (sc.ap?.runways?.length) aps.add(sc.ap);
    const large = D.airports.large;
    if (!resv) for (let i = 0; i < 14 && large.length; i++) aps.add(large[Math.floor(Math.random() * large.length)]);
    for (const ap of aps) {
      if (this.recentAps.slice(-3).includes(ap)) continue;
      const sun = D.sunAt(ap.lat, ap.lon);
      const base = sun < -6 ? 44 : sun < 9 ? 34 : 14;
      add({ kind: "establish", ap, base, lat: ap.lat, lon: ap.lon, id: null });
    }
    // filter by timing (arrivals / departures must still be ahead once we get there)
    const ok = [];
    for (const c of out) {
      if (this.only && c.kind !== this.only) continue;
      if (c.kind === "arrival" && (c.eta < c.T + 14 || c.eta > c.T + 95)) continue;
      if (c.kind === "takeoff" && c.lead < c.T + 1.5) continue;
      ok.push(c);
    }
    ok.sort((a, b) => b.score - a.score);
    return ok;
  }

  /** event candidates scored for distance, variety and timing */
  scanEvents(first) {
    const D = this.D;
    const cam = D.camLatLon();
    const evs = this.events.scan(cam);
    for (const c of evs) this.scoreEvent(c, cam, first);
    evs.sort((a, b) => b.score - a.score);
    return evs;
  }

  scoreEvent(c, cam, first) {
    const d = c.camDist;
    c.how = first || d > 8000 ? "fly" : Math.random() < 0.55 ? "cut" : "fly";
    c.T = c.how === "cut" ? CUT_S + 0.25 : Transition.duration(d, cam.h, c.kind === "contrail" ? 9000 : c.kind === "pushback" ? 30 : 12);
    // the very first flight of a session competes with scene / shader loading: keep a margin
    if (first) c.T += 4;
    c.framing = this.framingFor(c);
    c.pre = PRE[c.framing] ?? 0;
    c.lead = c.eta > 0 ? c.eta - c.T - c.pre : 0;
    c.fillMax = FILL_MAX[c.kind] ?? 0;
    if (c.kind === "storm") {
      // the storm itself is the moment; an arrival on that runway is a bonus when it lands in time
      c.stormLand = !!c.id && c.lead > 8 && c.lead < 40;
      c.lead = 0;
    }
    let s = c.cine + 16 + Math.random() * 6;
    s -= Math.min(28, 4 * Math.log2(1 + d / 5000));
    const H = this.hist, n = H.length;
    if (n && H[n - 1].kind === c.kind) s -= 22;
    // novelty: a kind not shown for a while (rare moments get their turn)
    if (n >= 3 && !H.slice(-6).some(h => h.kind === c.kind)) s += 12;
    for (let i = Math.max(0, n - 4); i < n; i++) if (H[i].kind === c.kind) s -= 7;
    if (c.id && c.kind !== "goaround") for (let i = Math.max(0, n - 5); i < n; i++) if (H[i].id === c.id) { s -= 48; break; }
    if (c.ids) for (const id of c.ids) if (id !== c.id && H.some(h => h.id === id)) s -= 4;
    // timing: the key moment must still be ahead once the camera is in place (a shorter
    // pre-roll is acceptable, down to ~55%)
    c.ok = true;
    if (c.eta > 0 && c.lead < 0 && c.eta - c.T < c.pre * 0.55) c.ok = false;
    if (c.kind === "takeoff" && !c.rolling && c.eta - c.T < 12) c.ok = false;
    if (this.only && c.kind !== this.only) c.ok = false;
    c.score = c.ok ? s : -1e3;
  }

  /** money-shot framing for an event */
  framingFor(c) {
    if (c.kind === "landing" || c.kind === "lineup" || (c.kind === "storm" && c.id)) {
      const t = c.tags || [];
      if (t.includes("night") || t.includes("fog")) return Math.random() < 0.65 ? "threshold" : "tdz";
      if (t.includes("heavy") || t.includes("rain") || t.includes("snow") || t.includes("crosswind")) return Math.random() < 0.75 ? "tdz" : "threshold";
      return Math.random() < 0.5 ? "tdz" : "threshold";
    }
    if (c.kind === "takeoff") return "lowangle";
    return "";
  }

  // ------------------------------------------------------------------ planning
  plan(c) {
    if (c.ev) return this.planEvent(c);
    const D = this.D, side = Math.random() < 0.5 ? 1 : -1;
    const shots = [];
    const lab = (k, extra) => (KIND_LABEL[k] || k) + (extra ? ` · ${extra}` : "");
    if (c.kind === "arrival") {
      const rem = c.eta - c.T;
      const rwy = `RWY ${c.end.ident}`;
      if (rem > 34) {
        // fill the time until short final with one or two approach shots
        let pre = rem - 20;
        const trail = () => new TrailShot(D, { id: c.id, dur: Math.min(26, pre), side, label: lab("trail", "final"), cap: "final" });
        const tower = () => new TowerShot(D, { id: c.id, ap: c.ap, dur: Math.min(24, pre), label: lab("tower", c.ap.iata || c.ap.icao), cap: "final" });
        const towerOk = c.ap && c.dist < 9000; // binoculars from the cab only work for close traffic
        if (pre > 30 && c.ap) {
          const a = !towerOk || Math.random() < 0.5;
          const first = a ? new AirToAirShot(D, { id: c.id, dur: pre - 22, side: -side, a0: 40, a1: 95, el: 3, label: lab("air2air", "approach"), cap: "final" }) : tower();
          if (!a) first.dur = pre - 22;
          shots.push(first);
          pre = 22;
          shots.push(trail());
        } else shots.push(Math.random() < 0.62 || !towerOk ? trail() : tower());
      }
      const back = 220 + Math.random() * 170, h = 2 + Math.random() * 6;
      shots.push(new SpotterShot(D, { id: c.id, ap: c.ap, end: c.end, side, dur: 44, spot: { back, lat: (c.end.rw?.widthM || 45) / 2 + 70 + Math.random() * 40, h }, label: lab("spotter", rwy), cap: "landing" }));
    } else if (c.kind === "takeoff") {
      const to = c.e.ac.groundOut.takeoff;
      const rem = c.lead - c.T;
      if (rem > 9 && c.ap) shots.push(new TowerShot(D, { id: c.id, ap: c.ap, dur: Math.min(rem - 3, 24), label: lab("tower", c.ap.iata || c.ap.icao), cap: "lineup" }));
      shots.push(new ChaseShot(D, { id: c.id, ap: c.ap, origin: { lat: to.lat, lon: to.lon, hdg: c.end?.hdg ?? to.hdg }, side, dur: 30, label: lab("chase", `RWY ${c.end?.ident || ""}`), cap: "takeoff" }));
    } else if (c.kind === "liveroll") {
      shots.push(new ChaseShot(D, { id: c.id, ap: c.ap, origin: { lat: c.e.lat, lon: c.e.lon, hdg: c.end.hdg }, side, dur: 26, label: lab("chase", `RWY ${c.end.ident}`), cap: "takeoff" }));
    } else if (c.kind === "climb") {
      shots.push(new TrailShot(D, { id: c.id, dur: 16, side, ang0: 26, ang1: 8, below: Math.random() < 0.5, label: lab("trail", "climb-out"), cap: "climb" }));
      if (c.ap && Math.random() < 0.5) shots.push(new TowerShot(D, { id: c.id, ap: c.ap, dur: 12, label: lab("tower", c.ap.iata || c.ap.icao), cap: "climb" }));
    } else if (c.kind === "parked") {
      shots.push(new OrbitShot(D, { id: c.id, ap: c.ap, dur: 24, side, label: lab("orbit", c.ap?.iata || ""), cap: "parked" }));
    } else if (c.kind === "cruise") {
      shots.push(new AirToAirShot(D, { id: c.id, dur: 20, side, label: lab("air2air"), cap: "cruise" }));
      shots.push(new FlybyShot(D, { id: c.id, dur: 20, side: -side, lead: 11, label: lab("flyby"), cap: "cruise" }));
    } else if (c.kind === "establish") {
      shots.push(new EstablishShot(D, { ap: c.ap, dur: 18, side, label: lab("establish", c.ap.iata || c.ap.icao), cap: "establish" }));
    }
    return shots;
  }

  /** shots for an event: build-up fillers (cut dynamically when the key moment is due) + the money shot */
  planEvent(c) {
    const D = this.D, side = Math.random() < 0.5 ? 1 : -1;
    const shots = [];
    const lab = (k, extra) => (KIND_LABEL[k] || k) + (extra ? ` · ${extra}` : "");
    const rwy = c.end ? `RWY ${c.end.ident}` : "";
    const fill = (s) => { s.fill = true; return s; };
    const recentFill = this.lastFill || "";
    // approach build-up shots on the arriving aircraft, at most two (variety: not the last one used)
    const approachFill = (id, need) => {
      const pool = ["drone", "air2air", "trail"];
      if (c.ap && c.dist < 9000 && D.layoutOf(c.ap)) pool.push("tower");
      const opts = pool.filter(k => k !== recentFill);
      const pick1 = opts[Math.floor(Math.random() * opts.length)];
      const mk = (k, dur) => {
        this.lastFill = k;
        if (k === "drone") return new DroneShot(D, { id, dur, side, label: lab("drone", "approach"), cap: "final" });
        if (k === "air2air") return new AirToAirShot(D, { id, dur, side: -side, a0: 40, a1: 100, el: 3, label: lab("air2air", "approach"), cap: "final" });
        if (k === "tower") return new TowerShot(D, { id, ap: c.ap, dur, label: lab("tower", c.ap.iata || c.ap.icao), cap: "final" });
        return new TrailShot(D, { id, dur, side, label: lab("trail", "final"), cap: "final" });
      };
      if (need > 34) {
        const k2 = pool.filter(k => k !== pick1 && k !== "tower")[0] || "trail";
        shots.push(fill(mk(pick1, need - 18)), fill(mk(k2, 30)));
      } else shots.push(fill(mk(pick1, need + 6)));
    };
    const landingMoney = (id, framing) => {
      const money = {
        lazy: () => {
          // placed when it goes live: the touchdown zone estimate is freshest then
          const tdz = clamp(c.tdz || 380, 250, 650);
          const hw = (c.end.rw?.widthM || 45) / 2;
          const sideAway = this.sideAway(c);
          if (framing === "threshold") {
            return new SpotterShot(D, { id, ap: c.ap, end: c.end, side: sideAway, dur: PRE.threshold + 34, spot: { back: 270, lat: hw + 62, h: 2.8 }, passAlong: tdz, post: 7, label: lab("spotter", `${rwy} threshold`), cap: "landing" });
          }
          return new SpotterShot(D, { id, ap: c.ap, end: c.end, side: sideAway, dur: PRE.tdz + 34, spot: { back: -(tdz + 170), lat: hw + 95, h: 2.6, look: 195 }, passAlong: tdz + 170, post: 9, label: lab("spotter", `${rwy} touchdown zone`), cap: "landing" });
        },
        money: true, pre: PRE[framing], label: lab("spotter", rwy),
      };
      shots.push(money);
    };

    if (c.kind === "landing") {
      const rem = c.eta - c.T;
      const need = rem - c.pre - CUT_S;
      if (need > 7) approachFill(c.id, need);
      landingMoney(c.id, c.framing);
    } else if (c.kind === "lineup") {
      const rem = c.eta - c.T;
      const lineup = fill(new LineupShot(D, { id: c.id, ids: c.ids, end: c.end, side: this.sideAway(c), dur: clamp(rem - c.pre, 12, 22), label: lab("lineup", `${rwy} approach`), cap: "lineup" }));
      shots.push(lineup);
      if (rem - c.pre > 8) {
        // a long wait after the line-up: follow the lead down the approach before its landing
        const left = rem - c.pre - lineup.dur - CUT_S;
        if (left > 10) approachFill(c.id, left);
        landingMoney(c.id, c.framing);
      } else lineup.fill = false;
    } else if (c.kind === "takeoff") {
      const rem = c.eta - c.T;
      if (!c.rolling) {
        // lined up, waiting for the roll: a quiet shot until the roll starts and lift-off is due
        const tw = c.ap && D.layoutOf(c.ap) && Math.random() < 0.5;
        shots.push(fill(tw
          ? new TowerShot(D, { id: c.id, ap: c.ap, dur: 60, label: lab("tower", c.ap.iata || c.ap.icao), cap: "lineup" })
          : new OrbitShot(D, { id: c.id, ap: c.ap, dur: 60, side, rate: 2.2, hdg0: (c.end.hdg + 140 * side + 360) % 360, label: lab("orbit", `${rwy} lined up`), cap: "lineup" })));
      } else if (rem - c.pre > 9) {
        shots.push(fill(new ChaseShot(D, { id: c.id, ap: c.ap, origin: { lat: c.e.lat, lon: c.e.lon, hdg: c.end.hdg }, side, dur: rem, label: lab("chase", rwy), cap: "takeoff" })));
      }
      shots.push({
        lazy: () => {
          const p = this.events.predict(c);
          const sLift = clamp(p.sLift ?? c.sLift ?? 1200, 300, (c.end.rw?.lenM || 3000) - 200);
          const hw = (c.end.rw?.widthM || 45) / 2;
          return new SpotterShot(D, { id: c.id, ap: c.ap, end: c.end, side: this.sideAway(c), dur: PRE.lowangle + 40, spot: { back: -(sLift + 130), lat: hw + 48, h: 1.4, look: 198 }, passAlong: sLift + 130, post: 8, label: lab("spotter", `${rwy} rotation`), cap: "takeoff" });
        },
        money: true, pre: PRE.lowangle, label: lab("spotter", rwy),
      });
    } else if (c.kind === "goaround") {
      shots.push(new DroneShot(D, { id: c.id, dur: 16, side, el0: 30, el1: 18, yaw: 24, label: lab("drone", "go-around"), cap: "climb" }));
      shots.push(new TrailShot(D, { id: c.id, dur: 12, side: -side, ang0: 30, ang1: 10, below: true, label: lab("trail", "climb-out"), cap: "climb" }));
    } else if (c.kind === "storm") {
      const st = new StormShot(D, { id: c.id, ap: c.ap, end: c.end, side: this.sideAway(c), dur: 22, label: lab("storm", c.ap.iata || c.ap.icao), cap: "storm" });
      shots.push(st);
      if (c.stormLand) { st.fill = true; st.dur = c.eta - c.T - c.pre + 4; landingMoney(c.id, c.framing || "tdz"); }
    } else if (c.kind === "contrail") {
      shots.push(new AirToAirShot(D, { id: c.id, dur: 20, side, a0: 58, a1: 122, el: 6, label: lab("air2air", "contrails"), cap: "cruise" }));
      shots.push(new FlybyShot(D, { id: c.id, dur: 20, side: -side, lead: 9, label: lab("flyby", "contrails"), cap: "cruise" }));
    } else if (c.kind === "pushback") {
      // left side: the jet bridge docks at the forward-left door
      shots.push(new ApronShot(D, { id: c.id, ap: c.ap, hdg0: c.hdg0, side: 1, dur: 26, label: lab("apron", c.ap?.iata || ""), cap: "pushback" }));
    }
    return shots;
  }

  /** spotter side away from the terminal (the airport reference point is usually beside the terminals) */
  sideAway(c) {
    if (!c.end || !c.ap) return 1;
    const hd = c.end.hdg * D2R;
    const dE = (c.ap.lon - c.end.thrLon) * D2R * 6371008.8 * Math.cos(c.end.thrLat * D2R), dN = (c.ap.lat - c.end.thrLat) * D2R * 6371008.8;
    const cross = dE * Math.cos(hd) - dN * Math.sin(hd);
    return cross > 0 ? -1 : 1;
  }

  // ------------------------------------------------------------------ choosing
  nextMoment(first) {
    if (!this.active) return;
    const D = this.D;
    const evs = this.scanEvents(first);
    // a reservation that is (nearly) due takes the slot
    if (this.reserved) {
      const r = this.reserved, p = this.events.predict(r);
      if (!p.ok || p.eta < 6) { this.note("reserve-drop", { why: p.ok ? "too late" : "lost", k: r.kind, id: r.id }); this.reserved = null; }
      else {
        r.eta = p.eta;
        this.scoreEvent(r, D.camLatLon(), first);
        if (r.lead < 32 && r.ok) { this.reserved = null; this.startMoment(r, evs, "reserved"); return; }
      }
    }
    const skip = new Set();
    for (const c of evs) if (c.id && (c.kind === "landing" || c.kind === "takeoff" || c.kind === "goaround")) skip.add(c.id);
    const fall = this.scanFallback(skip);
    // feasible now (lead within the build-up an event may have)
    const now = evs.filter(c => c.ok && c.lead <= c.fillMax);
    // exceptional events further out: reserve the best one, show something else until it is due
    if (!this.reserved && !this.only) {
      const later = evs.filter(c => c.ok && c.lead > c.fillMax && c.eta < RESERVE_MAX && c.cine >= RESERVE_MIN && (c.kind === "landing" || c.kind === "takeoff" || c.kind === "lineup"));
      const best = later.sort((a, b) => b.score - a.score)[0];
      // only when it is clearly better than anything that can be shown right now
      if (best && best.score >= Math.max(now[0]?.score ?? 0, fall[0]?.score ?? 0) + 8) {
        this.reserved = best;
        this.events.watch.add(best.id);
        best.tPred0 = Date.now() + best.eta * 1000;
        best.tReserved = Date.now();
        this.note("reserve", { k: best.kind, id: best.id, cs: csOf(D, best.id), line: best.line, s: r1(best.score), eta: r1(best.eta), lead: r1(best.lead) });
        // fillers near it rank higher now
        for (const f of fall) { const dr = gcDist(f.lat, f.lon, best.lat, best.lon); f.score += dr < 15000 ? 16 : dr < 60000 ? 4 : -14; }
        fall.sort((a, b) => b.score - a.score);
      }
    }
    let pool = now.concat(fall);
    if (this.reserved) {
      // while waiting for a reservation: prefer moments that end before it is due
      const r = this.reserved, pr = this.events.predict(r);
      const room = (pr.eta || 0) - (r.pre || 0) - DUE_FILL - (r.T || 3);
      pool = pool.filter(x => x.id !== r.id && !(x.ids && x.ids.includes(r.id)));
      for (const x of pool) { const dur = x.ev && x.eta > 0 ? x.eta + 12 : 26; if (dur > room) x.score -= 30; }
    }
    pool.sort((a, b) => b.score - a.score);
    let c = pool[0] || null;
    if (!c && this.only) {
      // a specific kind was requested: hold the camera and keep looking
      this.phase = "wait";
      this.ui.tag(`Waiting for ${this.only}…`);
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.nextMoment(first), 1500);
      return;
    }
    if (!c) {
      const ap = D.R.state.focusAirport || D.airports.large[Math.floor(Math.random() * D.airports.large.length)];
      c = { kind: "establish", ap, lat: ap.lat, lon: ap.lon, camDist: 1e6, T: 6, sun: D.sunAt(ap.lat, ap.lon) };
    }
    this.startMoment(c, evs, first ? "first" : "next", fall);
  }

  startMoment(c, evs, why, fall) {
    const D = this.D;
    const shots = this.plan(c);
    if (!shots.length) { setTimeout(() => this.nextMoment(false), 500); return; }
    this.count++;
    this.lastKind = c.kind;
    if (c.id) { this.recentIds.push(c.id); if (this.recentIds.length > 14) this.recentIds.shift(); }
    if (c.ap) { this.recentAps.push(c.ap); if (this.recentAps.length > 8) this.recentAps.shift(); }
    this.hist.push({ kind: c.ev ? c.kind : `fb:${c.kind}`, id: c.id || null, t: Date.now() });
    if (this.hist.length > 12) this.hist.shift();
    this.events.watch.clear();
    if (c.id) this.events.watch.add(c.id);
    if (this.reserved?.id) this.events.watch.add(this.reserved.id);
    this.moment = { c, shots, idx: 0, t0: Date.now() };
    const how = c.ev ? (c.how || "fly") : (why === "first" || c.camDist > 8000 ? "fly" : Math.random() < 0.55 ? "cut" : "fly");
    this.logDecision(c, evs, fall, why, how, shots);
    this.begin(shots[0], how);
  }

  begin(shot, how) {
    const now = performance.now();
    if (shot.lazy) {
      const m = this.moment, s = shot.lazy();
      s.money = true; s.pre = shot.pre;
      if (m) m.shots[m.idx] = s;
      shot = s;
    }
    this.shot = shot;
    this.ui.hideCaption();
    this.ui.tag(shot.label);
    if (how === "cut") {
      this.phase = "cut"; this.cutT = now;
      this.ui.fade(true);
      return;
    }
    // fly: initialise the shot's framing, then blend toward it
    this.phase = "fly";
    shot.update(0, 0, this.dest);
    this.trans.start(this.D.scene.camera, this.dest, now);
    const c = this.moment.c;
    this.flyTitle = this.trans.dist > LONG_FLIGHT ? this.titleFor(c) : null;
    this.tickClock(true);
  }

  advance() {
    const m = this.moment;
    if (m && m.idx + 1 < m.shots.length) {
      m.idx++;
      if (m.shots[m.idx].fill && m.c.ev) {
        const mi = m.shots.findIndex((s, i) => i > m.idx && s.money);
        if (mi > 0) { const p = this.events.predict(m.c); if (p.ok && p.eta - (m.shots[mi].pre ?? 0) < 6) m.idx = mi; }
      }
      this.begin(m.shots[m.idx], "cut");
      return;
    }
    this.nextMoment(false);
  }

  // ------------------------------------------------------------------ live timing
  /** 4 Hz: history, fill -> money cuts, reservations coming due, rare events worth interrupting for */
  tick() {
    const ev = this.events;
    ev.update();
    this.watchTimings();
    const m = this.moment, shot = this.shot;
    if (!m || !shot) return;
    const c = m.c;
    // build-up shot: cut to the money shot exactly when its pre-roll is due
    if (c.ev && shot.fill && (this.phase === "live" || this.phase === "fly")) {
      const p = ev.predict(c);
      if (!p.ok) {
        if (this.phase === "live") { this.note("event-lost", { k: c.kind, id: c.id, ga: !!p.ga }); this.nextMoment(false); }
        return;
      }
      const mi = m.shots.findIndex((s, i) => i > m.idx && s.money);
      const money = m.shots[mi];
      if (money && p.eta <= (money.pre ?? 0) + CUT_S + 0.15 && this.phase === "live") { m.idx = mi - 1; this.advance(); return; }
    }
    // a reservation coming due: leave whatever plays now (it was only filling the time)
    const r = this.reserved;
    // (never during a money shot whose key moment is still to come)
    const busy = shot.money && c.ev && c.eta > 0 && ev.predict(c).eta > -4;
    if (r && m.c !== r && !busy) {
      const p = ev.predict(r);
      if (!p.ok) { this.note("reserve-drop", { why: p.ga ? "go-around" : "lost", k: r.kind, id: r.id }); this.reserved = null; }
      else {
        const cam = this.D.camLatLon();
        const d = gcDist(cam.lat, cam.lon, r.lat, r.lon);
        const T = d < 8000 ? CUT_S + 0.25 : Transition.duration(d, cam.h, 12);
        // the current event's key moment comes first if it still leaves the reservation >= 60% pre-roll
        let defer = false;
        if (c.ev && c.eta > 0 && m.shots.some((s, i) => i >= m.idx && s.money)) {
          const pc = ev.predict(c);
          if (pc.ok && pc.eta + 5 < p.eta - T - (r.pre || 0) * 0.6) defer = true;
        }
        if (!defer && p.eta - T - (r.pre || 0) <= DUE_FILL + 1) {
          r.eta = p.eta;
          this.scoreEvent(r, cam, false);
          this.reserved = null;
          if (r.ok) { this.trans.active = false; this.ui.title(null); this.titleShown = false; this.startMoment(r, [r], "due"); return; }
          this.note("reserve-drop", { why: "infeasible at due time", k: r.kind, id: r.id });
        }
      }
    }
    // rare, short-lived events may interrupt: a go-around any build-up shot (never a money shot),
    // a pushback only a fallback moment
    const now = performance.now();
    if (this.phase === "live" && now - this.lastOpp > 3000 && !shot.money) {
      this.lastOpp = now;
      const cam = this.D.camLatLon();
      const hot = ev.scan(cam, true).filter(x => x.id !== c.id && (!c.ev || x.kind === "goaround"));
      for (const x of hot) this.scoreEvent(x, cam, false);
      hot.sort((a, b) => b.score - a.score);
      const h = hot[0], curS = c.score ?? 0;
      if (h && h.ok && h.score > 70 && h.score > curS + (c.ev ? -10 : 18)) { this.note("interrupt", { k: h.kind, id: h.id, s: r1(h.score), over: c.kind }); this.startMoment(h, hot, "interrupt"); }
    }
  }

  // ------------------------------------------------------------------ per frame
  frame() {
    if (!this.active || this.phase === "wait") return;
    const now = performance.now();
    if (now - this.lastTick > 250) {
      this.lastTick = now;
      try { this.tick(); } catch (err) { console.error("[tour] director tick", err); }
      if (!this.active) return;
    }
    if (!this.shot) return;
    const dt = clamp((now - this.last) / 1000, 0, 1);
    this.last = now;
    const cam = this.D.scene.camera, shot = this.shot, P = this.P;
    try {
      if (this.phase === "cut") {
        if (now - this.cutT < CUT_MS) return; // hold behind the black frame
        this.phase = "live"; this.t0 = now;
        shot.update(0, dt, P);
        applyPose(cam, P);
        this.ui.fade(false);
        this.onLive();
        return;
      }
      if (this.phase === "fly") {
        const alive = shot.update(0, dt, this.dest);
        if (!alive) { this.trans.active = false; this.ui.title(null); this.nextMoment(false); return; }
        const done = this.trans.step(now, this.dest, P);
        applyPose(cam, P);
        if (this.flyTitle) {
          const s = this.trans.progress(now);
          if (s > 0.22 && s < 0.86 && !this.titleShown) { this.ui.title(this.flyTitle); this.titleShown = true; }
          else if (s >= 0.86 && this.titleShown) { this.ui.title(null); this.titleShown = false; }
        }
        if (done) {
          this.ui.title(null); this.titleShown = false;
          this.phase = "live"; this.t0 = now;
          this.onLive();
        }
        return;
      }
      if (this.phase === "live") {
        const t = (now - this.t0) / 1000;
        const alive = shot.update(t, dt, P);
        applyPose(cam, P);
        if (now - this.lastUi > 250) { this.lastUi = now; this.tickUi(t); }
        if (!alive) this.advance();
      }
    } catch (err) {
      console.error("[tour] frame", err);
      this.stop();
    }
  }

  onLive() {
    this.capShown = true;
    this.capT = performance.now();
    this.ui.caption(this.captionFor(this.moment.c, this.shot));
    this.tickClock(true);
    const m = this.moment, c = m?.c;
    if (c?.ev && this.shot.money && m.rec?.timing && !m.rec.timing.tLive) {
      const p = this.events.predict(c);
      Object.assign(m.rec.timing, { tLive: Date.now(), etaLive: r1(p.eta), framing: c.framing, shot: this.shot.label });
    }
  }

  tickUi(t) {
    const shot = this.shot;
    this.ui.progress(t / (shot.dur || 20));
    if (this.capShown && performance.now() - this.capT > 10500) { this.capShown = false; this.ui.hideCaption(); }
    if (this.capShown) this.ui.chips(this.chipsFor(this.moment.c, shot));
    this.tickClock(false);
  }

  tickClock(force) {
    const now = performance.now();
    if (!force && now - this.lastClock < 1000) return;
    this.lastClock = now;
    const c = this.moment?.c;
    if (!c) return;
    const D = this.D;
    const e = c.id && D.layer.entries.get(c.id);
    const lat = e ? e.lat : c.lat, lon = e ? e.lon : c.lon;
    const where = c.ap ? (c.ap.iata || c.ap.icao) : "";
    this.ui.clock([where, D.utcString(), D.sunLabel(D.sunAt(lat, lon))].filter(Boolean).join("  ·  "));
  }

  // ------------------------------------------------------------------ decision log
  note(type, o) {
    this.log.push({ type, t: Date.now(), ...o });
    if (this.log.length > LOG_MAX) this.log.shift();
  }

  logDecision(c, evs, fall, why, how, shots) {
    const D = this.D;
    const cam = D.camLatLon();
    const cc = this.events.conditions(cam.lat, cam.lon, 0);
    const top = [...(evs || [])].filter(x => x.score > -1e3).slice(0, 6).map(x => ({ k: x.kind, cs: csOf(D, x.id), ap: x.ap?.icao, s: r1(x.score), cine: r1(x.cine), eta: r1(x.eta), lead: r1(x.lead), tags: (x.tags || []).join(",") }));
    const ftop = (fall || []).slice(0, 3).map(x => ({ k: `fb:${x.kind}`, cs: csOf(D, x.id), ap: x.ap?.icao, s: r1(x.score) }));
    const rec = {
      type: "moment", n: this.count, t: Date.now(), why, how, utc: D.utcString(),
      cond: { sun: r1(cc.sun), golden: r2(cc.golden), night: r2(cc.night), rain: r2(cc.rain), snow: r2(cc.snow), thunder: cc.thunder, wind: `${Math.round(cc.windDir)}/${Math.round(cc.windKt)}G${Math.round(cc.gustKt)}` },
      top, fallback: ftop,
      pick: { k: c.ev ? c.kind : `fb:${c.kind}`, ev: !!c.ev, id: c.id || null, cs: csOf(D, c.id), type: c.info?.code || c.e?.ac?.meta?.type || "", ap: c.ap?.icao || "", rwy: c.end?.ident || "", s: r1(c.score), line: c.line || "", eta: r1(c.eta || 0), T: r1(c.T || 0), framing: c.framing || "", pre: c.pre || 0, shots: shots.map(s => s.label || s.kind) },
      reserved: this.reserved ? { k: this.reserved.kind, cs: csOf(D, this.reserved.id), eta: r1((this.reserved.tPred0 - Date.now()) / 1000) } : null,
    };
    if (c.ev && c.eta > 0 && shots.some(s => s.money)) {
      rec.timing = { kind: c.kind === "takeoff" ? "liftoff" : "touchdown", id: c.id, tPred: Date.now() + c.eta * 1000, tPred0: c.tPred0 || null, tReserved: c.tReserved || null, want: c.pre };
      this.pending = this.pending || [];
      this.pending.push({ rec, c, since: Date.now() - 2000, until: Date.now() + (c.eta + 120) * 1000 });
    }
    this.moment.rec = rec;
    this.log.push(rec);
    if (this.log.length > LOG_MAX) this.log.shift();
  }

  /** fill in the actual time of predicted key moments */
  watchTimings() {
    const P = this.pending;
    if (!P?.length) return;
    const now = Date.now();
    for (let i = P.length - 1; i >= 0; i--) {
      const x = P[i];
      const kind = x.c.kind === "takeoff" ? "takeoff" : "landing"; // lineup / storm: the lead aircraft lands
      const ta = this.events.actual({ kind, id: x.c.id }, x.since);
      const tm = x.rec.timing;
      if (ta) {
        tm.tActual = ta;
        tm.err = r1((ta - tm.tPred) / 1000); // + = happened later than predicted at the decision
        if (tm.tPred0) tm.err0 = r1((ta - tm.tPred0) / 1000);
        if (tm.tLive) { tm.preroll = r1((ta - tm.tLive) / 1000); tm.errLive = r1((ta - (tm.tLive + tm.etaLive * 1000)) / 1000); }
        P.splice(i, 1);
      } else if (now > x.until) { tm.missed = true; P.splice(i, 1); }
      else this.events.watch.add(x.c.id);
    }
  }

  /** summary of the timing records */
  timingSummary() {
    const rs = this.log.filter(r => r.type === "moment" && r.timing?.tActual);
    const stat = a => a.length ? { n: a.length, mean: r2(a.reduce((s, v) => s + v, 0) / a.length), mae: r2(a.reduce((s, v) => s + Math.abs(v), 0) / a.length), max: r2(Math.max(...a.map(Math.abs))) } : { n: 0 };
    const err = rs.map(r => r.timing.err), errLive = rs.filter(r => r.timing.errLive != null).map(r => r.timing.errLive);
    const pre = rs.filter(r => r.timing.preroll != null).map(r => r.timing.preroll - r.timing.want);
    const err0 = rs.filter(r => r.timing.err0 != null).map(r => r.timing.err0);
    return {
      decision: stat(err), reserved: stat(err0), atMoneyShot: stat(errLive), prerollVsWanted: stat(pre),
      missed: this.log.filter(r => r.type === "moment" && r.timing?.missed).length,
      rows: rs.map(r => ({ n: r.n, k: r.pick.k, cs: r.pick.cs, line: r.pick.line, framing: r.pick.framing, eta: r.pick.eta, err: r.timing.err, err0: r.timing.err0, errLive: r.timing.errLive, preroll: r.timing.preroll, want: r.timing.want })),
    };
  }

  // ------------------------------------------------------------------ captions
  titleFor(c) {
    const ap = c.ap || (c.id && this.D.nearestAirport(c.lat, c.lon, 250000));
    if (!ap) return { kick: "NOW HEADING TO", title: "THE SKIES", sub: `${Math.abs(c.lat).toFixed(1)}°${c.lat >= 0 ? "N" : "S"}  ${Math.abs(c.lon).toFixed(1)}°${c.lon >= 0 ? "E" : "W"}` };
    return { kick: "NOW HEADING TO", title: shortCity(ap.city) || shortName(ap), sub: `${shortName(ap)}  ·  ${ap.iata || ap.icao}  ·  ${ap.country}` };
  }

  /** the event's one-line description for the caption's kicker ("Heavy A380 landing in rain · 27R") */
  eventKick(c) {
    if (!c.ev || !c.line) return "";
    return c.end && c.kind !== "storm" && c.kind !== "contrail" && c.kind !== "pushback" ? `${c.line} · ${c.end.ident}` : c.line;
  }

  captionFor(c, shot) {
    const D = this.D;
    if (shot.kind === "establish" || (c.ev && !c.id)) {
      const ap = c.ap;
      if (!ap) return null;
      const rw = [...new Set(ap.runways.filter(r => r.lenM > 1200).map(r => `${r.le}/${r.he}`))].slice(0, 4).join("  ");
      return {
        kick: this.eventKick(c) || `${D.sunLabel(c.sun ?? D.sunAt(ap.lat, ap.lon))} · ${ap.country}`,
        title: shortName(ap), title2: [ap.iata, ap.icao].filter(Boolean).join(" / "),
        sub: shortCity(ap.city), route: null,
        chips: `${Math.abs(ap.lat).toFixed(3)}°${ap.lat >= 0 ? "N" : "S"} ${Math.abs(ap.lon).toFixed(3)}°${ap.lon >= 0 ? "E" : "W"}  ·  ELEV ${fmtNum(ap.elevFt)} FT${rw ? `  ·  RWY ${rw}` : ""}`,
      };
    }
    const e = c.id && D.layer.entries.get(c.id);
    if (!e) return null;
    const d = D.describe(e);
    const apn = c.ap ? shortName(c.ap) : "";
    const rwy = c.end ? `RWY ${c.end.ident}` : "";
    const KICK = {
      final: ["On final", rwy, apn], landing: ["Landing", rwy, apn], lineup: ["Lining up", rwy, apn], takeoff: ["Takeoff", rwy, apn],
      climb: ["Climb-out", apn], parked: ["At the gate", apn], cruise: ["Cruise", D.sunLabel(D.sunAt(e.lat, e.lon))],
    }[shot.cap || ""] || [e.phase_ || ""];
    return {
      kick: this.eventKick(c) || KICK.filter(Boolean).join(" · "),
      title: d.cs, title2: d.fl,
      sub: [d.airline, d.type].filter(Boolean).join(" · "),
      route: d.from && d.to ? [d.from, d.to] : null,
      chips: this.chipsFor(c, shot),
    };
  }

  chipsFor(c, shot) {
    const e = c.id && this.D.layer.entries.get(c.id);
    if (!e) return "";
    const kt = Math.round(e.gs / 0.514444);
    if (e.gnd) return `${e.phase_ || "Ground"}  ·  ${kt} KT  ·  HDG ${String(Math.round(e.hdg) % 360).padStart(3, "0")}°`.toUpperCase();
    const alt = e.altFt >= 18000 ? `FL${String(Math.round(e.altFt / 100)).padStart(3, "0")}` : `${fmtNum(Math.round(e.altFt / 10) * 10)} FT`;
    const vs = Math.round(e.vs / 0.00508 / 10) * 10;
    return `${alt}  ·  ${kt} KT  ·  ${vs > 0 ? "+" : ""}${fmtNum(vs)} FPM  ·  HDG ${String(Math.round(e.hdg) % 360).padStart(3, "0")}°`;
  }
}

function csOf(D, id) {
  if (!id) return "";
  const m = D.layer.entries.get(id)?.ac?.meta;
  return m?.cs || m?.fl || String(id);
}
const r1 = v => (Number.isFinite(v) ? Math.round(v * 10) / 10 : v);
const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
function hash(s) { let h = 0; s = String(s); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h >>> 0; }
function countTail(arr, v) { let n = 0; for (let i = arr.length - 1; i >= 0 && arr[i] === v; i--) n++; return n; }
