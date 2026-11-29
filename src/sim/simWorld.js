// Global traffic simulator + boosted operations at the airport the user is looking at.
import { dist, mulberry32, hashStr, pick } from "../core/geo.js";
import { SIM_AIRLINES, AIRLINE_IATA } from "../data/aircraftTypes.js";
import { OpsRegistry } from "./airportOps.js";
import { SimFlight } from "./simFlight.js";

const SHORT = ["A20N", "A320", "A321", "A21N", "B738", "B38M", "A319", "B739", "BCS3", "E195"];
const REGIONAL = ["E75L", "CRJ9", "AT76", "DH8D", "E190"];
const MEDIUM = ["A21N", "B38M", "A321", "B752", "A333", "B763", "B788"];
const LONG = ["B77W", "B789", "A359", "A35K", "B78X", "A333", "A339", "B772", "B788"];
const HEAVY = ["A388", "B748", "B744"];

export class SimWorld {
  constructor(airports, heights, layoutStore) {
    this.airports = airports;
    this.heights = heights;
    this.layoutStore = layoutStore;
    this.ops = new OpsRegistry(layoutStore);
    this.flights = new Map();
    this.globalEnabled = false;
    this.target = 1200;
    this.focus = null;
    this.focusEnabled = false;
    this.seq = 1;
    this.rnd = mulberry32(Date.now() & 0xffffffff);
    this.lastTick = 0;
    this.lastFocusCheck = 0;
    this.spawnBudgetMs = 5;
    this._ver = 0; // bumped on every flights add/delete (countGlobal memo)
    this._cgVer = -1; this._cg = 0;
  }

  setGlobal(on, count) { this.globalEnabled = on; if (count) this.target = count; if (!on) this.clear(f => !f.boosted || !this.focusEnabled); }
  setFocusAirport(ap) { this.focus = ap && ap.runways.length ? ap : null; }
  setFocusEnabled(on) { this.focusEnabled = on; if (!on) this.clear(f => f.boosted && !this.globalEnabled); }
  clear(pred = () => true) {
    for (const f of [...this.flights.values()]) if (pred(f)) this.remove(f);
  }
  remove(f) {
    this.ops.get(f.origin).release(f.standOut, f.id);
    if (f.standIn) this.ops.get(f.dest).release(f.standIn, f.id);
    this.flights.delete(f.id); this._ver++;
  }

  onLayout(icao, layout) {
    const ap = this.airports.get(icao);
    if (!ap) return;
    const ops = this.ops.peek(icao);
    if (!ops || !ops.setLayout(layout)) return;
    // re-plan aircraft still parked at that airport so they use the real stands & taxiways
    const now = Date.now() / 1000;
    for (const f of [...this.flights.values()]) {
      if (f.origin === ap && now < f.tPush - 5) {
        const spec = { ...f.spec, stand: null, takeoffAt: f.tTakeoff, landAt: null, notBefore: now };
        this.flights.delete(f.id); this._ver++;
        this.add(spec);
      } else if (f.dest === ap && f.groundIn && now >= f.tParked) {
        f.standIn = ops.allocStand(f.id, f.rnd); // move parked arrivals onto real stands
      } else if (f.dest === ap && f.groundIn && now < f.tRoll - 5) {
        // still airborne: re-route the taxi-in on the new layout when it gets close
        f.groundIn = null; f.standIn = null; f.tParked = Infinity; f.tDone = Infinity;
      } else if (f.dest === ap && f.standIn && now < f.tParked) {
        ops.occupied.set(f.standIn, f.id); // keep its (old-layout) stand reserved while it taxis in
      }
    }
  }

  // ---------------------------------------------------------------- spawning
  airlineFor(ap, rnd) {
    const list = SIM_AIRLINES[ap.country];
    if (list && rnd() < 0.82) return pick(rnd, list);
    const all = Object.values(SIM_AIRLINES).flat();
    return pick(rnd, all);
  }

  typeFor(d, rnd) {
    if (d < 700 && rnd() < 0.45) return pick(rnd, REGIONAL);
    if (d < 2800) return pick(rnd, SHORT);
    if (d < 5000) return pick(rnd, rnd() < 0.6 ? SHORT.slice(0, 4).concat(MEDIUM) : MEDIUM);
    if (d > 7000 && rnd() < 0.12) return pick(rnd, HEAVY);
    return pick(rnd, LONG);
  }

