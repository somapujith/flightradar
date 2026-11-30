// FlightRadar24 provider (unofficial feed via the `flightradarapi` SDK).
//
// Measured behaviour of the public feed (data-cloud.flightradar24.com, Cloudflare):
//  - every request is capped at 1500 aircraft (the `limit` parameter can't raise it)
//  - per-IP request budget is small: bursts at 1 req/s get HTTP 429 after ~3-5
//    requests; ~1 request / 6-10 s is sustainable. 429s carry `retry-after: 0` and
//    Cloudflare lets requests through again at roughly the allowed rate.
//  - the SDK's getFlights() silently re-requests up to 4x when a box is empty (it
//    compares against the *global* full_count), so open-ocean tiles cost 5 requests.
//    We therefore call the feed endpoint directly: exactly one request per tile.
//
// Strategy: the world is cut into ~20-30 boxes by a k-d partition over all aircraft
// we know about (balanced to ~TILE_CAP aircraft each, so each box fits under the
// cap with headroom and no request is wasted on empty ocean). Boxes are fetched
// stalest-first through one adaptive pacer; boxes that come back saturated are split
// immediately; the whole partition is re-planned every 15 min and cached on disk so
// restarts don't need a discovery burst. Focus boxes (what users look at) jump the
// queue but are budgeted so they can't starve the global sweep.
import fs from "node:fs";
import path from "node:path";
import frPkg from "flightradarapi";
import Core from "flightradarapi/FlightRadarAPI/core.js";
import { config } from "../config.js";
import { Pacer } from "../pacer.js";
import { adsbSeen } from "../store.js";
import { pollingIdle, KEEP_WARM_SWEEP_SECONDS } from "../activity.js";

const { FlightRadar24API } = frPkg;
const SAT = 1480; // a response this large is (probably) truncated at the 1500 cap
const TILE_FILE = path.resolve("data/cache/fr24-tiles.json");
const REPLAN_MS = 15 * 60000;
const D2R = Math.PI / 180;

// Bootstrap partition (n, s, w, e), derived from a real ~8k aircraft snapshot (15 UTC).
// Only used on first start; afterwards tiles are re-planned from live data.
const SEED = [
  [10.1, -90, -180, -79.2], [27.8, 10.1, -180, -94.3], [25.1, 10.1, -94.3, -79.2], [27.8, 25.1, -94.3, -81.5], [27.8, 25.1, -81.5, -79.2],
  [37.1, 27.8, -180, -94.3], [37.1, 27.8, -94.3, -79.2], [47.4, 37.1, -180, -79.2], [90, 47.4, -180, -79.2], [-23.4, -90, -79.2, 25],
  [-11.7, -23.4, -79.2, 25], [25.3, -11.7, -79.2, -63.6], [25.3, -11.7, -63.6, 25], [51.5, 25.3, -79.2, -0.7], [51.5, 25.3, -0.7, 25],
  [57.3, 51.5, -79.2, 25], [90, 57.3, -79.2, 25], [8.8, -90, 25, 101.2], [26.2, 8.8, 25, 75.5], [26.2, 8.8, 75.5, 101.2],
  [8.8, -90, 101.2, 180], [26.2, 8.8, 101.2, 113.3], [26.2, 8.8, 113.3, 180], [40, 26.2, 25, 49.5], [40, 26.2, 49.5, 104.5],
  [47.5, 40, 25, 104.5], [90, 47.5, 25, 104.5], [35.8, 26.2, 104.5, 117], [35.8, 26.2, 117, 180], [90, 35.8, 104.5, 180],
].map(([n, s, w, e]) => ({ n, s, w, e }));

const inBox = (t, la, lo) => la <= t.n && la >= t.s && lo >= t.w && lo <= t.e;
const widthKm = t => (t.e - t.w) * 111.2 * Math.cos(((t.n + t.s) / 2) * D2R);
const heightKm = t => (t.n - t.s) * 111.2;

