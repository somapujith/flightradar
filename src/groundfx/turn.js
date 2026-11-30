// One turnaround around a live aircraft parked on a stand. Times are seconds (Date.now()/1000).
// The schedule starts when the aircraft came to rest (tp); an aircraft first seen already parked
// gets a stable random point in its turnaround so the apron shows every phase at once.
//   chocks + cones -> jet bridge -> GPU -> belt loaders + baggage train -> catering -> fuel -> lavatory
// and back off in reverse order before the expected departure; the pushback tug arrives last and
// waits connected. A real pushback (detected from the live track) cuts whatever is still there,
// retracts the bridge and puts the tug, wing walkers and headset operator on the moving aircraft.
import { Frame, Path } from "./paths.js";
import { spotOf, ServiceVisit, FAR } from "./routes.js";
import { person, CONE, chocks, COLORS, LIVERY, vehicleDef, cateringRaised } from "./vehicles.js";


const D2R = Math.PI / 180;
const norm360 = a => ((a % 360) + 360) % 360;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const TUG_BAR = 7.2; // tug centre -> towbar head (nose gear)

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const mk = F => (a, c, rel, extra) => {
  const o = { x: F.px(a, c), y: F.py(a, c), h: F.h(rel) };
  if (extra) Object.assign(o, extra);
  return o;
};

/** expected turnaround length (s) by aircraft size */
export const turnLength = g => (g.big ? 75 : g.L < 33 ? 32 : 45) * 60;

export class Turn {
  /**
   * @param lv LiveAc (parked)   @param opt { tier, aRoad, facadeA, observed, t }
   */
  constructor(lv, stand, opt) {
    const g = lv.g, t = opt.t;
    this.lv = lv; this.g = g; this.stand = stand;
    this.standKey = stand ? `${Math.round(stand.x)}_${Math.round(stand.y)}` : "";
    this.id = `${lv.id}@${Math.round(t)}`;
    this.F = new Frame(lv.park.x, lv.park.y, lv.park.hdg);
    this.aRoad = opt.aRoad; this.facadeA = opt.facadeA;
    this.D = turnLength(g);
    const rnd = rng(hash(this.id));
    this.rnd = rnd;
    // first seen parked: somewhere in the turnaround (mostly in the busy part); in the small hours
    // most stands are quiet (parked overnight: chocks and cones only)
    const u = (hash(lv.id) % 1000) / 1000, quietP = opt.overnight ? 0.6 : 0.08;
    const phase = opt.observed ? 0 : u < quietP ? (1.7 + u) * this.D : (0.05 + 0.8 * ((u - quietP) / (1 - quietP))) * this.D;
    this.tp = t - phase;
    this.tStop = opt.observed ? t : -Infinity;
    this.tDock = opt.observed ? t + 6 : -Infinity;
    this.tUndock = Infinity;
    this.tPush = Infinity; this.tLeave = Infinity; // departure events (live)
    this.drift = { x: 0, y: 0, on: false };
    this.visits = [];
    this.items = []; // static batch: chocks, cones, crew, hoses (see system.js batches)
    this.batch = null; this.batchDirty = true;
    this.ended = false; this.tEnd = Infinity;
    this.plan(opt.tier);
  }

