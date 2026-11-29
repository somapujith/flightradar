// Turnaround choreography: which vehicles serve a parked aircraft, when, and along which route.
// Routes are designed in the aircraft frame (a forward, c right; see paths.js) on the right-hand
// side and mirrored for the left (m = -1). Every visit is a pure function of time.
import { Path, Frame } from "./paths.js";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const FAR = 110;

/** aircraft geometry from fleet.json metadata (model frame: x fwd, y left) */
export function geomOf(meta, cat) {
  if (!meta?.lights) return null;
  const li = meta.lights, L = +meta.length, span = +meta.span;
  if (!(L > 1) || !(span > 1) || !Number.isFinite(+meta.groundOffset)) return null;
  const r = Math.max(1.1, li.beaconTop?.[2] ?? L * 0.055);
  const noseA = (li.tail?.[0] ?? -L / 2) + L;
  const noseGearA = li.taxi?.[0] ?? noseA - 0.12 * L;
  const wingRootA = (li.navL?.[0] ?? -L * 0.12) + span * 0.25;
  const g = {
    cat, L, span, r, noseA, noseGearA, wingRootA,
    doorA: noseA - 0.15 * L,
    doorZ: clamp(meta.groundOffset - 0.35 * r, 1.2, 6.5),
    holdA: (noseGearA + wingRootA) / 2,
    tipA: li.navL?.[0] ?? -L * 0.12,
    tipC: span / 2,
    // fuel truck outboard of the engine (~16 % of span out), baggage train outboard of the truck
    fuelC: Math.max(r + 7.6, 0.16 * span + 4),
  };
  g.trainC = g.fuelC + 3.6;
  return g;
}

/** pose helper with mirroring */
function mk(F, m) {
  return (a, c, rel, extra) => {
    const o = { x: F.px(a, c * m), y: F.py(a, c * m), h: F.h(rel * m) };
    if (extra) Object.assign(o, extra);
    return o;
  };
}

/** Build the steps for a service vehicle parked from tArrive for `dwell` seconds. */
function serviceSteps(kind, F, g, m, dwell) {
  const P = mk(F, m), roadA = g.noseA + 14, r = g.r;
  switch (kind) {
    case "fuel": {
      const a = Math.max(g.wingRootA + 6.5, g.holdA - 1), c = g.fuelC;
      return [P(roadA, FAR, -90), P(roadA, c + 16, -90, { ease: 3, v: 7 }), P(a, c, 180, { ease: 1, v: 4.5 }), { wait: dwell },
        P(a + 13, c - 3, 90, { dir: -1, v: 1.8 }), P(roadA, c + 22, 90, { v: 5 }), P(roadA, FAR + 5, 90, { ease: 2, v: 7 })];
    }
    case "catering": {
      const a = g.doorA, c = r + 0.45 + 4.4;
      return [P(roadA, FAR, -90), P(roadA, c + 18, -90, { ease: 3, v: 7 }), P(a, c + 7, -90, { v: 4.5 }), P(a, c, -90, { ease: 1, v: 1.1 }), { wait: dwell },
        P(a, c + 8, -90, { dir: -1, v: 1.4 }), P(a - 8, c + 17, 0, { dir: -1, v: 2.4 }), P(roadA, c + 26, 90, { v: 5 }), P(roadA, FAR + 5, 90, { ease: 2, v: 7 })];
    }
    case "belt": {
      const a = g.holdA - 2.15, c = r + 4.0;
      return [P(roadA, FAR, -90), P(roadA, c + 20, -90, { ease: 3, v: 6 }), P(a - 3.5, c + 6.06, -60, { v: 4 }), P(a, c, -60, { ease: 1, v: 1.1 }), { wait: dwell },
        P(a - 3.5, c + 6.06, -60, { dir: -1, v: 1.4 }), P(a - 9, c + 14, 20, { dir: -1, v: 2.4 }), P(roadA, c + 24, 90, { v: 5 }), P(roadA, FAR + 5, 90, { ease: 2, v: 6 })];
    }
    case "train": {
      const a = g.holdA - 9.5, c = g.trainC;
      return [P(roadA, FAR + 10, -90), P(roadA, c + 18, -90, { ease: 3, v: 6 }), P(a + 14, c, 180, { v: 4 }), P(a, c, 180, { ease: 1, v: 2.2 }), { wait: dwell },
        P(a - 12, c + 9, 90, { ease: 2, v: 3.5 }), P(a - 2, c + 19, 0, { ease: 3, v: 4 }), P(roadA, c + 30, 90, { ease: 3, v: 5 }), P(roadA, FAR + 15, 90, { ease: 3, v: 6 })];
    }
    case "bus": {
      const a = g.doorA - 4, c = r + 7.5;
      return [P(roadA, FAR + 5, -90), P(roadA, c + 20, -90, { ease: 3, v: 7 }), P(a + 16, c, 180, { v: 5 }), P(a, c, 180, { ease: 1, v: 2.8 }), { wait: dwell },
        P(a - 14, c + 10, 90, { ease: 2, v: 3.5 }), P(a - 2, c + 22, 0, { ease: 3, v: 4.5 }), P(roadA, c + 34, 90, { ease: 3, v: 6 }), P(roadA, FAR + 10, 90, { ease: 3, v: 8 })];
    }
  }
  return null;
}