/** k-d partition of weighted points into boxes holding <= cap each */
export function partition(points, cap, box = { n: 90, s: -90, w: -180, e: 180 }, depth = 0) {
  const total = points.reduce((s, p) => s + p[2], 0);
  if (total <= cap || depth > 14 || (box.n - box.s < 0.6 && box.e - box.w < 0.6)) return [box];
  const byLon = widthKm(box) >= heightKm(box) && box.e - box.w >= 0.6 || box.n - box.s < 0.6;
  const ax = byLon ? 1 : 0;
  points.sort((a, b) => a[ax] - b[ax]);
  let acc = 0, i = 0;
  while (i < points.length && acc + points[i][2] <= total / 2) acc += points[i++][2];
  const lo = byLon ? box.w : box.s, hi = byLon ? box.e : box.n;
  // cut between neighbours, rounded, and never closer than 15% to an edge
  let cut = i > 0 && i < points.length ? (points[i - 1][ax] + points[i][ax]) / 2 : (lo + hi) / 2;
  cut = Math.round(Math.min(hi - (hi - lo) * 0.15, Math.max(lo + (hi - lo) * 0.15, cut)) * 10) / 10;
  const a = points.filter(p => p[ax] < cut), b = points.filter(p => p[ax] >= cut);
  const boxA = byLon ? { ...box, e: cut } : { ...box, n: cut };
  const boxB = byLon ? { ...box, w: cut } : { ...box, s: cut };
  return [...partition(a, cap, boxA, depth + 1), ...partition(b, cap, boxB, depth + 1)];
}

const na = v => (v === undefined || v === null || v === "N/A" ? "" : String(v));

export class FR24Provider {
  constructor(store, focus) {
    this.store = store;
    this.focus = focus; // () => [{lat, lon, r}]
    this.api = new FlightRadar24API({ timeout: 15000 });
    this.params = { faa: 1, satellite: 1, mlat: 1, flarm: 1, adsb: 1, gnd: 1, air: 1, vehicles: 0, estimated: 1, maxage: 900, gliders: 1, stats: 0, limit: 1500 };
    this.pacer = new Pacer("fr24", { minGap: config.fr24.minGapMs, maxGap: config.fr24.maxGapMs, startGap: config.fr24.startGapMs, maxCooldown: 180000 });
    this.detailPacer = new Pacer("fr24-details", { minGap: 700, maxGap: 15000, maxCooldown: 120000 });
    // health: ok | idle | backoff | error; degraded = no good answer for ADSB_TAKEOVER_SECONDS (ADS-B takes over)
    this.status = { name: "FlightRadar24", ok: false, health: "idle", state: "starting", degraded: false, lastOk: 0, lastOkAgoS: null, lastErr: "", lastErrAt: 0, nextTryInS: 0, count: 0, aircraft: 0, tiles: 0, coverage: 0, oldestTileS: 0, sweepMs: 0, gapMs: 0, requests: {} };
    this.tiles = this.loadTiles() || SEED.map(t => this.mkTile(t));
    this.plannedAt = 0;
    this.lastFocus = 0;
    this.fullCount = 0;
    this.startedAt = 0;
    this.wantAt = 0; // last time a feed request was queued (FR24 wanted data)
    this.errStreak = 0; // consecutive failures other than rate limits
    this.emptyStreak = 0; // consecutive empty answers for areas known to have traffic
    this.lastErrKind = ""; // limit | error | empty
  }

  mkTile(b, from) {
    return { n: b.n, s: b.s, w: b.w, e: b.e, count: from?.count ?? 0, last: from?.last ?? 0, sat: false, suspect: 0 };
  }

  loadTiles() {
    try {
      const j = JSON.parse(fs.readFileSync(TILE_FILE, "utf8"));
      if (Array.isArray(j) && j.length >= 4) { console.log(`[fr24] ${j.length} tiles from cache`); return j.map(t => this.mkTile(t, { count: t.count })); }
    } catch { /* first start */ }
    return null;
  }

  saveTiles() {
    try {
      fs.mkdirSync(path.dirname(TILE_FILE), { recursive: true });
      fs.writeFileSync(TILE_FILE, JSON.stringify(this.tiles.map(({ n, s, w, e, count }) => ({ n, s, w, e, count }))));
    } catch { /* cache is optional */ }
  }

  static isLimit(e) { return /\b429\b|Cloudflare|\b403\b/i.test(e?.message || ""); }

