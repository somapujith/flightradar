// A simulated flight: stand -> pushback -> taxi -> takeoff -> climb -> cruise -> descent
// -> approach -> landing -> taxi-in -> stand. Fully time-parameterized (no per-frame physics).
import { FT, KT, fromLocal, dist, bearing, destination, clamp } from "../core/geo.js";
import { PHASE, PHASE_NAMES, PERF, planDeparture, planCruise, planArrival, sampleArr, sampleCruise } from "./planner.js";
import { categoryOf } from "../data/aircraftTypes.js";
import { heightCache } from "../core/heights.js";

const GROUND = new Set([PHASE.PARKED, PHASE.PUSHBACK, PHASE.TAXI_OUT, PHASE.HOLDING, PHASE.TAXI_IN, PHASE.ARRIVED]);

export class SimFlight {
  constructor(world, spec) {
    this.world = world;
    this.kind = "sim";
    this.id = spec.id;
    this.rnd = spec.rnd;
    this.origin = spec.origin;
    this.dest = spec.dest;
    this.type = spec.type;
    this.category = categoryOf(spec.type);
    this.perf = PERF[this.category] || PERF.narrow;
    this.boosted = !!spec.boosted;
    this.meta = {
      cs: spec.cs, fl: spec.fl, type: spec.type, reg: spec.reg, from: spec.origin.iata || spec.origin.icao,
      to: spec.dest.iata || spec.dest.icao, al: spec.al, sq: spec.sq, src: "sim", cat: "",
    };
    this.standOut = spec.stand || null;
    this.ok = this.plan(spec);
    this.rollS = 0;
    this._hc = heightCache(); // cached nearest-airport lookup for the MSL correction
    this._lights = { nav: true, beacon: false, strobe: false, landing: false, taxi: false, logo: false }; // reused by sample()
  }

  plan(spec) {
    const W = this.world, rnd = this.rnd;
    const oOps = W.ops.get(this.origin), dOps = W.ops.get(this.dest);
    this.depEnd = oOps.pickDep(rnd);
    this.arrEnd = dOps.pickArr(rnd);
    if (!this.depEnd || !this.arrEnd) return false;
    const now = Date.now() / 1000;
    // departure ground path (eager: fixes the takeoff point)
    if (!this.standOut) this.standOut = oOps.allocStand(this.id, rnd);
    else oOps.occupied.set(this.standOut, this.id);
    this.groundOut = oOps.departurePath(this.standOut, this.depEnd, rnd);
    const to = this.groundOut.takeoff;
    // arrival entry gate on the inbound great circle
    const brgIn = bearing(this.dest.lat, this.dest.lon, this.origin.lat, this.origin.lon);
    const De = clamp(dist(this.origin.lat, this.origin.lon, this.dest.lat, this.dest.lon) * 0.25, 45000, 80000);
    const [eLat, eLon] = destination(this.dest.lat, this.dest.lon, brgIn, De);
    const entry = { lat: eLat, lon: eLon, h: Math.min(this.perf.hCruise, 3600), v: Math.min(this.perf.vCruise, 135) };
    entry.hdg = bearing(eLat, eLon, this.dest.lat, this.dest.lon);
    const avail = dist(to.lat, to.lon, this.depEnd.farLat, this.depEnd.farLon);
    this.dep = planDeparture({ lat: to.lat, lon: to.lon, hdg: to.hdg, avail }, this.perf, entry, 0);
    this.cruise = planCruise(this.dep.end, entry, this.perf);
    // hand the cruise end state (descent rate, attitude) to the arrival so it starts seamlessly
    const ce = sampleCruise(this.cruise, this.cruise.dur, {});
    entry.vs = ce.vs; entry.pitch = ce.pitch;
    this.arr = planArrival(entry, this.arrEnd, this.perf, 0);
    const airDur = this.dep.dur + this.cruise.dur + this.arr.dur;
    const tdOff = this.dep.dur + this.cruise.dur + this.arr.tTouch; // takeoff -> touchdown
    let tTo = spec.landAt != null ? spec.landAt - airDur : spec.takeoffAt;
    // an aircraft that is visibly parked must not start mid-taxi: push back no earlier than notBefore
    if (spec.notBefore != null) tTo = Math.max(tTo, spec.notBefore + this.groundOut.dur);
    // runway spacing at both ends (takeoff roll start / touchdown)
    for (let i = 0; i < 60; i++) {
      const a = oOps.slot(this.depEnd, tTo, false);
      const b = dOps.slot(this.arrEnd, a + tdOff, false) - tdOff;
      if (Math.abs(b - tTo) < 0.5 && Math.abs(a - tTo) < 0.5) break;
      tTo = Math.max(a, b);
    }
    oOps.slot(this.depEnd, tTo, true);
    dOps.slot(this.arrEnd, tTo + tdOff, true);
    this.tTakeoff = tTo;
    this.tPush = tTo - this.groundOut.dur;
    this.tCruise = tTo + this.dep.dur;
    this.tArr = this.tCruise + this.cruise.dur;
    this.tRoll = this.tArr + this.arr.dur;
    this.groundIn = null;
    this.tParked = Infinity;
    this.turnaround = (spec.turnaround ?? (1500 + rnd() * 2400));
    this.tDone = Infinity;
    if (now >= this.tTakeoff) { oOps.release(this.standOut, this.id); this.standOutReleased = true; }
    return true;
  }

  /** called by the world ~1 Hz to drive stand occupancy */
  tick(t) {
    if (!this.standOutReleased && t >= this.tTakeoff) {
      this.world.ops.get(this.origin).release(this.standOut, this.id);
      this.standOutReleased = true;
    }
    if (t >= this.tRoll - 60 && !this.groundIn) this.ensureGroundIn();
  }

