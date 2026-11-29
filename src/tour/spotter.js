// Spotter mode: the camera stands at a classic spotting position beside the active arrival
// runway and auto-aims at the next arriving / departing aircraft ("next arrival in 42s").
import { Pose, applyPose, clamp, angDiff, rwyFrame, D2R, flatDist } from "./math.js";
import { Transition } from "./transition.js";
import { SpotterShot } from "./shots.js";
import { shortName, fmtEta } from "./context.js";
import { TYPE_NAMES } from "../data/aircraftTypes.js";

// spotting positions relative to the arrival threshold (back = metres before it, lat = metres
// beside the centreline, h = eye height, look = idle heading relative to the landing direction)
const SPOTS = [
  { name: "Threshold", back: 300, lat: 95, h: 3, look: 180 },
  { name: "Short final", back: 1250, lat: 140, h: 14, look: 180 },
  { name: "Touchdown zone", back: -420, lat: 175, h: 6, look: 205 },
  { name: "Fence, under the approach", back: 620, lat: 38, h: 2.2, look: 180 },
];
const RF = { along: 0, cross: 0 };

export class Spotter {
  constructor(D, ui) {
    this.D = D; this.ui = ui;
    this.active = false;
    this.P = new Pose(); this.dest = new Pose();
    this.trans = new Transition();
    this.frame = this.frame.bind(this);
    this.spotIdx = 0;
    this.lb = false;
  }

  findAirport() {
    const D = this.D;
    let ap = D.R.state.focusAirport || D.api?.focusAirport || D.apMgr?.focus || null;
    if (!ap) {
      const fp = D.apMgr?.focusPoint;
      if (fp && fp.camH < 200000) ap = D.airports.nearest(fp.lat, fp.lon, 40000, 1)?.ap || null;
    }
    if (!ap) { const c = D.camLatLon(); if (c.h < 200000) ap = D.airports.nearest(c.lat, c.lon, 40000, 1)?.ap || null; }
    return ap && ap.runways?.length ? ap : null;
  }

  /** runway ends ordered by current use: live/sim arrivals lined up, then the sim's active ends */
  rankEnds(ap) {
    const D = this.D;
    const ends = ap.runways.filter(r => r.lenM >= 1000).flatMap(r => r.ends);
    if (!ends.length) return ap.runways.flatMap(r => r.ends);
    const score = new Map(ends.map(e => [e, 0]));
    for (const e of D.layer.entries.values()) {
      if (e.lat == null || e.gnd || e.h > 2500) continue;
      if (flatDist(e.lat, e.lon, ap.lat, ap.lon) > 30000) continue;
      const ac = e.ac;
      if (ac.kind === "sim" && ac.dest === ap && ac.arrEnd && score.has(ac.arrEnd)) { score.set(ac.arrEnd, score.get(ac.arrEnd) + 3); continue; }
      for (const end of ends) {
        if (Math.abs(angDiff(e.hdg, end.hdg)) > 25) continue;
        rwyFrame(end, e.lat, e.lon, RF);
        if (RF.along < 0 && RF.along > -25000 && Math.abs(RF.cross) < 500 - RF.along * 0.05) score.set(end, score.get(end) + 2);
      }
    }
    const ops = D.sim?.ops?.get?.(ap);
    for (const end of ops?.arrEnds || []) if (score.has(end)) score.set(end, score.get(end) + 1);
    return [...ends].sort((a, b) => score.get(b) - score.get(a) || b.rw.lenM - a.rw.lenM);
  }

  start() {
    const D = this.D;
    const ap = this.findAirport();
    if (!ap) { D.api?.toast?.("Spotter mode: fly to an airport first (zoom in or search one), then press J", 4200); return false; }
    this.ap = ap;
    this.ends = this.rankEnds(ap);
    this.endIdx = 0;
    this.active = true;
    D.camCtl.setMode("free");
    D.scene.screenSpaceCameraController.enableInputs = false;
    this.ui.setSpot(true);
    this.ui.setLetterbox(this.lb);
    this.targetId = null; this.lastPick = 0; this.lastUi = 0;
    this.last = performance.now();
    this.removeFrame = D.scene.preUpdate.addEventListener(this.frame);
    this.place(true);
    D.api?.toast?.(`Spotter mode · ${shortName(ap)} · ← → change spot · R runway · Esc to exit`, 3800);
    return true;
  }