  randomAirport(rnd, nearAp, minD, maxD) {
    for (let i = 0; i < 60; i++) {
      const ap = rnd() < 0.72 ? pick(rnd, this.airports.large) : pick(rnd, this.airports.medium);
      if (!ap || !ap.runways.length || ap.mainRunway.lenM < 1800) continue;
      if (!nearAp) return ap;
      const d = dist(nearAp.lat, nearAp.lon, ap.lat, ap.lon);
      if (d >= minD && d <= maxD) return ap;
    }
    return null;
  }

  makeSpec(origin, dest, extra) {
    const rnd = mulberry32(hashStr(`${origin.icao}${dest.icao}${this.seq}${Date.now()}`));
    const al = this.airlineFor(origin, rnd);
    const n = 10 + Math.floor(rnd() * 2980);
    const d = dist(origin.lat, origin.lon, dest.lat, dest.lon) / 1000;
    return {
      id: `sim${this.seq++}`, rnd, origin, dest, al,
      cs: `${al}${n}`, fl: `${AIRLINE_IATA[al] || al.slice(0, 2)}${n}`,
      type: this.typeFor(d, rnd), reg: regFor(origin.country, rnd),
      sq: String(1000 + Math.floor(rnd() * 6777)).replace(/[89]/g, "4"),
      ...extra,
    };
  }

  add(spec) {
    const f = new SimFlight(this, spec);
    if (!f.ok) { if (f.standOut) this.ops.get(f.origin).release(f.standOut, f.id); return null; }
    f.spec = spec;
    this.flights.set(f.id, f); this._ver++;
    return f;
  }

  spawnGlobal() {
    const rnd = this.rnd;
    const origin = this.randomAirport(rnd);
    if (!origin) return;
    const dest = this.randomAirport(rnd, origin, 350000, 9500000);
    if (!dest) return;
    const spec = this.makeSpec(origin, dest, {});
    // scatter flights across their life so the world starts "mid-day"
    const d = dist(origin.lat, origin.lon, dest.lat, dest.lon);
    const durGuess = d / 220 + 1500;
    spec.takeoffAt = Date.now() / 1000 - durGuess * (rnd() * 1.15 - 0.05) + 600 * rnd();
    this.add(spec);
  }

  spawnFocusArrival(ap, inSeconds) {
    const origin = this.randomAirport(this.rnd, ap, 400000, 3000000);
    if (!origin) return;
    // never closer than 5 min to touchdown, so arrivals don't pop up on short final
    this.add(this.makeSpec(origin, ap, { boosted: true, landAt: Date.now() / 1000 + Math.max(300, inSeconds), turnaround: 1800 + this.rnd() * 3600 }));
  }

  spawnFocusDeparture(ap, inSeconds) {
    const dest = this.randomAirport(this.rnd, ap, 400000, 6000000);
    if (!dest) return;
    const now = Date.now() / 1000;
    // notBefore: it appears parked at its stand, never mid-taxi
    this.add(this.makeSpec(ap, dest, { boosted: true, takeoffAt: now + inSeconds, notBefore: now }));
  }

  // ------------------------------------------------------------------ update
  update(now) {
    const t0 = performance.now();
    if (this.globalEnabled) {
      while (this.countGlobal() < this.target && performance.now() - t0 < this.spawnBudgetMs) this.spawnGlobal();
    }
    if (this.focusEnabled && this.focus && now - this.lastFocusCheck > 2500) {
      this.lastFocusCheck = now;
      this.boostFocus(now / 1000);
    }
    if (now - this.lastTick > 1000) {
      this.lastTick = now;
      const t = now / 1000;
      for (const f of [...this.flights.values()]) {
        f.tick(t);
        if (t > f.tDone) this.recycle(f);
        else if (f.boosted && !this.globalEnabled && this.focus && f.origin !== this.focus && f.dest !== this.focus) this.remove(f);
      }
    }
  }

