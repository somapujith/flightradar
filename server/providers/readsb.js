// Generic readsb-v2 source (adsb.fi, airplanes.live, adsb.lol, ... all answer
// point/radius queries with {ac:[...], now, ...}). One instance = one upstream with
// its own pacer, optional quota budget and status. Observations are tagged with the
// source id (`adsbfi`, `airplaneslive`, `adsblol`) so the store can count per source.
//
// Politeness rules (free community APIs):
//  - one pacer per upstream: never faster than minGapMs, higher priority first
//  - x-ratelimit-* / ratelimit-* / retry-after headers are read on *every* response
//  - HTTP 429: honour Retry-After / the quota reset; quota exhausted = no requests until reset
//  - HTTP 401/403: access denied -> long pause (1 h, doubling to 12 h), no retry loop
//  - other 4xx (e.g. adsb.fi counts them toward an IP ban): 10 min pause
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { Pacer } from "../pacer.js";
import { QuotaBudget, parseRateLimit, fmtDuration } from "./quota.js";

const CACHE_DIR = path.resolve("data/cache");

export class SourceError extends Error {
  constructor(message, kind, status = 0) { super(message); this.kind = kind; this.status = status; }
}

export class ReadsbSource {
  /**
   * opts: {id, name, baseUrl, pointPath ("/v2/point/{lat}/{lon}/{nm}"), maxNm, minGapMs,
   *        headers, quota: QuotaBudget opts | null, persistQuota, homepage}
   */
  constructor(store, opts) {
    this.store = store;
    this.id = opts.id;
    this.name = opts.name;
    this.baseUrl = opts.baseUrl;
    this.pointPath = opts.pointPath;
    this.maxNm = opts.maxNm || 250;
    this.extraHeaders = opts.headers || {};
    this.homepage = opts.homepage || "";
    this.pacer = new Pacer(this.id, { minGap: opts.minGapMs, maxGap: Math.max(opts.minGapMs * 8, 15000), maxCooldown: 600000 });
    // every source gets a budget so rate-limit headers are honoured if an upstream starts sending them;
    // only adsb.lol assumes a quota before it has seen one
    this.quota = new QuotaBudget({ minIntervalMs: opts.minGapMs, ...(opts.quota || {}) });
    this.persistQuota = !!opts.persistQuota;
    this.blockedUntil = 0; // access denied / exhausted: no requests before this
    this.blockStreak = 0;
    this.status = { id: this.id, name: this.name, enabled: true, ok: false, state: "idle", lastOk: 0, lastErr: "", lastErrAt: 0, mode: "starting", count: 0, requests: {}, homepage: this.homepage };
    this.lastResult = null; // "ok" | "limited" | "exhausted" | "denied" | "error"
    this.lastRequestAt = 0;
    this.requestCount = 0;
    if (this.persistQuota) this.loadQuota();
  }

  // ---------------------------------------------------------------- availability
  /** ms this source must stay silent (0 = may be asked now, subject to the pacer) */
  holdMs(now = Date.now()) {
    return Math.max(0, this.blockedUntil - now, this.quota.paused(now) ? this.quota.resetsInMs(now) : 0, this.pacer.cooldownMs);
  }

  available(now = Date.now()) { return this.holdMs(now) === 0; }

  // ---------------------------------------------------------------- HTTP
  headers() { return { "user-agent": config.userAgent, accept: "application/json", ...this.extraHeaders }; }