  // ---------------------------------------------------------------- schedule
  plan(tier) {
    const g = this.g, F = this.F, D = this.D, tp = this.tp, rnd = this.rnd, R = this.aRoad;
    const lv = n => Math.floor(rnd() * n);
    const liv = k => lv(LIVERY[k === "train" ? "tractor" : k === "belt2" ? "belt" : k]?.length || 1);
    const small = g.L < 22; // bizjets / turboprops: just fuel + GPU
    const add = (kind, arr, lea) => {
      const v = new ServiceVisit(`${this.id}${kind}`, kind, F, g, tp + arr, tp + lea, liv(kind), R);
      v.anchored = true; v.tr = this;
      this.visits.push(v);
      return v;
    };
    const full = tier >= 2;
    const gpu = add("gpu", 45, 0.86 * D);
    let belt = null, belt2 = null, train = null, cat = null, fuel = null, lav = null;
    if (!small) {
      belt = add("belt", 75, 0.84 * D);
      train = add("train", 95, 0.8 * D);
      if (full) belt2 = add("belt2", 115, 0.78 * D);
    }
    // fuel arrives before catering and leaves after it (the catering truck reverses out across
    // the fuel truck's exit)
    fuel = add("fuel", small ? 120 : 200, small ? 0.6 * D : 0.68 * D);
    if (!small && tier >= 1) cat = add("catering", 330, 0.6 * D);
    if (full && !small) lav = add("lav", 430, 0.45 * D);
    this.svc = { gpu, belt, belt2, train, cat, fuel, lav };
    // pushback tug: arrives last and waits connected
    this.tug = new LiveTug(this, tp + 0.88 * D, tp + 1.5 * D);
    this.visits.push(this.tug);

    // ---- static items (one batch primitive per turn)
    const it = (key, parts, a, c, rel, t0, t1, kind = "prop") => { const o = { key, parts, a, c, rel, t0, t1, kind, on: false }; this.items.push(o); return o; };
    const endP = Infinity;
    this.chockItems = [it("chN", chocks(0.5, 0.75), g.noseGearA, 0, 0, tp + 18, endP)];
    if (full) for (const m of [1, -1]) this.chockItems.push(it(`chM${m}`, chocks(0.75, 1.1), g.mainA, m * g.gearC, 0, tp + 28, endP));
    this.coneItems = [];
    const coneAt = [[g.noseA + 1.3, 0], [g.tipA - 0.6, g.tipC + 0.7], [g.tipA - 0.6, -(g.tipC + 0.7)], [g.tailA - 1.4, 0]];
    if (!small) coneAt.push([g.engA + 1.6, g.engC], [g.engA + 1.6, -g.engC]);
    for (const [a, c] of coneAt) this.coneItems.push(it(`cn${Math.round(a)}_${Math.round(c)}`, CONE, a, c, 0, tp + 40, endP));
    this.coneItems[0].t1 = this.tug.t0 - 20; // the nose cone makes way for the tug and its towbar
    // ground crew working with the vehicles
    this.crewItems = [];
    const crew = (key, a, c, rel, t0, t1, pose = 0) => {
      if (!full && key !== "agent") return;
      const vest = LIVERY.person[lv(3)];
      this.crewItems.push(it(key, person(vest, lv(7), pose), a, c, rel, t0, t1, "crew"));
    };
    crew("agent", g.noseGearA + 1.4, 2.1, -130, tp + 10, tp + 140);
    if (belt) crew("belt", g.holdA - 5.4, g.r + 6.4, -100, belt.tArrive + 6, belt.tLeave - 4);
    if (train) crew("cart", g.holdA - 13 + 6.2, spotOf("train", g).c - 1.9, 140, train.tArrive + 8, train.tLeave - 6);
    if (belt2) crew("belt2", g.aftA - 5.4, g.r + 6.4, -100, belt2.tArrive + 6, belt2.tLeave - 4);
    if (fuel) { const sp = spotOf("fuel", g); crew("fuel", sp.a - 6.2, sp.c - 2.1, -40, fuel.tArrive + 10, fuel.tLeave - 8); }
    if (gpu) { const sp = spotOf("gpu", g); crew("gpu", sp.a - 2.9, sp.c + 0.4, 160, gpu.tArrive + 6, gpu.tArrive + 95); }
    if (lav) { const sp = spotOf("lav", g); crew("lav", sp.a + 1.7, sp.c - 1.6, -60, lav.tArrive + 6, lav.tLeave - 5); }
    // parked service vehicles are drawn by the batch too (no draw calls of their own while they
    // stand still); they are animated only while driving / lifting
    this.vehItems = [];
    for (const v of this.visits) if (v instanceof ServiceVisit) this.bakeVisit(v, it);
    // hoses / cables (parts in turn-local coords, x = a forward, y = -c)
    this.hoseItems = [];
    if (fuel && full) {
      const sp = spotOf("fuel", g), x0 = sp.a - 4.2, y0 = -(sp.c - 1.3), z0 = 1.25;
      const aw = g.wingRootA - ((sp.c - 1.3) / g.tipC) * (g.wingRootA - g.tipA) - 1.4, zw = g.sillZ + 0.35 + 0.06 * (sp.c - g.r);
      this.hoseItems.push(it("hose", [tube(x0, y0, z0, aw, y0, zw, 0.07, COLORS.dark)], 0, 0, 0, fuel.tArrive + 14, fuel.tLeave - 9));
    }
    if (gpu && full) {
      const sp = spotOf("gpu", g);
      this.hoseItems.push(it("cable", [tube(sp.a - 0.8, -(sp.c + 1.0), 0.55, g.noseGearA + 1.4, 0.7, 1.35, 0.045, "#111214")], 0, 0, 0, gpu.tArrive + 12, gpu.tLeave - 8));
    }
  }