  /** number of non-boosted flights; memoized on a mutation counter (update() asks every frame) */
  countGlobal() {
    if (this._cgVer === this._ver) return this._cg;
    let n = 0; for (const f of this.flights.values()) if (!f.boosted) n++;
    this._cgVer = this._ver; this._cg = n;
    return n;
  }

  boostFocus(t) {
    const ap = this.focus;
    let arr = 0, dep = 0, parked = 0, total = 0;
    for (const f of this.flights.values()) {
      if (f.boosted && (f.origin === ap || f.dest === ap)) total++;
      // count every inbound / queued flight: slot spacing can push them beyond any fixed window,
      // and not counting those made the boost spawn without bound on a busy single runway
      if (f.dest === ap && f.tRoll > t) arr++;
      if (f.origin === ap && f.tTakeoff > t && f.tPush < t + 1800) dep++;
      if (f.origin === ap && f.tPush > t) parked++;
    }
    if (total > 180) return;
    const size = ap.size === 3 ? 1 : 0.5;
    const nStands = this.ops.get(ap).stands.length;
    if (arr < 7 * size) this.spawnFocusArrival(ap, 60 + this.rnd() * 1600);
    if (dep < 7 * size) this.spawnFocusDeparture(ap, 240 + this.rnd() * 1500);
    if (parked < Math.min(nStands * 0.55, 45)) this.spawnFocusDeparture(ap, 1800 + this.rnd() * 5400);
  }

  recycle(f) {
    // the aircraft turns around: new flight from its current stand
    const origin = f.dest;
    const stand = f.standIn;
    this.ops.get(origin).release(stand, f.id);
    this.flights.delete(f.id); this._ver++;
    if (f.boosted && !this.globalEnabled && origin !== this.focus) return;
    if (!f.boosted && this.countGlobal() > this.target) return;
    const dest = this.randomAirport(this.rnd, origin, 350000, 9000000);
    if (!dest) return;
    const ops = this.ops.get(origin);
    const keep = stand && stand.layout === ops.layout && !stand.remote ? stand : null;
    const now = Date.now() / 1000;
    const spec = this.makeSpec(origin, dest, { boosted: f.boosted, stand: keep, takeoffAt: now + 900 + this.rnd() * 1800, notBefore: now });
    spec.type = f.type; spec.reg = f.meta.reg;
    this.add(spec);
  }

  *aircraft() { yield* this.flights.values(); }
  /** per-frame iteration without generator allocations (every value is a drawable aircraft) */
  aircraftValues() { return this.flights.values(); }
  get(id) { return this.flights.get(id); }
  get count() { return this.flights.size; }

  /** departures / arrivals board for an airport */
  board(ap, now) {
    const t = now / 1000, dep = [], arr = [];
    for (const f of this.flights.values()) {
      if (f.origin === ap && f.tTakeoff > t - 900) dep.push(f);
      if (f.dest === ap && f.tRoll > t - 1200) arr.push(f);
    }
    dep.sort((a, b) => a.tTakeoff - b.tTakeoff);
    arr.sort((a, b) => a.tRoll - b.tRoll);
    return { dep: dep.slice(0, 40), arr: arr.slice(0, 40) };
  }
}

const REG = { US: () => "N", GB: () => "G-", DE: () => "D-", FR: () => "F-", NL: () => "PH-", IE: () => "EI-", AE: () => "A6-", QA: () => "A7-", SG: () => "9V-", JP: () => "JA", CN: () => "B-", IN: () => "VT-", AU: () => "VH-", CA: () => "C-", ES: () => "EC-", IT: () => "I-", CH: () => "HB-", TR: () => "TC-", BR: () => "PR-" };
function regFor(country, rnd) {
  const p = (REG[country] || (() => "N"))();
  const L = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  if (p === "N") return `N${100 + Math.floor(rnd() * 899)}${L[Math.floor(rnd() * L.length)]}${L[Math.floor(rnd() * L.length)]}`;
  if (p === "JA") return `JA${100 + Math.floor(rnd() * 899)}${L[Math.floor(rnd() * L.length)]}`;
  return p + Array.from({ length: p.length > 2 ? 3 : 4 }, () => L[Math.floor(rnd() * L.length)]).join("");
}