  /** One request through the pacer. Never retries. */
  async request(pathname, prio = 1, init = {}) {
    // fail fast instead of queueing behind a long pause (quota exhausted / access denied)
    let hold = this.holdMs();
    if (hold > 2000) throw new SourceError(this.holdReason(hold), "hold");
    await this.pacer.take(prio);
    hold = this.holdMs();
    if (hold > 0) throw new SourceError(this.holdReason(hold), "hold");
    this.quota.take();
    this.lastRequestAt = Date.now();
    this.requestCount++;
    let res;
    try {
      res = await fetch(`${this.baseUrl}${pathname}`, { ...init, headers: { ...this.headers(), ...(init.headers || {}) }, signal: AbortSignal.timeout(12000) });
    } catch (e) {
      this.pacer.error();
      this.fail("error", e.name === "TimeoutError" ? "timeout" : `network error (${e.cause?.code || e.message})`);
      throw new SourceError(this.status.lastErr, "network");
    }
    const now = Date.now();
    const rl = parseRateLimit(res.headers, now);
    if (rl && this.quota.update(rl, now)) this.saveQuota();

    if (res.ok) {
      let j;
      try { j = await res.json(); } catch { this.pacer.error(); this.fail("error", "invalid JSON"); throw new SourceError("invalid JSON", "error", res.status); }
      this.pacer.ok();
      this.blockStreak = 0;
      if (this.quota.paused(now)) this.pacer.pause(this.quota.resetsInMs(now)); // that was the last one for this window
      return j;
    }

    const body = await res.text().catch(() => "");
    const msg = (() => { try { return String(JSON.parse(body).error || "").slice(0, 160); } catch { return body.slice(0, 160).trim(); } })();
    if (res.status === 429) {
      if (this.quota.exhausted(now)) {
        const ms = this.quota.resetsInMs(now);
        this.pacer.pause(ms);
        this.fail("exhausted", `${this.quotaWord()} exhausted (HTTP 429), resumes in ${fmtDuration(ms / 1000)}`);
        console.warn(`[${this.id}] ${this.status.lastErr}`);
      } else {
        const cool = this.pacer.limited((rl?.retryAfterS || 0) * 1000);
        this.fail("limited", `rate limited (HTTP 429), retrying in ${fmtDuration(cool / 1000)}`);
        if (this.pacer.streak === 1) console.warn(`[${this.id}] ${this.status.lastErr}`);
      }
      throw new SourceError(this.status.lastErr, "limited", 429);
    }
    if (res.status === 401 || res.status === 403) {
      const ms = Math.min(12 * 3600e3, 3600e3 * 2 ** this.blockStreak++);
      this.blockedUntil = now + ms;
      this.fail("denied", `access denied (HTTP ${res.status})${msg ? `: ${msg}` : ""}`);
      console.warn(`[${this.id}] ${this.status.lastErr} — pausing ${fmtDuration(ms / 1000)}`);
      throw new SourceError(this.status.lastErr, "denied", res.status);
    }
    if (res.status >= 400 && res.status < 500) {
      this.blockedUntil = now + 600000;
      this.pacer.error();
      this.fail("error", `HTTP ${res.status}${msg ? `: ${msg}` : ""} — pausing 10 min`);
      console.warn(`[${this.id}] ${this.status.lastErr}`);
      throw new SourceError(this.status.lastErr, "error", res.status);
    }
    this.pacer.error();
    this.pacer.pause(15000);
    this.fail("error", `HTTP ${res.status}`);
    throw new SourceError(this.status.lastErr, "error", res.status);
  }

  fail(kind, msg) {
    this.lastResult = kind;
    this.status.lastErr = msg;
    this.status.lastErrAt = Date.now();
  }

  quotaWord() { return (this.quota.windowS ?? 0) >= 80000 ? "daily quota" : "quota"; }

  quotaHold() {
    const q = this.quota;
    return q.exhausted() ? `${this.quotaWord()} exhausted` : `${this.quotaWord()} reserve reached (${q.remaining}/${q.limit ?? "?"} left)`;
  }

  holdReason(ms) {
    if (this.quota.paused()) return `${this.quotaHold()} — resumes in ${fmtDuration(ms / 1000)}`;
    if (Date.now() < this.blockedUntil) return `${this.status.lastErr || "paused"} — retrying in ${fmtDuration(ms / 1000)}`;
    return `paused — retrying in ${fmtDuration(ms / 1000)}`;
  }

  // ---------------------------------------------------------------- point query
  /** aircraft within nm of (lat, lon) -> store. Returns the number of aircraft ingested. */
  async point(lat, lon, nm, prio = 1) {
    nm = Math.round(Math.min(this.maxNm, Math.max(5, nm)));
    const p = this.pointPath.replace("{lat}", lat.toFixed(3)).replace("{lon}", lon.toFixed(3)).replace("{nm}", String(nm));
    const j = await this.request(p, prio);
    const n = this.ingest(j);
    this.store.coverEvent({ src: this.id, t: Date.now(), circle: [lat, lon, nm * 1.852] });
    this.lastResult = "ok";
    Object.assign(this.status, { lastOk: Date.now(), lastErr: "", count: n });
    return n;
  }