  stop(keepCamera) {
    if (!this.active) return;
    const D = this.D;
    this.active = false;
    this.removeFrame?.(); this.removeFrame = null;
    this.ui.setSpot(false);
    if (!this.D.director?.active) this.ui.setLetterbox(false);
    if (!keepCamera) {
      D.camCtl.setMode("free");
      D.scene.camera.frustum.fov = 60 * D2R;
    }
    D.scene.screenSpaceCameraController.enableInputs = D.camCtl.mode === "free" || D.camCtl.mode === "follow" || D.camCtl.mode === "chase";
  }

  get end() { return this.ends[this.endIdx % this.ends.length]; }

  place(first) {
    const sp = SPOTS[this.spotIdx % SPOTS.length];
    const end = this.end;
    const half = (end.rw?.widthM || 45) / 2;
    // the airport is usually on one side; keep the spotter on the side away from the terminal centroid
    const c = rwyFrame(end, this.ap.lat, this.ap.lon, { along: 0, cross: 0 });
    const side = c.cross > 0 ? -1 : 1;
    this.shot = new SpotterShot(this.D, {
      id: this.targetId, ap: this.ap, end, side, persistent: true,
      spot: { back: sp.back, lat: half + sp.lat, h: sp.h, look: sp.look },
    });
    this.shot.update(0, 0, this.dest);
    this.trans.start(this.D.scene.camera, this.dest, performance.now(), first ? {} : { dur: 2.6 });
    this.flying = true;
    this.lastUi = 0;
    this.t = 0;
  }

  nextSpot(dir = 1) { if (!this.active) return; this.spotIdx = (this.spotIdx + dir + SPOTS.length) % SPOTS.length; this.place(false); }
  nextRunway() { if (!this.active) return; this.endIdx = (this.endIdx + 1) % this.ends.length; this.targetId = null; this.place(false); }
  toggleLetterbox() { this.lb = !this.lb; this.ui.setLetterbox(this.lb); }

  // ------------------------------------------------------------------ target selection
  /** upcoming movements on the spotted runway: [{id, kind, eta, dist}] sorted by eta */
  movements() {
    const D = this.D, end = this.end, rw = end.rw, ap = this.ap;
    const nowS = Date.now() / 1000;
    const list = [];
    for (const e of D.layer.entries.values()) {
      if (e.lat == null || !e.ac) continue;
      const ac = e.ac;
      if (flatDist(e.lat, e.lon, end.thrLat, end.thrLon) > 26000) continue;
      if (ac.kind === "sim") {
        if (ac.dest === ap && ac.arrEnd?.rw === rw) {
          const ph = e.phase_;
          if (ph === "Approach" || ph === "Final approach" || ph === "Descending" || ph === "Landing rollout") {
            rwyFrame(ac.arrEnd, e.lat, e.lon, RF);
            const d = -RF.along;
            const landing = ph === "Landing rollout";
            // aircraft still flying the pattern beyond the threshold are not "next" yet
            if (landing || d > -300) list.push({ id: ac.id, kind: landing ? "landing" : "arr", eta: Math.max(0, d) / Math.max(40, e.gs), dist: d, e });
            continue;
          }
        }
        if (ac.origin === ap && ac.depEnd?.rw === rw) {
          const lead = ac.tTakeoff - nowS;
          if (lead > -40 && lead < 900) list.push({ id: ac.id, kind: lead > 0 ? "dep" : "rolling", eta: Math.max(0, lead), dist: 0, e });
        }
        continue;
      }
      // live
      if (!e.gnd) {
        if (e.h > 2500) continue;
        for (const en of rw.ends) {
          if (Math.abs(angDiff(e.hdg, en.hdg)) > 25) continue;
          rwyFrame(en, e.lat, e.lon, RF);
          const d = -RF.along;
          if (e.vs < -0.5 && d > -500 && d < 25000 && Math.abs(RF.cross) < 450 + Math.max(0, d) * 0.05) list.push({ id: ac.id, kind: "arr", eta: Math.max(0, d) / Math.max(40, e.gs), dist: d, e });
          else if (e.vs > 1 && d < -rw.lenM && d > -rw.lenM - 6000 && Math.abs(RF.cross) < 400) list.push({ id: ac.id, kind: "climb", eta: 0, dist: d, e });
        }
      } else if (e.gs > 12) {
        for (const en of rw.ends) {
          if (Math.abs(angDiff(e.hdg, en.hdg)) > 12) continue;
          rwyFrame(en, e.lat, e.lon, RF);
          if (Math.abs(RF.cross) < 60 && RF.along > -100 && RF.along < rw.lenM + 100) list.push({ id: ac.id, kind: "rolling", eta: 0, dist: 0, e });
        }
      }
    }
    list.sort((a, b) => a.eta - b.eta);
    return list;
  }

