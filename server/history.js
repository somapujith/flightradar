// Replay history: a memory-bounded record of the last 60 minutes of merged live traffic, served
// per area by /api/history for the client's replay add-on (src/replay).
//
// Recording. Every TICK_MS the recorder walks the live store and writes one record per aircraft
// that has a NEW fix (never the same fix twice) once its class interval has passed:
//   low / moving   airborne < 12,000 ft or |vs| >= 1,500 fpm, or taxiing   10 s
//   cruise         airborne at or above 12,000 ft and roughly level        30 s
//   parked         on the ground, < 3 kt                                  300 s (keep-alive)
// A change of class or of the ground flag (lift-off, touchdown, start of taxi) is recorded at
// once (>= 2 s), and a cruise aircraft that turned > 8 deg uses the low interval. The altitude
// classes stand in for "near / far from airports": traffic below 12,000 ft is almost always in
// a terminal area, and that is the traffic replay is for (go-arounds, arrival rushes).
//
// Storage. Struct-of-arrays typed blocks of BLOCK records (23 bytes per record: id index u32,
// lat/lon i32 at 1e-5 deg, alt i16 at 5 ft, track u16 at 0.1 deg, gs u16 kt, vs i16 at 8 fpm,
// fix age u16 at 100 ms, flags u8). One "chunk" per tick indexes its records. Blocks are
// allocated on demand and dropped as chunks age out, so memory follows the data actually held,
// hard-capped at HISTORY_MAX_MB (default 28 MB). Per-aircraft recorder state is typed arrays too
// (~1 MB at 10k aircraft); metadata is serialised lazily, only for aircraft a query returns.
// Measured (time-compressed bench, 10k aircraft, fresh fixes every 5 s, 70 min): level 1,
// 1.02M records = 22.6 MB, process RSS +26 MB over the same process without history.
//
// Graceful degradation. The recorder projects its write rate over the 60 min window; when that
// would not fit the budget it steps to a coarser level (low 15/20/30 s, cruise 60/120/240 s) and
// steps back when the load drops. If the budget is still exceeded the oldest chunks are evicted
// (the window shortens, memory never grows) and the level steps up immediately.
//
// Query: GET /api/history?lat=&lon=&r=<km>&mins=<1..60>[&since=<ms>]   (/api/history/stats: counters)
//   lat/lon required; r clamped to 5..150 km (default 80); mins clamped to 1..60 (default 60);
//   since (optional, epoch ms) returns only fixes newer than it (incremental refresh).
//   Answer (delta-encoded columnar JSON; gzip-friendly, served with cache-control: no-store):
//   { v:1, now, from, to, oldest, level, gap, gapPark, lat, lon, r, n, truncated,
//     ac: [{ id, m: <store meta array>, live: 0|1,
//            t:  fix time, 100 ms units: first relative to `from`, then deltas
//            la, lo: 1e-5 deg, first absolute then deltas (lo deltas wrap at +-180 deg)
//            al: 5 ft units, tk: 0.1 deg (deltas wrap at +-180 deg), gs: kt, vs: 8 fpm units
//                (each first absolute then deltas)
//            g:  ground flags, one "0" / "1" character per sample }] }
//   Aircraft still in the live store get their current fix appended (when newer than the last
//   recorded one), so a replay can run right up to the live edge.
import { AircraftStore } from "./store.js";
import { RawJson } from "./httpcache.js";

const TICK_MS = 5000;
const BLOCK = 8192; // records per block
const REC_BYTES = 4 + 4 + 4 + 2 + 2 + 2 + 2 + 2 + 1;
const LOW = 0, CRUISE = 1, PARKED = 2;
// per level: [low/moving, cruise] interval (ms); parked keep-alive is fixed
const LEVELS = [[10e3, 30e3], [15e3, 60e3], [20e3, 120e3], [30e3, 240e3]];
const PARK_MS = 300e3;
const MIN_GAP_MS = 2000; // class / ground-flag change
const TURN_DEG = 8;
const MAX_FIX_AGE_MS = 90e3; // coasting / stale fixes are not recorded
const MAX_RESP_RECORDS = 300e3; // per response (newest kept)
const RATE_MS = 120e3; // write-rate window for the level controller
const MEMO_MS = 2000, MEMO_MAX = 4; // identical-query burst cache
const R_MIN = 5, R_MAX = 150, R_DEF = 80;
const httpError = (code, msg) => Object.assign(new Error(msg), { code });
const angDiff = (a, b) => { let d = (b - a) % 360; if (d > 180) d -= 360; else if (d < -180) d += 360; return d; };
const envNum = (v, d) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));