  ensureGroundIn() {
    if (this.groundIn) return;
    const dOps = this.world.ops.get(this.dest);
    this.standIn = dOps.allocStand(this.id, this.rnd);
    this.groundIn = dOps.arrivalPath(this.arr.rollout, this.arrEnd, this.standIn, this.rnd);
    this.tParked = this.tRoll + this.groundIn.dur;
    this.tDone = this.tParked + this.turnaround;
  }

  phaseAt(t) {
    if (t < this.tPush) return PHASE.PARKED;
    if (t < this.tTakeoff) return PHASE.TAXI_OUT;
    if (t < this.tCruise) return PHASE.CLIMB;
    if (t < this.tArr) return PHASE.CRUISE;
    if (t < this.tRoll) return PHASE.APPROACH;
    return t < this.tParked ? PHASE.TAXI_IN : PHASE.ARRIVED;
  }

  sample(now, out) {
    const t = now / 1000;
    let air = true;
    if (t < this.tPush || (!this.groundOut && t < this.tTakeoff)) {
      this.standSample(this.origin, this.standOut, out); out.phase = PHASE.PARKED; air = false;
    } else if (t < this.tTakeoff) {
      this.groundOut.sample(t - this.tPush, out); air = false;
    } else if (t < this.tCruise) sampleArr(this.dep.s, t - this.tTakeoff, out);
    else if (t < this.tArr) sampleCruise(this.cruise, t - this.tCruise, out);
    else if (t < this.tRoll) sampleArr(this.arr.s, t - this.tArr, out);
    else {
      this.ensureGroundIn();
      air = false;
      if (t < this.tParked) this.groundIn.sample(t - this.tRoll, out);
      else { this.standSample(this.dest, this.standIn, out); out.phase = PHASE.ARRIVED; }
    }
    if (!air) { out.h = 0; out.pitch = 0; out.roll = 0; out.vs = 0; }
    const ph = out.phase;
    out.gnd = !air || ph === PHASE.TAKEOFF && out.h < 0.5 || (ph === PHASE.LANDING && out.h < 0.5);
    if (out.gnd) out.h = 0;
    // cached nearest-airport lookup: a full search per aircraft per frame was ~60% of the main thread
    const H = this.world.heights;
    out.altFt = H.toMslFtCached ? H.toMslFtCached(out.h, out.lat, out.lon, this._hc) : H.toMslFt(out.h, out.lat, out.lon);
    out.agl = out.h;
    out.groundH = 0;
    out.stale = false;
    out.phaseName = PHASE_NAMES[ph];
    out.phaseCode = ph;
    const powered = ph !== PHASE.PARKED && ph !== PHASE.ARRIVED;
    // per-aircraft object, rewritten in place (no allocation per sample)
    const L = this._lights;
    L.nav = true;
    L.beacon = powered;
    L.strobe = ph >= PHASE.TAKEOFF && ph <= PHASE.LANDING;
    L.landing = (ph === PHASE.TAKEOFF || ph === PHASE.INITIAL_CLIMB || ph === PHASE.FINAL || ph === PHASE.LANDING || ph === PHASE.APPROACH) || ((ph === PHASE.CLIMB || ph === PHASE.DESCENT) && out.h < 3000);
    L.taxi = ph === PHASE.TAXI_OUT || ph === PHASE.TAXI_IN || ph === PHASE.HOLDING;
    L.logo = out.h < 3500;
    out.lights = L;
    out.gear = GROUND.has(ph) || ph === PHASE.TAKEOFF || ph === PHASE.LANDING || ph === PHASE.FINAL || (ph === PHASE.INITIAL_CLIMB && out.h < 350) ? 1 : 0;
    out.phase = out.phaseName;
    return out;
  }

  standSample(ap, stand, out) {
    const [lat, lon] = fromLocal(ap.lat, ap.lon, stand.x, stand.y);
    out.lat = lat; out.lon = lon; out.hdg = stand.hdg; out.gs = 0; out.h = 0; out.vs = 0; out.pitch = 0; out.roll = 0;
    return out;
  }

  /** Points along the remaining route for the "planned route" line. */
  futurePath(now, n = 60) {
    const pts = [], o = {};
    const t0 = now / 1000, t1 = this.tRoll;
    if (t1 <= t0) return pts;
    for (let i = 0; i <= n; i++) {
      const t = t0 + ((t1 - t0) * i) / n;
      this.sample(t * 1000, o);
      pts.push([o.lon, o.lat, o.h]);
    }
    return pts;
  }
  pastPath(now, n = 80) {
    const pts = [], o = {};
    const t1 = now / 1000, t0 = Math.max(this.tPush, t1 - 3 * 3600);
    if (t1 <= t0) return pts;
    for (let i = 0; i <= n; i++) {
      const t = t0 + ((t1 - t0) * i) / n;
      this.sample(t * 1000, o);
      pts.push([o.lon, o.lat, o.h]);
    }
    return pts;
  }

  info(now) {
    const t = now / 1000;
    const total = this.tRoll - this.tTakeoff;
    return {
      progress: clamp((t - this.tTakeoff) / total, 0, 1),
      std: this.tTakeoff, sta: this.tRoll, depRwy: this.depEnd.ident, arrRwy: this.arrEnd.ident,
      standOut: this.standOut?.ref || "", standIn: this.standIn?.ref || "",
      distKm: dist(this.origin.lat, this.origin.lon, this.dest.lat, this.dest.lon) / 1000,
      cruiseFt: Math.round(this.cruise.hTop / FT / 100) * 100,
    };
  }
}

export { GROUND as GROUND_PHASES, KT };