  /**
   * one raw feed request (no SDK retry fan-out). expect: aircraft we know in that box; an empty
   * answer for a busy box is not counted as a success (stale backend / soft block).
   */
  async feed(b, prio, expect = 0) {
    this.wantAt = Date.now();
    await this.pacer.take(prio);
    const params = { ...this.params, bounds: `${b.n.toFixed(3)},${b.s.toFixed(3)},${b.w.toFixed(3)},${b.e.toFixed(3)}` };
    if (this.api.isLoggedIn()) params.enc = this.api.__client.getCookie("_frPl");
    try {
      const { content } = await this.api.__client.request(Core.realTimeFlightTrackerDataUrl, { params, headers: Core.jsonHeaders, timeout: 15000 });
      this.pacer.ok();
      this.errStreak = 0;
      if (content?.full_count) this.fullCount = content.full_count;
      const out = [];
      for (const k in content || {}) if (k[0] >= "0" && k[0] <= "9" && Array.isArray(content[k])) out.push([k, content[k]]);
      if (out.length || expect <= 40) { this.emptyStreak = 0; this.status.lastOk = Date.now(); this.status.lastErr = ""; }
      else if (++this.emptyStreak >= 3) this.markErr(`empty answers for busy areas (x${this.emptyStreak}): stale backend or soft block`, "empty");
      return out;
    } catch (e) {
      if (FR24Provider.isLimit(e)) {
        const cool = this.pacer.limited(0);
        const code = /\b403\b|Cloudflare/i.test(e.message) && !/\b429\b/.test(e.message) ? 403 : 429;
        if (this.pacer.streak === 1 || this.pacer.streak % 5 === 0) console.warn(`[fr24] ${code === 403 ? "blocked" : "rate limited"} (HTTP ${code}, x${this.pacer.streak}), pausing ${Math.round(cool / 1000)}s, spacing now ${Math.round(this.pacer.gap)} ms`);
        e.message = `${code === 403 ? "blocked" : "rate limited"} (HTTP ${code}), retrying in ${Math.round(cool / 1000)} s`;
        this.markErr(e.message, "limit");
      } else {
        // timeouts / network / other HTTP errors: back off too once they repeat (5 s doubling to 2 min, jittered)
        this.pacer.error();
        this.errStreak++;
        const ms = this.errStreak >= 2 ? this.pacer.jitter(Math.min(120000, 5000 * 2 ** (this.errStreak - 2))) : 0;
        if (ms) this.pacer.pause(ms);
        const what = e.name === "TimeoutError" || /timed out/i.test(e.message) ? "timeout" : String(e.message || e).slice(0, 160);
        this.markErr(`${what}${ms ? ` (x${this.errStreak}, retrying in ${Math.round(ms / 1000)} s)` : ""}`, "error");
        if (this.errStreak === 1 || this.errStreak % 10 === 0) console.warn(`[fr24] ${this.status.lastErr}`);
      }
      throw e;
    }
  }

  markErr(msg, kind) {
    this.status.lastErr = msg;
    this.status.lastErrAt = Date.now();
    this.lastErrKind = kind;
  }

  /**
   * FR24 wanted data but got no good answer for ADSB_TAKEOVER_SECONDS (429/403 storm, timeouts,
   * soft block): the community ADS-B sources take over (coverAge() reports every area as stale).
   * Not degraded while FR24 simply has nothing due (idle keep-warm).
   */
  degraded(now = Date.now()) {
    const okAt = this.status.lastOk || this.startedAt;
    return !!okAt && this.wantAt > okAt && now - okAt > config.adsb.takeoverSeconds * 1000;
  }

  /** for the community sweep: "down" while degraded, else "up" */
  availability(now = Date.now()) { return this.degraded(now) ? "down" : "up"; }

  async start() {
    this.startedAt = Date.now();
    setInterval(() => this.updateStatus(), 5000).unref();
    if (config.fr24.user && config.fr24.password) {
      try { await this.api.login(config.fr24.user, config.fr24.password); console.log("[fr24] logged in"); }
      catch (e) { console.warn("[fr24] login failed:", e.message); }
    }
    this.loopSweep();
    this.loopFocus();
  }