  /** batch items for a service vehicle at its parked pose (+ its trailers) over its dwell window */
  bakeVisit(v, it) {
    const F = this.F, o = {};
    const lifting = v.liftH > 0;
    const t0 = v.tArrive + (lifting ? 38.5 : 0.5), t1 = v.tLeave - (lifting ? 42.5 : 0.5);
    if (!(t1 > t0 + 5)) return;
    v.bake = { t0, t1, items: [] };
    const rel = (x, y, h) => ({ a: (x - F.x) * F.fx + (y - F.y) * F.fy, c: (x - F.x) * F.rx + (y - F.y) * F.ry, r: h - F.hdg });
    v.path.at(v.tArrive - v.t0 + 0.2, o);
    const s0 = o.s;
    const body = vehicleDef(v.body, v.livery, 0);
    const parts = lifting ? cateringRaised(body, v.liftH) : body.groups.flat();
    const p0 = rel(o.x, o.y, o.h);
    v.bake.items.push(it(`vb${v.kind}`, parts, p0.a, p0.c, p0.r, t0, t1, "veh"));
    for (let i = 1; i <= v.trailers; i++) {
      const si = s0 - v.gap * i;
      if (si < 0.5) break;
      v.path.atS(si, o);
      const q = rel(o.x, o.y, o.h);
      v.bake.items.push(it(`vb${v.kind}${i}`, vehicleDef("cart", (v.livery + i) % 3, 0).groups.flat(), q.a, q.c, q.r, t0, t1, "veh"));
    }
    this.vehItems.push(...v.bake.items);
  }

  /** frame-relative pose with the current drift applied */
  wpose(a, c, rel, out) {
    const F = this.F;
    out.x = F.px(a, c) + this.drift.x; out.y = F.py(a, c) + this.drift.y; out.h = F.h(rel);
    return out;
  }

  // ---------------------------------------------------------------- live events
  /** the aircraft starts pushing back at t */
  onPush(t) {
    if (this.tPush < Infinity) return;
    this.tPush = t;
    this.cutAll(t);
    this.tUndock = Math.min(this.tUndock, t);
    this.tug.attach(t);
    const g = this.g, lvAc = this.lv, rnd = this.rnd;
    this.walkers = [
      new LiveWalker(`${this.id}ww1`, "person", this, () => [g.tipA + 1.0, g.tipC + 1.6], 180, LIVERY.person.length * rnd() | 0, t),
      new LiveWalker(`${this.id}ww2`, "person", this, () => [g.tipA + 1.0, -(g.tipC + 1.6)], 180, LIVERY.person.length * rnd() | 0, t),
      new LiveWalker(`${this.id}hs`, "headset", this, () => [g.noseA + 1.2, -2.6], 180, 0, t),
    ];
    this.visits.push(...this.walkers);
    void lvAc;
  }

  /** pushback finished: tug disconnects and drives off, crew walk back to the stand */
  onPushEnd(t) {
    if (this.tPushEnd) return;
    this.tPushEnd = t;
    this.tug.detach(t);
    for (const w of this.walkers || []) w.release(t);
    this.close(t);
  }

