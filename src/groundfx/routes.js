// Turnaround choreography: where each ground vehicle parks around an aircraft, and the route it
// drives there and back. Routes are designed in the aircraft frame (a = metres forward of the
// aircraft origin, c = metres to the right; see paths.js) and always use the right-hand side: the
// passenger doors / jet bridge are on the left. Vehicles come from a staging area along the
// head-of-stand service road (a line `aRoad` just ahead of the nose, between the aircraft and the
// terminal) and reach the aft positions through the corridor outboard of the right wingtip.
// Every visit is a pure function of time.
import { Path } from "./paths.js";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const FAR = 150; // staging area: this far along the service road to the right

/** aircraft geometry from fleet metadata (model frame: x fwd, y left; metres) */
export function geomOf(meta, cat) {
  if (!meta?.lights) return null;
  const li = meta.lights, L = +meta.length, span = +meta.span;
  if (!(L > 1) || !(span > 1) || !Number.isFinite(+meta.groundOffset)) return null;
  const r = Math.max(1.1, li.beaconTop?.[2] ?? L * 0.055);
  const tailA = li.tail?.[0] ?? -L / 2;
  const noseA = tailA + L;
  const noseGearA = li.taxi?.[0] ?? noseA - 0.12 * L;
  const tipA = li.navL?.[0] ?? -L * 0.12;
  const wingRootA = tipA + span * 0.25;
  const big = L > 50;
  const g = {
    cat, L, span, r, noseA, noseGearA, wingRootA, tailA, tipA,
    tipC: span / 2,
    doorA: noseA - 0.15 * L,
    // door sill: a little below the fuselage centre line (model origin height = groundOffset)
    doorZ: clamp(+meta.groundOffset - 0.35 * r, 1.2, 6.5),
    sillZ: clamp(+meta.groundOffset - 0.7 * r, 0.9, 4.5), // cargo door sill
    holdA: (noseGearA + wingRootA) / 2,
    aftA: tipA - (big ? 4 : 2.5), // aft cargo door, behind the wing trailing edge
    mainA: noseGearA - (big ? 0.42 : 0.36) * L, // main landing gear
    gearC: 0.1 * span,
    // fuel truck well outboard of the engine, just ahead of the wing leading edge; the baggage
    // train outboard of the truck
    fuelC: Math.max(r + 10.6, 0.16 * span + 7),
    engC: (big ? 0.155 : 0.16) * span,
    big,
  };
  /** wing leading edge (a) at c metres out */
  g.leA = c => g.wingRootA - (Math.abs(c) / g.tipC) * (g.wingRootA - g.tipA);
  g.engA = g.leA(g.engC) + (big ? 4 : 2.5);
  g.fuelA = g.leA(g.fuelC - 1.25) + 5.6;
  g.trainC = g.fuelC + 3.8;
  g.lavA = tailA + (big ? 0.12 : 0.1) * L;
  g.corrC = g.tipC + 9; // corridor outboard of the right wingtip
  return g;
}

/** default head-of-stand road (no terminal facade ahead) */
export const roadOf = g => g.noseA + 14;

/** pose helper: frame-relative (a, c, rel) -> world pose */
function mk(F) {
  return (a, c, rel, extra) => {
    const o = { x: F.px(a, c), y: F.py(a, c), h: F.h(rel) };
    if (extra) Object.assign(o, extra);
    return o;
  };
}

/** parked pose (frame-relative) of each service kind; `lift` = height the body / platform rises to */
export function spotOf(kind, g) {
  const r = g.r;
  switch (kind) {
    case "gpu": return { a: g.noseGearA + 3.2, c: -(r + 2.5), rel: 180 }; // left of the nose, under the bridge
    case "belt": return { a: g.holdA - 2.15, c: r + 4.0, rel: -60 };
    case "belt2": return { a: g.aftA - 2.15, c: r + 4.0, rel: -60 };
    case "train": return { a: g.holdA - 13, c: g.trainC, rel: 180 };
    case "catering": return { a: g.doorA, c: r + 0.45 + 4.4, rel: -90 };
    case "fuel": return { a: g.fuelA, c: g.fuelC, rel: 180 };
    case "lav": return { a: g.lavA, c: r + 0.5 + 2.8, rel: 90 };
  }
  return null;
}

