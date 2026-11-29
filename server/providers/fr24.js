// FlightRadar24 provider (unofficial feed via the `flightradarapi` SDK).
// The live feed caps every request at ~1500 aircraft, so the world is covered by an
// adaptive quadtree of bounding boxes: saturated tiles split, quiet siblings merge.
import frPkg from "flightradarapi";
import { config } from "../config.js";

const { FlightRadar24API } = frPkg;
const SATURATED = 1400;

export class FR24Provider {
  constructor(store, focus) {
    this.store = store;
    this.focus = focus; // () => [{lat, lon, r}]
    this.api = new FlightRadar24API({ timeout: 15000 });
    this.api.setFlightTrackerConfig(null, { vehicles: 0, maxage: 900, limit: 1500 });
    this.status = { name: "FlightRadar24", ok: false, lastOk: 0, lastErr: "", count: 0, tiles: 0, sweepMs: 0, gapMs: 0 };
    this.tiles = [];
    for (let la = 90; la > -90; la -= 60) for (let lo = -180; lo < 180; lo += 60) {
      this.tiles.push({ key: `r${this.tiles.length}`, n: la, s: la - 60, w: lo, e: lo + 60, count: 0 });
    }
    this.sweeps = 0;
    this.detailsCache = new Map();
    this.nextSlot = 0;      // shared request throttle (sweep + focus)
    this.cooldownUntil = 0; // set after HTTP 429
    this.backoff = 0;
    this.gap = config.fr24.minGapMs; // adaptive spacing (AIMD on HTTP 429)
  }

  /** Waits for a request slot; keeps the feed polite and avoids HTTP 429. */
  async slot() {
    for (;;) {
      const now = Date.now();
      const at = Math.max(this.nextSlot, this.cooldownUntil);
      if (at <= now) { this.nextSlot = now + this.gap; return; }
      await new Promise(r => setTimeout(r, at - now));
    }
  }

  async feed(bounds) {
    await this.slot();
    try {
      const flights = await this.api.getFlights(null, bounds);
      this.backoff = 0;
      this.gap = Math.max(config.fr24.minGapMs, this.gap * 0.97);
      return flights;
    } catch (e) {
      if (/429|403|Cloudflare/i.test(e.message)) {
        this.backoff = Math.min(300000, this.backoff ? this.backoff * 2 : 20000);
        this.gap = Math.min(6000, this.gap * 1.5);
        this.cooldownUntil = Date.now() + this.backoff;
        console.warn(`[fr24] rate limited, cooling down ${this.backoff / 1000}s (request spacing now ${Math.round(this.gap)} ms)`);
      }
      throw e;
    }
  }

  async start() {
    if (config.fr24.user && config.fr24.password) {
      try { await this.api.login(config.fr24.user, config.fr24.password); console.log("[fr24] logged in"); }
      catch (e) { console.warn("[fr24] login failed:", e.message); }
    }
    this.loopSweep();
    this.loopFocus();
  }

  bounds(t) { return `${t.n.toFixed(3)},${t.s.toFixed(3)},${t.w.toFixed(3)},${t.e.toFixed(3)}`; }

  ingest(flights) {
    const now = Date.now();
    let n = 0;
    for (const f of flights) {
      const t = (f.time || 0) * 1000;
      if (!t || now - t > 600000) continue;
      this.store.upsert({
        src: "fr24", fr24Id: f.id, hex: f.icao24bit || "",
        lat: f.latitude, lon: f.longitude, alt: f.altitude, gs: f.groundSpeed, trk: f.heading,
        vs: f.verticalSpeed, gnd: f.onGround === 1 || f.onGround === true, t: Math.min(t, now),
        cs: f.callsign && f.callsign !== "N/A" ? f.callsign : "", fl: f.number && f.number !== "N/A" ? f.number : "",
        type: f.aircraftCode && f.aircraftCode !== "N/A" ? f.aircraftCode : "",
        reg: f.registration && f.registration !== "N/A" ? f.registration : "",
        from: f.originAirportIata && f.originAirportIata !== "N/A" ? f.originAirportIata : "",
        to: f.destinationAirportIata && f.destinationAirportIata !== "N/A" ? f.destinationAirportIata : "",
        al: f.airlineIcao && f.airlineIcao !== "N/A" ? f.airlineIcao : "",
        sq: f.squawk && f.squawk !== "N/A" ? f.squawk : "",
      });
      n++;
    }
    return n;
  }

  async fetchTile(t) {
    const flights = await this.feed(this.bounds(t));
    t.count = flights.length;
    t.empty = flights.length === 0 ? (t.empty || 0) + 1 : 0;
    this.ingest(flights);
    return flights.length;
  }

  async loopSweep() {
    for (;;) {
      const start = Date.now();
      let ok = 0, fail = 0, lastErr = "";
      // empty tiles (open ocean, poles) are only re-checked every 5th sweep
      const queue = this.tiles.filter(t => !t.empty || (this.sweeps + t.key.length) % 5 === 0);
      const worker = async () => {
        while (queue.length) {
          const t = queue.shift();
          try { await this.fetchTile(t); ok++; } catch (e) { fail++; lastErr = e.message; }
        }
      };
      await Promise.all(Array.from({ length: config.fr24.concurrency }, worker));
      this.adaptTiles();
      this.sweeps++;
      this.status.ok = ok > 0 && fail < ok;
      if (ok) this.status.lastOk = Date.now();
      this.status.lastErr = fail ? lastErr : "";
      this.status.tiles = this.tiles.length;
      this.status.sweepMs = Date.now() - start;
      this.status.gapMs = Math.round(this.gap);
      this.status.count = this.tiles.reduce((s, t) => s + t.count, 0);
      if (fail) console.warn(`[fr24] sweep: ${ok} ok / ${fail} failed (${lastErr})`);
      const wait = Math.max(2000, config.fr24.sweepSeconds * 1000 - (Date.now() - start));
      await new Promise(r => setTimeout(r, wait));
    }
  }