  ingest(rows) {
    const now = Date.now();
    let n = 0;
    for (const [id, f] of rows) {
      const t = (f[10] || 0) * 1000;
      if (!t || now - t > config.staleAirSeconds * 1000) continue;
      this.store.upsert({
        src: "fr24", fr24Id: id, hex: na(f[0]),
        lat: f[1], lon: f[2], trk: f[3], alt: f[4], gs: f[5], sq: na(f[6]),
        type: na(f[8]), reg: na(f[9]), t: Math.min(t, now),
        from: na(f[11]), to: na(f[12]), fl: na(f[13]), gnd: f[14] === 1 || f[14] === true,
        vs: f[15], cs: na(f[16]), al: na(f[18]),
      });
      n++;
    }
    return n;
  }

  /** split a saturated tile in two at the median of what it returned */
  split(t, rows) {
    const pts = rows.map(([, f]) => [f[1], f[2], 1]).filter(p => inBox(t, p[0], p[1]));
    const kids = partition(pts, Math.max(1, Math.floor(pts.length / 2)), { n: t.n, s: t.s, w: t.w, e: t.e }, 13);
    if (kids.length < 2) return;
    this.tiles.splice(this.tiles.indexOf(t), 1, ...kids.map(k => this.mkTile(k, { count: SAT / 2, last: 0 })));
    this.saveTiles();
  }

  /** re-plan the partition from everything we currently know */
  replan() {
    const pts = this.store.positions();
    if (pts.length < 2000) return;
    const satTiles = this.tiles.filter(t => t.sat);
    const w = pts.map(([la, lo]) => [la, lo, satTiles.some(t => inBox(t, la, lo)) ? 1.6 : 1]);
    const boxes = partition(w, config.fr24.tileCap);
    const old = this.tiles;
    this.tiles = boxes.map(b => {
      const c = [(b.n + b.s) / 2, (b.w + b.e) / 2];
      const o = old.find(t => inBox(t, c[0], c[1]));
      return this.mkTile(b, { count: 0, last: o?.last ?? 0 });
    });
    for (const t of this.tiles) t.count = w.reduce((s, p) => s + (inBox(t, p[0], p[1]) ? p[2] : 0), 0) | 0;
    this.plannedAt = Date.now();
    console.log(`[fr24] re-planned ${old.length} -> ${this.tiles.length} tiles from ${pts.length} known aircraft`);
    this.saveTiles();
  }

  async fetchTile(t) {
    const t0 = Date.now();
    const rows = await this.feed(t, 1, t.count);
    const n = rows.length;
    if (n === 0 && t.count > 40 && t.suspect < 2) {
      // FR24 occasionally answers an empty box from a stale backend; reset the sticky cookie
      t.suspect++;
      for (const c of ["AWSALB", "AWSALBCORS"]) this.api.__client.deleteCookie(c);
      return 0;
    }
    t.suspect = 0;
    t.count = n;
    t.last = Date.now();
    t.sat = n >= SAT;
    this.ingest(rows);
    if (!t.sat) this.store.coverEvent({ src: "fr24", t: Date.now(), box: [t.n, t.s, t.w, t.e] });
    else this.split(t, rows);
    this.status.lastFetchMs = Date.now() - t0;
    return n;
  }

  async loopSweep() {
    let cycleStart = Date.now(), done = 0;
    for (;;) {
      // wait until the stalest tile is due (min revisit interval keeps us polite when unthrottled)
      const now = Date.now();
      const t = this.pickTile(now);
      if (!t) { await new Promise(r => setTimeout(r, 2000)); continue; }
      try {
        await this.fetchTile(t); // feed() records lastOk / lastErr
      } catch {
        t.retryAt = Date.now() + 20000; // let other boxes go first
      }
      if (++done >= this.tiles.length) { this.status.sweepMs = Date.now() - cycleStart; cycleStart = Date.now(); done = 0; }
      if (Date.now() - this.plannedAt > REPLAN_MS && this.tiles.every(x => x.last)) this.replan();
      else if (!this.plannedAt && this.store.map.size > 8000 && this.tiles.every(x => x.last)) this.replan();
      this.updateStatus();
    }
  }