/** seconds (path-relative) at which the reverse (pushback) part of a ground path ends */
export function pushEndOf(gp) {
  let k = -1;
  for (let i = 0; i < gp.n; i++) if (gp.rev[i]) k = i;
  if (k < 0) return 0;
  const T = gp.tIn || gp.t; // GroundPath stores vertex arrival times as tIn (or t in older builds)
  return T ? T[k] : 0;
}

const TRAILERS = { train: 3 };
const BODY_KIND = { fuel: "fuel", catering: "catering", belt: "belt", train: "tractor", bus: "bus" };

/** A scheduled service visit (vehicle drives in, parks from tArrive to tLeave, drives out). */
export class ServiceVisit {
  constructor(id, kind, F, g, m, tArrive, tLeave, livery) {
    this.id = id; this.kind = kind; this.body = BODY_KIND[kind]; this.livery = livery;
    const steps = serviceSteps(kind, F, g, m, Math.max(1, tLeave - tArrive));
    this.path = new Path(steps);
    const wi = steps.findIndex(s => s.wait != null);
    // the wait segment follows the (poses before it - 1) legs
    let poses = 0;
    for (let i = 0; i < wi; i++) if (steps[i].wait == null) poses++;
    const segWait = poses - 1;
    this.t0 = tArrive - this.path.segStart(segWait);
    this.tArrive = tArrive; this.tLeave = tLeave;
    this.t1 = this.t0 + this.path.dur;
    this.trailers = TRAILERS[kind] || 0;
    this.gap = 4.0;
    this.liftH = kind === "catering" ? Math.max(0.3, g.doorZ - 1.42) : 0;
    this.keys = [];
    for (let i = 0; i <= this.trailers; i++) this.keys.push(`${id}:${i}`);
  }
  /** lift fraction for the catering body */
  lift(t) {
    if (!this.liftH) return 0;
    const up = clamp((t - this.tArrive - 8) / 30, 0, 1), dn = clamp((this.tLeave - 12 - t) / 30, 0, 1);
    const k = Math.min(up, dn);
    return this.liftH * k * k * (3 - 2 * k);
  }
}