class Block {
  constructor() {
    this.idx = new Uint32Array(BLOCK);
    this.la = new Int32Array(BLOCK);
    this.lo = new Int32Array(BLOCK);
    this.alt = new Int16Array(BLOCK);
    this.trk = new Uint16Array(BLOCK);
    this.gs = new Uint16Array(BLOCK);
    this.vs = new Int16Array(BLOCK);
    this.age = new Uint16Array(BLOCK);
    this.fl = new Uint8Array(BLOCK);
  }
}

const clampI16 = v => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);
const classOf = a => (a.gnd ? ((a.gs || 0) >= 3 ? LOW : PARKED) : (a.alt || 0) < 12000 || Math.abs(a.vs || 0) >= 1500 ? LOW : CRUISE);

export class FlightHistory {
  /** opts: { maxMb, windowMin, now: () => ms (tests) } */
  constructor(store, opts = {}) {
    this.store = store;
    this.now = opts.now || Date.now;
    this.windowMs = (opts.windowMin ?? 60) * 60e3;
    this.maxBlocks = Math.max(4, Math.floor(((opts.maxMb ?? 28) * 1048576) / (BLOCK * REC_BYTES)));
    this.blocks = []; // blocks[k] holds absolute records [(base + k) * BLOCK, (base + k + 1) * BLOCK)
    this.pool = []; // at most one spare block
    this.base = 0;
    this.head = 0; // absolute index of the next record
    this.chunks = []; // { t, start, n }, oldest first (from c0)
    this.c0 = 0;
    // per-aircraft recorder state, struct of arrays indexed by the id index (no object per aircraft)
    this.byId = new Map(); // store id -> id index
    this.nextIdx = 1;
    this.freeIdx = []; // indices of forgotten aircraft (no record left in the window), reused
    this.growState(4096);
    this.level = 0;
    this.maxLevelSeen = 0; // highest level used by any record still held (sets the client gap)
    this.levelLog = []; // [{ t, level }] level changes still inside the window
    this.levelT = 0;
    this.rate = 0; // records / s over the last RATE_MS
    this.firstTick = 0;
    this.pending = null;
    this.stats = { ticks: 0, written: 0, evictedForced: 0, levelUps: 0, levelDowns: 0, lastTickMs: 0, lastQueryMs: 0, lastQueryKb: 0, queries: 0 };
    this.memo = new Map(); // query key -> { t, body }
    this.timer = null;
  }

  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { console.error("[history] tick", e); } }, TICK_MS);
    this.timer.unref?.();
    return this;
  }
  stop() { clearInterval(this.timer); this.timer = null; }

  growState(cap) {
    const grow = (A, C) => { const o = new C(cap); if (A) o.set(A); return o; };
    this.sT = grow(this.sT, Float64Array); this.sLast = grow(this.sLast, Float64Array);
    this.sTrk = grow(this.sTrk, Float32Array); this.sCls = grow(this.sCls, Uint8Array); this.sGnd = grow(this.sGnd, Uint8Array);
    this.sId = this.sId || []; this.sM = this.sM || [];
    this.sCap = cap;
  }

  get capacity() { return this.maxBlocks * BLOCK; }
  get records() { return this.head - (this.chunks.length > this.c0 ? this.chunks[this.c0].start : this.head); }

  // ---------------------------------------------------------------- recording
  tick(now = this.now()) {
    const t0 = performance.now();
    const [lowMs, cruiseMs] = LEVELS[this.level];
    const start = this.head;
    this.pending = start; // records of this tick are not in a chunk yet: never free their block
    for (const a of this.store.map.values()) {
      if (!(a.t > 0) || now - a.t > MAX_FIX_AGE_MS) continue;
      let i = this.byId.get(a.id);
      if (i !== undefined && a.t <= this.sT[i]) continue; // nothing new since the last record
      const cls = classOf(a), gnd = a.gnd ? 1 : 0;
      if (i !== undefined) {
        let need = cls === PARKED ? PARK_MS : cls === CRUISE ? cruiseMs : lowMs;
        if (cls !== this.sCls[i] || gnd !== this.sGnd[i]) need = MIN_GAP_MS;
        else if (cls === CRUISE && Math.abs(angDiff(this.sTrk[i], a.trk || 0)) > TURN_DEG) need = lowMs;
        if (a.t - this.sT[i] < need) continue;
      } else {
        i = this.freeIdx.length ? this.freeIdx.pop() : this.nextIdx++;
        if (i >= this.sCap) this.growState(this.sCap * 2);
        this.byId.set(a.id, i);
        this.sId[i] = a.id;
      }
      this.write(i, a, now);
      this.sT[i] = a.t; this.sTrk[i] = a.trk || 0; this.sCls[i] = cls; this.sGnd[i] = gnd; this.sLast[i] = now;
      // the store record itself: its metadata is serialised only when a query returns this aircraft
      // (serialising all ~10k in the first tick made V8 double its young generation, +16 MB RSS)
      this.sM[i] = a;
    }
    const n = this.head - start;
    if (n) this.chunks.push({ t: now, start, n, level: this.level });
    this.pending = null;
    this.stats.written += n;
    this.stats.ticks++;
    if (!this.firstTick) this.firstTick = now;
    // write rate over the last 2 min (the first tick's burst of every aircraft is excluded by
    // adapt() waiting until it has left this window)
    let sum = 0;
    for (let c = this.chunks.length - 1; c >= this.c0 && this.chunks[c].t > now - RATE_MS; c--) sum += this.chunks[c].n;
    this.rate = sum / (RATE_MS / 1000);
    this.evictOld(now);
    this.expireMemo(now);
    this.adapt(now);
    if (this.stats.ticks % 12 === 0) this.sweepStates();
    this.stats.lastTickMs = +(performance.now() - t0).toFixed(2);
  }

  write(i, a, now) {
    let k = Math.floor(this.head / BLOCK) - this.base;
    if (k === this.blocks.length) {
      if (this.blocks.length >= this.maxBlocks) {
        // budget full: evict the oldest block (window gets shorter, memory stays put) and coarsen
        this.evictBefore((this.base + 1) * BLOCK);
        this.stats.evictedForced++;
        if (this.level < LEVELS.length - 1 && now - this.levelT > 30e3) this.setLevel(this.level + 1, now);
        k = Math.floor(this.head / BLOCK) - this.base;
      }
      this.blocks.push(this.pool.pop() || new Block());
    }
    const b = this.blocks[k], o = this.head % BLOCK;
    b.idx[o] = i;
    b.la[o] = Math.round(a.lat * 1e5);
    b.lo[o] = Math.round(a.lon * 1e5);
    b.alt[o] = clampI16(Math.round((a.gnd ? 0 : a.alt || 0) / 5));
    b.trk[o] = Math.round((((a.trk || 0) % 360) + 360) % 360 * 10) % 3600;
    b.gs[o] = Math.min(65535, Math.max(0, Math.round(a.gs || 0)));
    b.vs[o] = clampI16(Math.round((a.gnd ? 0 : a.vs || 0) / 8));
    b.age[o] = Math.min(65535, Math.max(0, Math.round((now - a.t) / 100)));
    b.fl[o] = a.gnd ? 1 : 0;
    this.head++;
  }

  /** drop chunks (wholly or partly) below absolute record index `abs`, then free their blocks */
  evictBefore(abs) {
    const C = this.chunks;
    while (this.c0 < C.length && C[this.c0].start < abs) this.c0++;
    this.compact();
  }
  evictOld(now) {
    const C = this.chunks, cut = now - this.windowMs - 60e3; // keep one extra minute
    while (this.c0 < C.length && C[this.c0].t < cut) this.c0++;
    this.compact();
  }
  compact() {
    const C = this.chunks;
    if (this.c0 > 256 || (this.c0 && this.c0 === C.length)) { C.splice(0, this.c0); this.c0 = 0; }
    const tail = Math.min(this.c0 < C.length ? C[this.c0].start : this.head, this.pending ?? Infinity);
    while (this.blocks.length && (this.base + 1) * BLOCK <= tail) {
      const b = this.blocks.shift();
      if (!this.pool.length) this.pool.push(b);
      this.base++;
    }
    // highest level still represented in the held data
    const oldest = this.c0 < C.length ? C[this.c0].t : Infinity;
    while (this.levelLog.length > 1 && this.levelLog[1].t <= oldest) this.levelLog.shift();
    this.maxLevelSeen = Math.max(this.level, ...this.levelLog.map(x => x.level));
  }

  setLevel(level, now) {
    if (level === this.level) return;
    if (level > this.level) this.stats.levelUps++; else this.stats.levelDowns++;
    this.level = level;
    this.levelT = now;
    this.levelLog.push({ t: now, level });
    this.maxLevelSeen = Math.max(this.maxLevelSeen, level);
  }

  /** step the sampling level so that rate x window fits the budget (with hysteresis) */
  adapt(now) {
    if (now - this.firstTick < RATE_MS + TICK_MS) return; // rate estimate not settled yet
    const projected = this.rate * (this.windowMs / 1000), cap = this.capacity;
    // each change waits for the rate window to reflect the previous one
    if (projected > 0.85 * cap && this.level < LEVELS.length - 1 && now - this.levelT > RATE_MS + TICK_MS) this.setLevel(this.level + 1, now);
    else if (projected < 0.4 * cap && this.level > 0 && now - this.levelT > 3 * RATE_MS) this.setLevel(this.level - 1, now);
  }

  /** once a minute: aircraft that left the store keep only their metadata string (not the store
   *  record), and are forgotten entirely once no record of theirs is left in the window */
  sweepStates() {
    const C = this.chunks, oldest = this.c0 < C.length ? C[this.c0].t : this.now();
    for (const [id, i] of this.byId) {
      const rec = this.store.map.get(id), m = this.sM[i];
      if (!rec && this.sLast[i] < oldest) {
        this.byId.delete(id);
        this.sId[i] = null; this.sM[i] = null;
        this.freeIdx.push(i);
      } else if (m && typeof m === "object" && m !== rec) this.sM[i] = AircraftStore.metaJson(m);
    }
  }

  /** metadata JSON of id index i: the live store record if any, else what was kept when it left */
  metaOf(i, rec) {
    const m = rec || this.sM[i];
    return !m ? "null" : typeof m === "string" ? m : AircraftStore.metaJson(m);
  }

  // ---------------------------------------------------------------- query
  /** route handler: /api/history (sub = undefined) or /api/history/stats (sub = "/stats") */
  route(url, sub) {
    if (sub === "/stats") return this.statsPayload();
    const q = url.searchParams;
    const num = (k, d) => {
      const raw = q.get(k);
      if (raw === null || raw === "") {
        if (d === undefined) throw httpError(400, `${k} required`);
        return d;
      }
      const v = Number(raw);
      if (!Number.isFinite(v)) throw httpError(400, `${k} must be a number`);
      return v;
    };
    const lat = num("lat"), lon = num("lon");
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw httpError(400, "lat / lon out of range");
    const r = num("r", R_DEF), mins = num("mins", this.windowMs / 60e3), since = num("since", 0);
    if (!(r > 0)) throw httpError(400, "r must be > 0 (km)");
    if (!(mins > 0)) throw httpError(400, "mins must be > 0");
    if (since < 0) throw httpError(400, "since must be epoch ms");
    return this.query({ lat, lon, r: Math.min(R_MAX, Math.max(R_MIN, r)), mins: Math.min(this.windowMs / 60e3, Math.max(1, mins)), since });
  }

  query({ lat, lon, r, mins = 60, since = 0 }) {
    const now = this.now();
    const key = `${lat.toFixed(2)},${lon.toFixed(2)},${Math.round(r)},${Math.round(mins)},${since ? Math.floor(since / 1000) : 0}`;
    this.expireMemo(now);
    const hit = this.memo.get(key);
    if (hit) return hit.body;
    const t0 = performance.now();
    let from = Math.max(now - mins * 60e3, since > 0 ? Math.min(since + 1, now) : 0);
    // bbox in quantized units (circle -> box: cheap integer compares)
    const dLat = r / 111.2, dLon = r / (111.2 * Math.max(0.05, Math.cos(lat * Math.PI / 180)));
    const laMin = Math.round(Math.max(-90, lat - dLat) * 1e5), laMax = Math.round(Math.min(90, lat + dLat) * 1e5);
    let loMin = lon - dLon, loMax = lon + dLon;
    const wrap = loMin < -180 || loMax > 180 || dLon >= 180;
    if (dLon >= 180) { loMin = -180; loMax = 180; }
    else if (loMin < -180) loMin += 360; else if (loMax > 180) loMax -= 360;
    const qMin = Math.round(loMin * 1e5), qMax = Math.round(loMax * 1e5);
    const inLon = dLon >= 180 ? () => true : wrap ? v => v >= qMin || v <= qMax : v => v >= qMin && v <= qMax;

    // newest chunk first, so a response cap keeps the most recent data
    const per = new Map(); // id index -> absolute record indices, newest first
    const C = this.chunks;
    let total = 0, truncated = false;
    for (let c = C.length - 1; c >= this.c0; c--) {
      const ch = C[c];
      if (ch.t < from) break; // a chunk only holds fixes older than its own time
      if (total >= MAX_RESP_RECORDS) { truncated = true; from = ch.t; break; }
      for (let j = ch.start, e = ch.start + ch.n; j < e; j++) {
        const b = this.blocks[Math.floor(j / BLOCK) - this.base], o = j % BLOCK;
        const la = b.la[o];
        if (la < laMin || la > laMax || !inLon(b.lo[o])) continue;
        const ft = ch.t - b.age[o] * 100;
        if (ft < from) continue;
        const i = b.idx[o];
        let list = per.get(i);
        if (!list) per.set(i, (list = []));
        list.push(j, ft);
        total++;
      }
    }
    // live tail: current fix of aircraft in the area that is newer than their last record
    const tails = new Map();
    for (const a of this.store.map.values()) {
      if (!(a.t > from) || now - a.t > MAX_FIX_AGE_MS) continue;
      const la = Math.round(a.lat * 1e5);
      if (la < laMin || la > laMax || !inLon(Math.round(a.lon * 1e5))) continue;
      const i = this.byId.get(a.id);
      if (i !== undefined && a.t <= this.sT[i]) continue;
      tails.set(i !== undefined ? i : `n:${a.id}`, a);
    }

    const out = [];
    const emit = (id, meta, live, recs, tail) => {
      const T = [], LA = [], LO = [], AL = [], TK = [], GS = [], VS = [];
      let g = "", pt = 0, pla = 0, plo = 0, pal = 0, ptk = 0, pgs = 0, pvs = 0, first = true;
      const push = (t, la, lo, al, tk, gs, vs, gnd) => {
        t = Math.round((t - from) / 100);
        if (first) { T.push(t); LA.push(la); LO.push(lo); AL.push(al); TK.push(tk); GS.push(gs); VS.push(vs); first = false; }
        else {
          let dlo = lo - plo;
          if (dlo > 18e6) dlo -= 36e6; else if (dlo < -18e6) dlo += 36e6;
          let dtk = tk - ptk;
          if (dtk > 1800) dtk -= 3600; else if (dtk < -1800) dtk += 3600;
          T.push(t - pt); LA.push(la - pla); LO.push(dlo); AL.push(al - pal); TK.push(dtk); GS.push(gs - pgs); VS.push(vs - pvs);
        }
        pt = t; pla = la; plo = lo; pal = al; ptk = tk; pgs = gs; pvs = vs;
        g += gnd ? "1" : "0";
      };
      for (let k = recs.length - 2; k >= 0; k -= 2) {
        const j = recs[k], b = this.blocks[Math.floor(j / BLOCK) - this.base], o = j % BLOCK;
        push(recs[k + 1], b.la[o], b.lo[o], b.alt[o], b.trk[o], b.gs[o], b.vs[o], b.fl[o] & 1);
      }
      if (tail) {
        push(tail.t, Math.round(tail.lat * 1e5), Math.round(tail.lon * 1e5), clampI16(Math.round((tail.gnd ? 0 : tail.alt || 0) / 5)),
          Math.round((((tail.trk || 0) % 360) + 360) % 360 * 10) % 3600, Math.min(65535, Math.max(0, Math.round(tail.gs || 0))),
          clampI16(Math.round((tail.gnd ? 0 : tail.vs || 0) / 8)), tail.gnd ? 1 : 0);
      }
      if (first) return;
      out.push(`{"id":${JSON.stringify(id)},"m":${meta || "null"},"live":${live ? 1 : 0},"t":[${T}],"la":[${LA}],"lo":[${LO}],"al":[${AL}],"tk":[${TK}],"gs":[${GS}],"vs":[${VS}],"g":"${g}"}`);
    };
    for (const [i, recs] of per) {
      const id = this.sId[i];
      if (!id) continue;
      const a = this.store.map.get(id);
      const tail = tails.get(i);
      tails.delete(i);
      emit(id, this.metaOf(i, a), !!a, recs, tail);
    }
    for (const a of tails.values()) emit(a.id, AircraftStore.metaJson(a), true, [], a);

    const lv = LEVELS[this.maxLevelSeen];
    const oldest = this.c0 < C.length ? C[this.c0].t : now;
    const json = `{"v":1,"now":${now},"from":${from},"to":${now},"oldest":${oldest},"level":${this.level},` +
      `"gap":${Math.round(lv[1] * 1.3 + 30e3)},"gapPark":${Math.round(PARK_MS * 1.3 + 30e3)},` +
      `"lat":${+lat.toFixed(5)},"lon":${+lon.toFixed(5)},"r":${+r.toFixed(1)},"n":${total + tails.size},"truncated":${truncated},` +
      `"ac":[${out.join(",")}]}`;
    const body = new RawJson(json); // serialized once; index.js gzips it once (> 32 KB)
    this.memo.set(key, { t: now, body });
    if (this.memo.size > MEMO_MAX) this.memo.delete(this.memo.keys().next().value);
    this.stats.queries++;
    this.stats.lastQueryMs = +(performance.now() - t0).toFixed(1);
    this.stats.lastQueryKb = Math.round(json.length / 1024);
    return body;
  }

  /** the memo only absorbs bursts of identical queries: bodies (and their gzip) are never kept longer */
  expireMemo(now = this.now()) {
    for (const [k, v] of this.memo) if (now - v.t >= MEMO_MS) this.memo.delete(k);
  }

  statsPayload() {
    const C = this.chunks, now = this.now();
    const m = process.memoryUsage();
    return {
      level: this.level, maxLevelSeen: this.maxLevelSeen, records: this.records, capacity: this.capacity,
      blocks: this.blocks.length, maxBlocks: this.maxBlocks,
      dataMb: +((this.blocks.length + this.pool.length) * BLOCK * REC_BYTES / 1048576).toFixed(2),
      budgetMb: +(this.maxBlocks * BLOCK * REC_BYTES / 1048576).toFixed(2),
      aircraft: this.byId.size, chunks: C.length - this.c0,
      windowS: this.c0 < C.length ? Math.round((now - C[this.c0].t) / 1000) : 0,
      ratePerS: +this.rate.toFixed(1), memo: this.memo.size, ...this.stats,
      rssMb: +(m.rss / 1048576).toFixed(1), heapMb: +(m.heapUsed / 1048576).toFixed(1), arrayBuffersMb: +(m.arrayBuffers / 1048576).toFixed(1),
    };
  }
}