  /**
   * Stalest tile first. Tiles where the community ADS-B sources (adsb.fi /
   * airplanes.live / adsb.lol) currently stream most of the traffic age 3x slower: the
   * scarce FR24 budget goes where nobody else has fresh data (community networks are
   * strong over the US/Europe, FR24 everywhere).
   */
  pickTile(now) {
    // no viewers for a while (server/activity.js): slow keep-warm revisits; full rate again on connect
    const sweepS = pollingIdle() ? Math.max(config.fr24.sweepSeconds, KEEP_WARM_SWEEP_SECONDS) : config.fr24.sweepSeconds;
    const share = this.adsbShares();
    let best = null, bestAge = sweepS * 1000;
    this.tiles.forEach((t, i) => {
      t.adsbShare = share[i];
      if (t.retryAt > now) return;
      const age = (now - t.last) * (t.last && share[i] > 0.7 ? 0.35 : 1);
      if (age >= bestAge) { bestAge = age; best = t; }
    });
    return best;
  }

  adsbShares() {
    const now = Date.now(), all = new Array(this.tiles.length).fill(0), ad = all.slice();
    for (const a of this.store.map.values()) {
      const i = this.tiles.findIndex(t => inBox(t, a.lat, a.lon));
      if (i < 0) continue;
      all[i]++;
      if (now - adsbSeen(a) < 60000) ad[i]++;
    }
    return all.map((n, i) => (n > 20 ? ad[i] / n : 0));
  }

  updateStatus() {
    const now = Date.now();
    const fresh = this.tiles.filter(t => now - t.last < 240000).length;
    const s = this.status;
    s.tiles = this.tiles.length;
    s.coverage = Math.round((fresh / this.tiles.length) * 100) / 100;
    s.oldestTileS = Math.round((now - Math.min(...this.tiles.map(t => t.last || now - 3600e3))) / 1000);
    s.count = this.tiles.reduce((a, t) => a + t.count, 0);
    s.worldCount = this.fullCount;
    Object.assign(s.requests = {}, this.pacer.stats());
    s.gapMs = s.requests.gapMs;
    s.ok = now - s.lastOk < 60000 && s.coverage > 0.5;
    // ok | idle (keep-warm, nobody watching) | backoff (rate limited / blocked, pausing) | error
    const deg = this.degraded(now), recentErr = !!s.lastErr && now - s.lastErrAt < 60000;
    let state;
    if (this.pacer.coolingDown && this.lastErrKind === "limit") state = "backoff";
    else if (deg) state = this.lastErrKind === "limit" ? "backoff" : "error";
    else if (recentErr && this.lastErrKind !== "limit") state = "error";
    else if (!s.lastOk) state = "starting";
    else state = pollingIdle() ? "idle" : "ok";
    s.state = state;
    s.health = state === "starting" ? "idle" : state;
    s.degraded = deg;
    s.failingForS = deg ? Math.round((now - (s.lastOk || this.startedAt)) / 1000) : 0;
    s.lastOkAgoS = s.lastOk ? Math.round((now - s.lastOk) / 1000) : null;
    s.nextTryInS = Math.round(this.pacer.cooldownMs / 1000);
    s.aircraft = this.store.srcCounts(now).fr24 || 0;
  }

  /** seconds since the FR24 box containing this point was refreshed (Infinity if never, or while FR24 is degraded) */
  coverAge(lat, lon) {
    if (this.degraded()) return Infinity;
    const t = this.tiles.find(x => inBox(x, lat, lon));
    return t && t.last ? (Date.now() - t.last) / 1000 : Infinity;
  }

  async loopFocus() {
    for (;;) {
      await new Promise(r => setTimeout(r, 1000));
      const f = this.focus()[0];
      if (!f || f.r > 1500) continue;
      // focus may use at most ~1/3 of the request budget
      let interval = Math.max(config.fr24.focusSeconds * 1000, this.pacer.gap * 3);
      const rDeg = Math.min(8, Math.max(0.4, f.r / 111));
      const box = { n: Math.min(89, f.lat + rDeg), s: Math.max(-89, f.lat - rDeg), w: Math.max(-180, f.lon - rDeg / Math.max(0.2, Math.cos(f.lat * D2R))), e: Math.min(180, f.lon + rDeg / Math.max(0.2, Math.cos(f.lat * D2R))) };
      if (Date.now() - this.lastFocus < interval || this.pacer.queued(2)) continue;
      // where community ADS-B already streams most of the traffic, FR24 focus is only for metadata
      const known = this.boxStats(box);
      if (known.all > 10 && known.ad / known.all > 0.8 && Date.now() - this.lastFocus < Math.max(interval, 30000)) continue;
      this.lastFocus = Date.now();
      try {
        const rows = await this.feed(box, 2, known.all);
        this.ingest(rows);
        if (rows.length < SAT) this.store.coverEvent({ src: "fr24", t: Date.now(), box: [box.n, box.s, box.w, box.e] });
      } catch { /* sweep reports errors */ }
    }
  }