/** Pushback tug: drives in, waits at the nose, connects, pushes (attached), disconnects, leaves. */
export class TugVisit {
  constructor(id, f, F, g, livery, scratch) {
    this.id = id; this.kind = "tug"; this.body = "tug"; this.livery = livery; this.trailers = 0;
    this.keys = [`${id}:0`];
    this.f = f;
    this.aTug = g.noseGearA + 0.25 + 3.2;
    const gp = f.groundOut;
    // end of the reverse (pushback) part of the departure ground path
    const tPushEnd = pushEndOf(gp);
    this.tAttach0 = f.tPush - 18;
    this.tAttach1 = f.tPush + tPushEnd + 5;
    const P = mk(F, 1), roadA = g.noseA + 14, aT = this.aTug;
    this.pre = new Path([P(roadA + 4, FAR, -90), P(roadA + 4, 22, -90, { ease: 3, v: 6 }), P(aT + 22, 0, 180, { v: 4 }), P(aT + 9, 0, 180, { ease: 1, v: 2.5 }),
      { wait: 140 }, P(aT, 0, 180, { ease: 0, v: 0.7 })]);
    this.pre0 = this.tAttach0 - this.pre.dur;
    // disconnect frame: aircraft pose at the end of the push
    gp.sample(tPushEnd + 5, scratch);
    const Fd = new Frame(scratch.x, scratch.y, scratch.hdg);
    const sx = F.x - Fd.x, sy = F.y - Fd.y;
    const m = (sx * Fd.rx + sy * Fd.ry) >= 0 ? 1 : -1; // the vacated stand is on this side
    const D = mk(Fd, m), S = mk(F, 1);
    this.post = new Path([D(aT, 0, 180), D(aT + 10, -5, 90, { dir: -1, v: 1.3 }), S(-4, 0, 0, { v: 4 }), S(roadA, 0, 0, { ease: 3, v: 5 }),
      S(roadA + 7, 22, 90, { ease: 3, v: 5 }), S(roadA + 7, FAR, 90, { ease: 2, v: 6 })]);
    this.t0 = this.pre0;
    this.t1 = this.tAttach1 + this.post.dur;
    this.F = F;
  }
}

/** Follow-me car leading an arriving aircraft along its taxi-in path, then peeling off. */
export class FollowMeVisit {
  constructor(id, f, F, g, rnd, scratch) {
    this.id = id; this.kind = "car"; this.body = "car"; this.livery = 0; this.trailers = 0;
    this.keys = [`${id}:0`];
    this.f = f;
    this.lead = 9;
    const gi = f.groundIn;
    this.tLead0 = Math.max(f.tRoll + 25, f.tParked - 170);
    this.tPeel = f.tParked - 24;
    gi.sample(this.tPeel - f.tRoll + this.lead, scratch);
    const m = rnd() < 0.5 ? 1 : -1;
    const P = mk(F, m), roadA = g.noseA + 14;
    const start = { x: scratch.x, y: scratch.y, h: scratch.hdg };
    this.post = new Path([start, P(roadA - 2, 16, 70, { v: 5 }), P(roadA + 2, 34, 90, { ease: 3, v: 7 }), P(roadA + 2, FAR + 20, 90, { ease: 2, v: 9 })]);
    this.t0 = this.tLead0;
    this.t1 = this.tPeel + this.post.dur;
  }
}

/** A crew member standing at a fixed spot in the aircraft frame for a time window. */
export class StaticVisit {
  constructor(id, kind, F, a, c, rel, t0, t1, livery) {
    this.id = id; this.kind = kind; this.body = kind; this.livery = livery; this.trailers = 0;
    this.keys = [`${id}:0`];
    this.x = F.px(a, c); this.y = F.py(a, c); this.h = F.h(rel);
    this.t0 = t0; this.t1 = t1;
  }
}

/** Wing walker escorting a wingtip during pushback (m = +1 right / -1 left wing). */
export class WingWalkerVisit {
  constructor(id, f, g, m, livery) {
    this.id = id; this.kind = "person"; this.body = "person"; this.livery = livery; this.trailers = 0;
    this.keys = [`${id}:0`];
    this.f = f;
    this.a = g.tipA + 1.5; this.c = m * (g.tipC + 1.7);
    this.tEndPush = f.tPush + pushEndOf(f.groundOut) + 3;
    this.t0 = f.tPush - 70;
    this.t1 = this.tEndPush + 50;
  }
}

/** Marshaller in front of the stand guiding an arriving aircraft in (lit wands). */
export class MarshallerVisit {
  constructor(id, f, F, g) {
    this.id = id; this.kind = "marshaller"; this.body = "marshaller"; this.livery = 0; this.trailers = 0;
    this.keys = [`${id}:0`];
    this.x = F.px(g.noseA + 13, 0); this.y = F.py(g.noseA + 13, 0); this.h = F.h(180);
    this.t0 = f.tParked - 110; this.t1 = f.tParked + 20;
  }
}
