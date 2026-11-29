// Cinematic auto-director: scans the traffic for interesting moments (short finals, takeoff
// rolls, heavies at the gate, golden-hour cruise, airports at night), flies the camera there
// and cuts between shot types with captions. Works with live and simulated traffic.
import { Pose, applyPose, clamp, gcDist, D2R } from "./math.js";
import { Transition } from "./transition.js";
import { SpotterShot, ChaseShot, TrailShot, OrbitShot, EstablishShot, TowerShot, AirToAirShot, FlybyShot } from "./shots.js";
import { shortCity, shortName, fmtNum } from "./context.js";

const CUT_MS = 420;
const LONG_FLIGHT = 40000; // m: beyond this a transition shows the destination title card
const KIND_LABEL = {
  spotter: "Spotter view", chase: "Takeoff chase", trail: "Chase cam", orbit: "Walkaround", establish: "Establishing",
  tower: "Tower view", air2air: "Air-to-air", flyby: "Flyby",
};

export class Director {
  constructor(D, ui) {
    this.D = D; this.ui = ui;
    this.active = false;
    this.P = new Pose(); this.dest = new Pose();
    this.trans = new Transition();
    this.recentIds = []; this.recentAps = [];
    this.count = 0;
    this.frame = this.frame.bind(this);
    this.lb = true;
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
    this.lastUi = 0; this.lastClock = 0;
    this.moment = null; this.shot = null; this.phase = "idle";
    this.removeFrame = D.scene.preUpdate.addEventListener(this.frame);
    this.P.fromCamera(cam);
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
  scan() {
    const D = this.D, layer = D.layer;
    const nowS = Date.now() / 1000;
    const cam = D.camLatLon();
    const out = [];
    const globetrot = this.count > 0 && this.count % 5 === 4;
    const lastAp = this.recentAps[this.recentAps.length - 1] || null;
    const streak = lastAp ? countTail(this.recentAps, lastAp) : 0;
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
      if (globetrot) s += d > 1.5e6 ? 32 : d > 3e5 ? 10 : -6;
      else { s -= clamp(d / 3.5e5, 0, 20); if (d < 40000) s += 9; }
      if (c.ap && c.ap === lastAp && streak >= 2) s -= 26;
      if (c.ap && this.recentAps.includes(c.ap) && c.ap !== lastAp) s -= 6;
      if (c.kind === this.lastKind) s -= 12;
      c.score = s;
      out.push(c);
    };
    for (const e of layer.entries.values()) {
      if (e.lat == null || !e.ac) continue;
      const ac = e.ac;
      const id = ac.id;
      if (this.recentIds.includes(id)) continue;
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
    for (let i = 0; i < 14 && large.length; i++) aps.add(large[Math.floor(Math.random() * large.length)]);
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

  // ------------------------------------------------------------------ planning
  plan(c) {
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

  nextMoment(first) {
    if (!this.active) return;
    const D = this.D;
    const cands = this.scan();
    let c = cands[0];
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
    const shots = this.plan(c);
    if (!shots.length) { setTimeout(() => this.nextMoment(false), 500); return; }
    this.count++;
    this.lastKind = c.kind;
    if (c.id) { this.recentIds.push(c.id); if (this.recentIds.length > 14) this.recentIds.shift(); }
    if (c.ap) { this.recentAps.push(c.ap); if (this.recentAps.length > 8) this.recentAps.shift(); }
    this.moment = { c, shots, idx: 0 };
    const how = first || c.camDist > 8000 ? "fly" : Math.random() < 0.55 ? "cut" : "fly";
    this.begin(shots[0], how);
  }

  begin(shot, how) {
    const now = performance.now();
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
    if (m && m.idx + 1 < m.shots.length) { m.idx++; this.begin(m.shots[m.idx], "cut"); return; }
    this.nextMoment(false);
  }

  // ------------------------------------------------------------------ per frame
  frame() {
    if (!this.active || !this.shot || this.phase === "wait") return;
    const now = performance.now();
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

  // ------------------------------------------------------------------ captions
  titleFor(c) {
    const ap = c.ap || (c.id && this.D.nearestAirport(c.lat, c.lon, 250000));
    if (!ap) return { kick: "NOW HEADING TO", title: "THE SKIES", sub: `${Math.abs(c.lat).toFixed(1)}°${c.lat >= 0 ? "N" : "S"}  ${Math.abs(c.lon).toFixed(1)}°${c.lon >= 0 ? "E" : "W"}` };
    return { kick: "NOW HEADING TO", title: shortCity(ap.city) || shortName(ap), sub: `${shortName(ap)}  ·  ${ap.iata || ap.icao}  ·  ${ap.country}` };
  }

  captionFor(c, shot) {
    const D = this.D;
    if (shot.kind === "establish") {
      const ap = c.ap;
      const rw = [...new Set(ap.runways.filter(r => r.lenM > 1200).map(r => `${r.le}/${r.he}`))].slice(0, 4).join("  ");
      return {
        kick: `${D.sunLabel(c.sun ?? D.sunAt(ap.lat, ap.lon))} · ${ap.country}`,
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
      kick: KICK.filter(Boolean).join(" · "),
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

function hash(s) { let h = 0; s = String(s); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h >>> 0; }
function countTail(arr, v) { let n = 0; for (let i = arr.length - 1; i >= 0 && arr[i] === v; i--) n++; return n; }