  /** aircraft known inside box b: {all, ad (seen by community ADS-B in the last 20 s)} */
  boxStats(b) {
    const now = Date.now();
    let all = 0, ad = 0;
    for (const a of this.store.map.values()) {
      if (!inBox(b, a.lat, a.lon)) continue;
      all++;
      if (now - adsbSeen(a) < 20000) ad++;
    }
    return { all, ad };
  }

  async detailCall(fn) {
    if (this.detailPacer.coolingDown) throw Object.assign(new Error("FlightRadar24 details rate limited, try again shortly"), { code: 503 });
    await this.detailPacer.take(1);
    try { const v = await fn(); this.detailPacer.ok(); return v; }
    catch (e) {
      if (FR24Provider.isLimit(e)) { this.detailPacer.limited(0); throw Object.assign(new Error("FlightRadar24 rate limited"), { code: 503 }); }
      this.detailPacer.error();
      if (/AirportNotFound|Could not find/i.test(e.name + e.message)) throw Object.assign(new Error(e.message), { code: 404 });
      throw Object.assign(new Error(/timed out/i.test(e.message) ? "FlightRadar24 timeout" : e.message), { code: 502 });
    }
  }

  async details(fr24Id) {
    const d = await this.detailCall(() => this.api.getFlightDetails({ id: fr24Id }));
    if (!d || typeof d !== "object" || !d.identification) throw Object.assign(new Error("flight not found on FlightRadar24"), { code: 404 });
    const ap = x => x && {
      iata: x.code?.iata || "", icao: x.code?.icao || "", name: x.name || "",
      city: x.position?.region?.city || "", country: x.position?.country?.name || "",
      lat: x.position?.latitude, lon: x.position?.longitude, tz: x.timezone?.abbr || "",
      // additive fields (flight card): UTC offset in seconds, IANA zone, terminal / gate when published
      tzOffset: Number.isFinite(x.timezone?.offset) ? x.timezone.offset : null, tzName: x.timezone?.name || "",
      terminal: na(x.info?.terminal), gate: na(x.info?.gate),
    };
    const img = d.aircraft?.images;
    return {
      flight: d.identification?.number?.default || "",
      callsign: d.identification?.callsign || "",
      status: d.status?.text || "",
      live: !!d.status?.live,
      airline: d.airline?.name || "",
      airlineIata: d.airline?.code?.iata || "", airlineIcao: d.airline?.code?.icao || "", airlineShort: d.airline?.short || "",
      model: d.aircraft?.model?.text || "", modelCode: d.aircraft?.model?.code || "",
      reg: d.aircraft?.registration || "",
      age: d.aircraft?.age ?? null, msn: na(d.aircraft?.msn), // null on the public feed for most aircraft
      image: img?.medium?.[0]?.src || img?.large?.[0]?.src || img?.thumbnails?.[0]?.src || "",
      imageCredit: img?.medium?.[0]?.copyright || "",
      origin: ap(d.airport?.origin), destination: ap(d.airport?.destination),
      time: {
        schedDep: d.time?.scheduled?.departure, schedArr: d.time?.scheduled?.arrival,
        realDep: d.time?.real?.departure, realArr: d.time?.real?.arrival,
        estDep: d.time?.estimated?.departure, estArr: d.time?.estimated?.arrival,
        eta: d.time?.other?.eta ?? null,
      },
      trail: (d.trail || []).map(p => [p.lat, p.lng, p.alt, p.ts, p.spd, p.hd]).reverse(),
    };
  }

  async airportBoard(code) {
    const d = await this.detailCall(() => this.api.getAirportDetails(code.toUpperCase(), 60));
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