  pick() {
    const list = this.movements();
    this.queue = list;
    const D = this.D;
    const cur = this.targetId && D.layer.entries.get(this.targetId);
    // keep the current target while it is still close / imminent
    if (cur) {
      const d = flatDist(cur.lat, cur.lon, this.end.thrLat, this.end.thrLon);
      const m = list.find(x => x.id === this.targetId);
      const leaving = (cur.gnd && cur.gs < 22 && d > 900) || (!cur.gnd && cur.vs > 0 && d > 4500);
      if (m && !leaving) return;
      if (!m && d < 3500 && !leaving) return;
    }
    // next: imminent departure rolls first, then the closest arrival
    const next = list.find(x => x.kind === "rolling") || list.find(x => (x.kind === "arr" || x.kind === "landing") && x.dist > -300) || list.find(x => x.kind === "dep" && x.eta < 45) || null;
    this.targetId = next?.id || null;
    this.shot.setTarget(this.targetId);
  }

  // ------------------------------------------------------------------ per frame
  frame() {
    if (!this.active) return;
    const now = performance.now();
    const dt = clamp((now - this.last) / 1000, 0, 1);
    this.last = now;
    try {
      if (now - this.lastPick > 600) { this.lastPick = now; this.pick(); }
      const cam = this.D.scene.camera;
      if (this.flying) {
        this.shot.update(0, dt, this.dest);
        if (this.trans.step(now, this.dest, this.P)) this.flying = false;
        applyPose(cam, this.P);
      } else {
        this.t = (this.t || 0) + dt;
        this.shot.update(this.t, dt, this.P);
        applyPose(cam, this.P);
      }
      if (now - this.lastUi > 250) { this.lastUi = now; this.tickUi(); }
    } catch (err) {
      console.error("[tour] spotter frame", err);
      this.stop();
    }
  }

  tickUi() {
    const D = this.D, end = this.end, sp = SPOTS[this.spotIdx % SPOTS.length];
    const where = `${this.ap.iata || this.ap.icao} · RWY ${end.ident} · ${sp.name}`;
    const q = this.queue || [];
    const tm = q.find(x => x.id === this.targetId);
    const e = this.targetId && D.layer.entries.get(this.targetId);
    if (!e) {
      const nx = q.find(x => x.kind === "dep");
      this.ui.spot({ where, kind: "Waiting for traffic", cs: "", type: "", eta: nx ? `dep ${fmtEta(nx.eta)}` : "—", frac: 0, queue: this.queueText(q, null) });
      return;
    }
    const m = e.ac.meta || {};
    const cs = m.cs || m.fl || m.reg || String(e.ac.id).toUpperCase();
    const type = TYPE_NAMES[m.type] || m.type || "";
    let kind = "Next arrival", eta = "", frac = 0, now = false;
    const k = tm?.kind || (e.gnd ? "rolling" : "arr");
    if (k === "arr") {
      const d = tm ? tm.dist : 0;
      kind = d < 6000 ? `Short final · ${(Math.max(0, d) / 1852).toFixed(1)} nm` : "Next arrival";
      eta = tm && tm.eta > 2 ? fmtEta(tm.eta) : "NOW";
      now = !tm || tm.eta < 8;
      frac = 1 - clamp(d / 15000, 0, 1);
    } else if (k === "landing") { kind = "Landing"; eta = `${Math.round(e.gs / 0.514444)} kt`; now = true; frac = 1; }
    else if (k === "dep") { kind = "Next departure"; eta = fmtEta(tm.eta); frac = 1 - clamp(tm.eta / 120, 0, 1); now = tm.eta < 6; }
    else if (k === "rolling") { kind = e.gnd ? "Takeoff roll" : "Departing"; eta = `${Math.round(e.gs / 0.514444)} kt`; now = true; frac = 1; }
    else if (k === "climb") { kind = "Departing"; eta = `${Math.round(e.altFt / 10) * 10} ft`; frac = 1; }
    this.ui.spot({ where, kind, cs, type, eta, frac, now, queue: this.queueText(q, this.targetId) });
  }

  queueText(q, cur) {
    const out = [];
    for (const x of q) {
      if (x.id === cur || out.length >= 3) continue;
      if (x.kind === "rolling" || x.kind === "climb" || x.kind === "landing") continue;
      const m = x.e.ac.meta || {};
      out.push(`${m.cs || m.fl || x.id} ${x.kind === "dep" ? "dep" : "arr"} ${fmtEta(x.eta)}`);
    }
    return out.length ? `Then: ${out.join("  ·  ")}` : "";
  }
}