  ingest(j) {
    let now = Number(j?.now) || Date.now();
    if (now < 1e12) now *= 1000; // some readsb builds send seconds
    const wall = Date.now();
    let n = 0;
    for (const a of j?.ac || j?.aircraft || []) {
      if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
      const seen = (a.seen_pos ?? a.seen ?? 0) * 1000;
      if (seen > 60000) continue;
      const gnd = a.alt_baro === "ground";
      this.store.upsert({
        src: this.id, hex: a.hex,
        lat: a.lat, lon: a.lon,
        alt: gnd ? 0 : (typeof a.alt_baro === "number" ? a.alt_baro : a.alt_geom ?? 0),
        gs: a.gs ?? 0, trk: a.track ?? a.true_heading ?? a.mag_heading ?? 0,
        vs: a.baro_rate ?? a.geom_rate ?? 0, gnd, t: Math.min(wall, Math.round(now - seen)),
        cs: (a.flight || "").trim(), type: a.t || "", reg: a.r || "", sq: a.squawk || "",
        cat: a.category || "", roll: Number.isFinite(a.roll) ? a.roll : null,
        tr: Number.isFinite(a.track_rate) ? a.track_rate : null,
      });
      n++;
    }
    return n;
  }

  // ---------------------------------------------------------------- quota persistence
  quotaFile() { return path.join(CACHE_DIR, `quota-${this.id}.json`); }
  loadQuota() {
    try {
      const s = JSON.parse(fs.readFileSync(this.quotaFile(), "utf8"));
      if (this.quota.restore(s)) console.log(`[${this.id}] quota from cache: ${s.remaining}/${s.limit} left, resets in ${fmtDuration((s.resetAt - Date.now()) / 1000)}`);
      if (this.quota.exhausted()) this.pacer.pause(this.quota.resetsInMs());
    } catch { /* first start */ }
  }
  saveQuota() {
    if (!this.persistQuota) return;
    try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(this.quotaFile(), JSON.stringify(this.quota.persistable())); } catch { /* optional */ }
  }

  // ---------------------------------------------------------------- status
  /** activity: short description of what the scheduler currently uses this source for */
  updateStatus(activity = "") {
    const now = Date.now(), s = this.status;
    const hold = this.holdMs(now);
    const q = this.quota.snapshot(now);
    if (q && (this.quota.known || this.id === "adsblol")) s.quota = q; else delete s.quota;
    Object.assign(s.requests = {}, this.pacer.stats(), { total: this.requestCount });
    let state, mode;
    if (this.quota.paused(now)) { state = "exhausted"; mode = `${this.quotaHold()} — resumes in ${fmtDuration(hold / 1000)}`; }
    else if (now < this.blockedUntil) { state = this.lastResult === "denied" ? "denied" : "error"; mode = `${this.status.lastErr.replace(/ — pausing.*$/, "").replace(/^(access denied \(HTTP \d+\)|HTTP \d+): .*$/, "$1")} — retrying in ${fmtDuration(hold / 1000)}`; }
    else if (this.pacer.coolingDown && this.lastResult === "limited") { state = "limited"; mode = `rate limited — resuming in ${fmtDuration(hold / 1000)}`; }
    else if (this.lastResult === "error" && now - s.lastErrAt < 120000) { state = "error"; mode = s.lastErr; }
    else if (!this.lastRequestAt || (activity === "" && now - this.lastRequestAt > 120000)) { state = "idle"; mode = activity || "idle — no viewers"; }
    else { state = "ok"; mode = activity || "live"; }
    s.state = state;
    s.mode = mode;
    // ok = working as intended: last answer fine and not paused (idle with a good last answer counts as ok)
    s.ok = (state === "ok" || state === "idle") && this.lastResult === "ok";
    return s;
  }
}