/** Steps for a service vehicle parked from tArrive for `dwell` seconds (right-hand side). */
function serviceSteps(kind, F, g, dwell, aRoad) {
  const P = mk(F), sp = spotOf(kind, g);
  if (!sp) return null;
  const { a, c } = sp, R = aRoad, K = g.corrC;
  switch (kind) {
    case "gpu":
      // crosses in front of the nose to the left side, three-point turn out
      return [P(R, FAR, -90), P(R, 4, -90, { ease: 3, v: 6 }), P(a, c, 180, { ease: 1, v: 1.5 }), { wait: dwell },
        P(R - 1, c - 4.5, 90, { dir: -1, v: 1.3 }), P(R, 8, 90, { v: 3.5 }), P(R, FAR + 5, 90, { ease: 2, v: 6 })];
    case "fuel":
      return [P(R, FAR, -90), P(R, c + 16, -90, { ease: 3, v: 7 }), P(a, c, 180, { ease: 1, v: 4.5 }), { wait: dwell },
        P(a + 13, c - 3, 90, { dir: -1, v: 1.8 }), P(R, c + 22, 90, { v: 5 }), P(R, FAR + 5, 90, { ease: 2, v: 7 })];
    case "catering":
      return [P(R, FAR, -90), P(R, c + 18, -90, { ease: 3, v: 7 }), P(a, c + 7, -90, { v: 4.5 }), P(a, c, -90, { ease: 1, v: 1.1 }), { wait: dwell },
        P(a, c + 6, -90, { dir: -1, v: 1.4 }), P(a - 5, c + 15, 0, { dir: -1, v: 2 }), P(R, c + 26, 90, { v: 5 }), P(R, FAR + 5, 90, { ease: 2, v: 7 })];
    case "belt":
      return [P(R, FAR, -90), P(R, c + 20, -90, { ease: 3, v: 6 }), P(a - 3.5, c + 6.06, -60, { v: 4 }), P(a, c, -60, { ease: 1, v: 1.1 }), { wait: dwell },
        P(a - 3.5, c + 6.06, -60, { dir: -1, v: 1.4 }), P(a - 9, c + 14, 20, { dir: -1, v: 2.4 }), P(R, c + 24, 90, { v: 5 }), P(R, FAR + 5, 90, { ease: 2, v: 6 })];
    case "train":
      return [P(R, FAR + 10, -90), P(R, c + 18, -90, { ease: 3, v: 6 }), P(a + 14, c, 180, { v: 4 }), P(a, c, 180, { ease: 1, v: 2.2 }), { wait: dwell },
        P(a - 12, c + 9, 90, { ease: 2, v: 3.5 }), P(a - 2, c + 19, 0, { ease: 3, v: 4 }), P(R, c + 30, 90, { ease: 3, v: 5 }), P(R, FAR + 15, 90, { ease: 3, v: 6 })];
    // aft positions: down the corridor outboard of the right wingtip, then in from behind the wing
    case "belt2":
      return [P(R, FAR, -90), P(R, K + 6, -90, { ease: 3, v: 6 }), P(R - 10, K, 180, { v: 4 }), P(g.tipA - 8, K, 180, { ease: 3, v: 5 }),
        P(a - 8, c + 9, -120, { v: 3 }), P(a - 3.5, c + 6.06, -60, { v: 2.5 }), P(a, c, -60, { ease: 1, v: 1.1 }), { wait: dwell },
        P(a - 3.5, c + 6.06, -60, { dir: -1, v: 1.4 }), P(a - 9, c + 12, -10, { dir: -1, v: 2 }), P(g.tipA - 8, K, 0, { v: 3.5 }), P(R - 10, K, 0, { ease: 3, v: 5 }),
        P(R, K + 8, 90, { v: 4 }), P(R, FAR + 5, 90, { ease: 2, v: 6 })];
    case "lav":
      // backs up to the aft service panel: drives past it, then reverses in
      return [P(R, FAR, -90), P(R, K + 6, -90, { ease: 3, v: 6 }), P(R - 10, K, 180, { v: 4 }), P(g.tipA - 8, K, 180, { ease: 3, v: 5 }),
        P(a - 5, c + 9, -150, { v: 3 }), P(a - 1, c + 6, 120, { dir: -1, v: 1.4 }), P(a, c, 90, { ease: 1, dir: -1, v: 1 }), { wait: dwell },
        P(a + 1.5, c + 9, 40, { v: 2.5 }), P(g.tipA - 8, K, 0, { v: 3.5 }), P(R - 10, K, 0, { ease: 3, v: 5 }),
        P(R, K + 8, 90, { v: 4 }), P(R, FAR + 5, 90, { ease: 2, v: 6 })];
  }
  return null;
}

const TRAILERS = { train: 3 };
const BODY_KIND = { fuel: "fuel", catering: "catering", belt: "belt", belt2: "belt", train: "tractor", gpu: "gpu", lav: "lav" };

/** A scheduled service visit (vehicle drives in, parks from tArrive to tLeave, drives out). */
export class ServiceVisit {
  constructor(id, kind, F, g, tArrive, tLeave, livery, aRoad) {
    this.id = id; this.kind = kind; this.body = BODY_KIND[kind]; this.livery = livery;
    this.F = F; this.g = g; this.aRoad = aRoad;
    this.trailers = TRAILERS[kind] || 0;
    this.gap = 4.0;
    this.liftH = kind === "catering" ? Math.max(0.3, g.doorZ - 1.42) : 0;
    this.keys = [];
    for (let i = 0; i <= this.trailers; i++) this.keys.push(`${id}:${i}`);
    this.build(tArrive, tLeave);
  }

  build(tArrive, tLeave) {
    const steps = serviceSteps(this.kind, this.F, this.g, Math.max(1, tLeave - tArrive), this.aRoad);
    this.path = new Path(steps);
    const wi = steps.findIndex(s => s.wait != null);
    let poses = 0;
    for (let i = 0; i < wi; i++) if (steps[i].wait == null) poses++;
    this.t0 = tArrive - this.path.segStart(poses - 1);
    this.tArrive = tArrive; this.tLeave = tLeave;
    this.t1 = this.t0 + this.path.dur;
  }

  /** leave as soon as possible from time t (the aircraft is about to move): the arrival part of the
   *  route is unchanged, so the vehicle never jumps */
  cut(t) {
    if (t >= this.tLeave) return false;
    const tl = Math.max(t, this.tArrive + 2);
    if (tl >= this.tLeave) return false;
    this.build(this.tArrive, tl);
    return true;
  }

  /** catering body lift (m) */
  lift(t) {
    if (!this.liftH) return 0;
    const up = clamp((t - this.tArrive - 8) / 30, 0, 1), dn = clamp((this.tLeave - 12 - t) / 30, 0, 1);
    const k = Math.min(up, dn);
    return this.liftH * k * k * (3 - 2 * k);
  }
}