  /** the aircraft drives off the stand / disappears: everything leaves */
  onLeave(t) {
    if (this.tLeave < Infinity) return;
    this.tLeave = t;
    this.cutAll(t);
    this.tUndock = Math.min(this.tUndock, t);
    if (this.tPush === Infinity) this.tug.abandon(t);
    if (this.walkers && !this.tPushEnd) for (const w of this.walkers) w.release(t);
    this.close(t);
  }

  cutAll(t) {
    // reverse order of arrival, a couple of seconds apart
    const svc = this.visits.filter(v => v instanceof ServiceVisit && v.tLeave > t).sort((a, b) => b.tArrive - a.tArrive);
    svc.forEach((v, i) => {
      v.cut(t + 1.5 + i * 2.5);
      if (v.bake) { v.bake.t1 = Math.min(v.bake.t1, v.tLeave - (v.liftH > 0 ? 42.5 : 0.5)); for (const o of v.bake.items) o.t1 = v.bake.t1; }
    });
    for (const list of [this.chockItems, this.coneItems, this.crewItems, this.hoseItems]) for (const o of list) if (o.t1 > t) o.t1 = t;
    this.batchDirty = true;
  }

  close(t) {
    let te = t + 20;
    for (const v of this.visits) if (Number.isFinite(v.t1)) te = Math.max(te, v.t1);
    this.tEnd = te;
  }
}