  adaptTiles() {
    const next = [];
    for (const t of this.tiles) {
      if (t.count >= SATURATED && t.n - t.s > 1.5) {
        const mLa = (t.n + t.s) / 2, mLo = (t.w + t.e) / 2;
        next.push(
          { key: t.key + "0", n: t.n, s: mLa, w: t.w, e: mLo, count: SATURATED / 4 },
          { key: t.key + "1", n: t.n, s: mLa, w: mLo, e: t.e, count: SATURATED / 4 },
          { key: t.key + "2", n: mLa, s: t.s, w: t.w, e: mLo, count: SATURATED / 4 },
          { key: t.key + "3", n: mLa, s: t.s, w: mLo, e: t.e, count: SATURATED / 4 },
        );
      } else next.push(t);
    }
    // merge 4 quiet siblings back into their parent every few sweeps
    if (this.sweeps % 6 === 5) {
      const groups = new Map();
      for (const t of next) if (t.key.length > 2) {
        const p = t.key.slice(0, -1);
        if (!groups.has(p)) groups.set(p, []);
        groups.get(p).push(t);
      }
      for (const [p, kids] of groups) {
        if (kids.length !== 4 || kids.reduce((s, k) => s + k.count, 0) > 700) continue;
        for (const k of kids) next.splice(next.indexOf(k), 1);
        next.push({ key: p, n: Math.max(...kids.map(k => k.n)), s: Math.min(...kids.map(k => k.s)), w: Math.min(...kids.map(k => k.w)), e: Math.max(...kids.map(k => k.e)), count: 700 });
      }
    }
    this.tiles = next;
  }

  async loopFocus() {
    for (;;) {
      await new Promise(r => setTimeout(r, config.fr24.focusSeconds * 1000));
      for (const f of this.focus().slice(0, 2)) {
        const rDeg = Math.min(6, Math.max(0.3, f.r / 111));
        const t = { n: Math.min(89, f.lat + rDeg), s: Math.max(-89, f.lat - rDeg), w: Math.max(-180, f.lon - rDeg * 1.6), e: Math.min(180, f.lon + rDeg * 1.6) };
        try { this.ingest(await this.feed(this.bounds(t))); } catch { /* sweep reports errors */ }
      }
    }
  }

  async details(fr24Id) {
    const hit = this.detailsCache.get(fr24Id);
    if (hit && Date.now() - hit.t < 30000) return hit.v;
    const d = await this.api.getFlightDetails({ id: fr24Id });
    const ap = x => x && {
      iata: x.code?.iata || "", icao: x.code?.icao || "", name: x.name || "",
      city: x.position?.region?.city || "", country: x.position?.country?.name || "",
      lat: x.position?.latitude, lon: x.position?.longitude, tz: x.timezone?.abbr || "",
    };
    const img = d?.aircraft?.images;
    const v = {
      flight: d?.identification?.number?.default || "",
      callsign: d?.identification?.callsign || "",
      status: d?.status?.text || "",
      live: !!d?.status?.live,
      airline: d?.airline?.name || "",
      airlineIata: d?.airline?.code?.iata || "", airlineIcao: d?.airline?.code?.icao || "",
      model: d?.aircraft?.model?.text || "", modelCode: d?.aircraft?.model?.code || "",
      reg: d?.aircraft?.registration || "",
      image: img?.medium?.[0]?.src || img?.large?.[0]?.src || img?.thumbnails?.[0]?.src || "",
      imageCredit: img?.medium?.[0]?.copyright || "",
      origin: ap(d?.airport?.origin), destination: ap(d?.airport?.destination),
      time: {
        schedDep: d?.time?.scheduled?.departure, schedArr: d?.time?.scheduled?.arrival,
        realDep: d?.time?.real?.departure, realArr: d?.time?.real?.arrival,
        estDep: d?.time?.estimated?.departure, estArr: d?.time?.estimated?.arrival,
      },
      trail: (d?.trail || []).map(p => [p.lat, p.lng, p.alt, p.ts, p.spd, p.hd]).reverse(),
    };
    this.detailsCache.set(fr24Id, { t: Date.now(), v });
    if (this.detailsCache.size > 500) this.detailsCache.delete(this.detailsCache.keys().next().value);
    return v;
  }

  async airportBoard(code) {
    const d = await this.api.getAirportDetails(code, 60);
    const sch = d?.airport?.pluginData?.schedule || {};
    const row = (x, dir) => {
      const f = x.flight || {};
      const other = dir === "arr" ? f.airport?.origin : f.airport?.destination;
      return {
        flight: f.identification?.number?.default || f.identification?.callsign || "",
        callsign: f.identification?.callsign || "",
        airline: f.airline?.name || "",
        other: other?.code?.iata || other?.code?.icao || "", otherName: other?.position?.region?.city || other?.name || "",
        sched: dir === "arr" ? f.time?.scheduled?.arrival : f.time?.scheduled?.departure,
        est: dir === "arr" ? (f.time?.estimated?.arrival || f.time?.real?.arrival) : (f.time?.estimated?.departure || f.time?.real?.departure),
        status: f.status?.text || "", color: f.status?.generic?.status?.color || "",
        type: f.aircraft?.model?.code || "", reg: f.aircraft?.registration || "",
      };
    };
    return {
      name: d?.airport?.pluginData?.details?.name || "",
      arrivals: (sch.arrivals?.data || []).map(x => row(x, "arr")),
      departures: (sch.departures?.data || []).map(x => row(x, "dep")),
    };
  }
}