/**
 * Start recording `store` (server/index.js). HISTORY_MAX_MB sets the budget, HISTORY_ENABLED=false
 * turns it off (the route then answers 404). Test mode: HISTORY_TEST_WS=ws://host/ws ingests a
 * radar3d-protocol feed (e.g. the mock feed) into the store, so the real recording path runs on
 * synthetic traffic.
 */
export function attachHistory(store) {
  if (process.env.HISTORY_TEST_WS) testIngest(store, process.env.HISTORY_TEST_WS);
  if (/^(0|false|no|off)$/i.test(process.env.HISTORY_ENABLED || "")) {
    return { route: () => { throw httpError(404, "history disabled"); } };
  }
  return new FlightHistory(store, { maxMb: envNum(process.env.HISTORY_MAX_MB, 28) }).start();
}

/** test mode only: mirror a radar3d WebSocket feed ({type:"snap"|"u", p, m}) into the store */
async function testIngest(store, url) {
  const { WebSocket } = await import("ws");
  const meta = new Map();
  let retry = 0;
  const connect = () => {
    const ws = new WebSocket(url);
    ws.on("open", () => { retry = 0; console.log(`[history] test ingest connected to ${url}`); });
    ws.on("message", raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      for (const m of msg.m || []) meta.set(m[0], { cs: m[1], fl: m[2], type: m[3], reg: m[4], from: m[5], to: m[6], al: m[7], sq: m[8], cat: m[11] });
      for (const p of msg.p || []) {
        store.upsert({ hex: p[0], lat: p[1], lon: p[2], alt: p[3], trk: p[4], gs: p[5], vs: p[6], gnd: !!p[7], t: p[8], roll: p[9], tr: p[10], src: "mock", ...meta.get(p[0]) });
      }
    });
    ws.on("close", () => setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++)));
    ws.on("error", () => {});
  };
  connect();
}