/** a thin straight tube (box) between two points, in batch-local coords */
function tube(x0, y0, z0, x1, y1, z1, w, color) {
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0, hl = Math.hypot(dx, dy);
  const len = Math.hypot(hl, dz);
  return ["b", (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, len, w, w, color, Math.atan2(dz, hl) / D2R, Math.atan2(dy, dx) / D2R];
}

/** Pushback tug: drives in and waits connected at the nose; pushes with the live aircraft;
 *  disconnects and leaves. If no pushback comes it leaves on its own after a long wait. */
export class LiveTug {
  constructor(tr, tConn, tQuiet) {
    const g = tr.g, F = tr.F, R = tr.aRoad;
    this.tr = tr; this.id = `${tr.id}tug`; this.kind = "tug"; this.body = "tug"; this.trailers = 0;
    this.livery = Math.floor(tr.rnd() * LIVERY.tug.length);
    this.keys = [`${this.id}:0`];
    // keep the tug clear of the terminal facade when the nose is close to it
    this.aT = Math.min(g.noseGearA + TUG_BAR, Number.isFinite(tr.facadeA) ? tr.facadeA - 3.4 : Infinity);
    this.bar = this.aT - g.noseGearA;
    const P = mk(F), aT = this.aT;
    this.pre = new Path([P(R, FAR, -90), P(R, 14, -90, { ease: 3, v: 5 }), P(aT + 1.6, 2.4, -160, { v: 2 }), P(aT, 0, 180, { ease: 1, v: 0.8 })]);
    this.tConn = tConn;
    this.t0 = tConn - this.pre.dur;
    this.t1 = Infinity;
    this.mode = "sched"; // sched | attached | post
    this.tQuiet = tQuiet;
    this.anchored = true;
    // no pushback for a long time: leave (and come back attached if it does push later)
    this.quietPost = new Path([P(aT, 0, 180), P(aT + 7, 6, 120, { dir: -1, v: 1.3 }), P(R, 16, 90, { v: 3 }), P(R, FAR, 90, { ease: 2, v: 6 })]);
  }

  attach(t) { this.mode = "attached"; this.tAttach = t; this.t1 = Infinity; this.t0 = Math.min(this.t0, t); }

  detach(t) {
    const tr = this.tr, lv = tr.lv, g = tr.g, aT = this.aT * lv.s;
    const Fd = new Frame(lv.x, lv.y, lv.hdg);
    const F = tr.F, R = tr.aRoad;
    // the vacated stand lies on this side of the disconnect frame
    const sx = F.x - Fd.x, sy = F.y - Fd.y;
    const m = sx * Fd.rx + sy * Fd.ry >= 0 ? 1 : -1;
    const D = (a, c, rel, ex) => ({ x: Fd.px(a, c * m), y: Fd.py(a, c * m), h: Fd.h(rel * m), ...ex });
    const S = mk(F);
    this.post = new Path([D(aT, 0, 180), D(aT + 9, 5, 120, { dir: -1, v: 1.3 }), S(g.noseGearA - 6, 3, 0, { v: 4 }), S(R - 3, 4, 20, { ease: 3, v: 4 }),
      S(R, 20, 90, { ease: 3, v: 5 }), S(R, FAR, 90, { ease: 2, v: 6 })]);
    this.mode = "post"; this.tPost = t; this.t1 = t + this.post.dur;
    this.anchored = false;
  }

  abandon(t) {
    if (this.mode !== "sched") return;
    if (t < this.t0) { this.t1 = this.t0 - 1; return; } // never came
    this.mode = "quiet"; this.tPost = Math.max(t, this.tConn); this.t1 = this.tPost + this.quietPost.dur;
  }

  /** pose at time t -> out; returns truthy when visible */
  pose(t, out, fx) {
    const tr = this.tr;
    if (this.mode === "attached") {
      // the tug pivots about the towbar head on the nose gear and steers into the turn
      const lv = tr.lv, g = tr.g, s = lv.s, h = lv.hdg * D2R;
      const rate = lv.push?.rate || 0;
      const yaw = clamp(-rate * 7, -32, 32);
      const gx = lv.x + Math.sin(h) * g.noseGearA * s, gy = lv.y + Math.cos(h) * g.noseGearA * s;
      const th = (lv.hdg + yaw) * D2R, b = this.bar;
      out.x = gx + Math.sin(th) * b; out.y = gy + Math.cos(th) * b; out.h = norm360(lv.hdg + yaw + 180);
      out.moving = lv.gs > 0.2; out.s = 0; out.drift = false;
      return true;
    }
    if (this.mode === "post") { this.post.at(t - this.tPost, out); out.drift = false; return this.post; }
    if (this.mode === "quiet" && t >= this.tPost) { this.quietPost.at(t - this.tPost, out); out.drift = true; return this.quietPost; }
    if (this.mode === "sched" && t >= this.tQuiet) {
      // waited long enough: drive off (it comes back attached if the aircraft pushes later)
      this.mode = "quiet"; this.tPost = this.tQuiet; this.t1 = this.tPost + this.quietPost.dur;
      return this.pose(t, out, fx);
    }
    if (t < this.t0) return null;
    if (t < this.tConn) { this.pre.at(t - this.t0, out); out.drift = true; return this.pre; }
    tr.wpose(this.aT, 0, 180, out); out.moving = false; out.s = 0; out.drift = false;
    return true;
  }
}

/** crew member walking with the pushing aircraft (wing walkers, headset operator), then back */
export class LiveWalker {
  constructor(id, body, tr, at, rel, livery, t) {
    this.id = id; this.kind = body === "headset" ? "headset" : "walker"; this.body = body; this.tr = tr; this.at = at; this.rel = rel;
    this.livery = livery; this.trailers = 0; this.keys = [`${id}:0`];
    this.t0 = t; this.t1 = Infinity; this.path = null;
  }

  release(t) {
    const tr = this.tr, lv = tr.lv, [a, c] = this.at();
    const F = new Frame(lv.x, lv.y, lv.hdg), S = mk(tr.F);
    const start = { x: F.px(a * lv.s, c * lv.s), y: F.py(a * lv.s, c * lv.s), h: F.h(this.rel) };
    // walk back toward the stand / service road on the right, then off
    const end = S(tr.aRoad - 3, 6 + (this.id.charCodeAt(this.id.length - 1) % 3) * 2.5, 0, { v: 1.4 });
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, h: Math.atan2(end.x - start.x, end.y - start.y) / D2R, v: 1.4 };
    this.path = new Path([start, mid, end], 1.4);
    this.tRel = t + 4; // a few seconds standing clear first
    this.t1 = this.tRel + this.path.dur;
  }

  pose(t, out) {
    const lv = this.tr.lv;
    if (this.path) {
      if (t < this.tRel) { this.path.at(0, out); out.moving = false; out.drift = false; return true; }
      this.path.at(t - this.tRel, out); out.drift = false; return true;
    }
    const [a, c] = this.at(), F = this.tr._wf || (this.tr._wf = new Frame(0, 0, 0));
    F.set(lv.x, lv.y, lv.hdg);
    out.x = F.px(a * lv.s, c * lv.s); out.y = F.py(a * lv.s, c * lv.s);
    // facing the direction they walk (backwards with the aircraft), or the aircraft when stopped
    out.h = norm360(lv.hdg + this.rel); out.moving = lv.gs > 0.2; out.s = 0; out.drift = false;
    return true;
  }
}

/** marshaller at the head of a stand guiding an arriving aircraft in (lit wands at night) */
export class Marshaller {
  constructor(id, stand, g, facadeA) {
    this.id = id; this.kind = "marshaller"; this.body = "marshaller"; this.livery = 0; this.trailers = 0;
    this.keys = [`${id}:0`];
    const F = new Frame(stand.x, stand.y, stand.hdg);
    // stand point = nose-wheel stop: stand a few metres ahead of where the nose will stop
    let a = (g.noseA - g.noseGearA) + 9;
    if (Number.isFinite(facadeA)) a = Math.min(a, facadeA - 2.5); // facadeA: from the stand point
    this.x = F.px(Math.max(a, 6), 0); this.y = F.py(Math.max(a, 6), 0); this.h = F.h(180);
    this.t0 = -Infinity; this.t1 = Infinity;
  }
  pose(t, out) { out.x = this.x; out.y = this.y; out.h = this.h; out.moving = false; out.s = 0; out.drift = false; return true; }
}

export { clamp };

/** follow-me car leading a taxiing aircraft (it drives ahead of the nose, steering along its own
 *  track), then speeding off ahead once the aircraft lines up with its stand */
export class FollowMe {
  constructor(id, lv, t) {
    this.id = id; this.kind = "car"; this.body = "car"; this.livery = 0; this.trailers = 0;
    this.keys = [`${id}:0`];
    this.lead = (lv.g?.noseA || 18) + 26;
    const h = lv.hdg * D2R;
    this.x = lv.x + Math.sin(h) * this.lead; this.y = lv.y + Math.cos(h) * this.lead; this.h = lv.hdg;
    this.v = lv.gs; this.t0 = t; this.t1 = Infinity; this.path = null; this.lt = t;
  }

  step(lv, t) {
    if (this.path) return;
    const dt = clamp(t - this.lt, 0, 0.2); this.lt = t;
    if (dt <= 0) return;
    const h = lv.hdg * D2R, tx = lv.x + Math.sin(h) * this.lead, ty = lv.y + Math.cos(h) * this.lead;
    const k = 1 - Math.exp(-dt * 1.6);
    const nx = this.x + (tx - this.x) * k, ny = this.y + (ty - this.y) * k;
    const dx = nx - this.x, dy = ny - this.y, d = Math.hypot(dx, dy);
    if (d / dt > 0.4) this.h = norm360(this.h + clamp((((Math.atan2(dx, dy) / D2R - this.h) % 360) + 540) % 360 - 180, -40 * dt, 40 * dt));
    this.v = d / dt;
    this.x = nx; this.y = ny;
  }

  /** speed off straight ahead and disappear */
  peel(t) {
    if (this.path) return;
    const h = this.h * D2R, fx = Math.sin(h), fy = Math.cos(h);
    const p = (d, v) => ({ x: this.x + fx * d, y: this.y + fy * d, h: this.h, v });
    this.path = new Path([p(0), p(25, 7), p(140, 13)]);
    this.tRel = t; this.t1 = t + this.path.dur;
  }

  pose(t, out) {
    if (this.path) { this.path.at(t - this.tRel, out); out.drift = false; return this.path; }
    out.x = this.x; out.y = this.y; out.h = this.h; out.moving = this.v > 0.3; out.s = 0; out.drift = false;
    return true;
  }
}
