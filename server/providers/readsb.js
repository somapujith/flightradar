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
//  - timeouts / network errors / 5xx: pause 5-15 s, doubling per consecutive failure up to 5 min
//  - every pause is jittered (+-10-20%) so restarts / shared IPs don't retry in lockstep
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { config } from "../config.js";
import { Pacer } from "../pacer.js";
import { QuotaBudget, parseRateLimit, fmtDuration } from "./quota.js";

const CACHE_DIR = path.resolve("data/cache");

/** short, non-reversible tag of an API key (quota scope; the key itself is never stored or logged) */
export const keyScope = key => (key ? `key:${crypto.createHash("sha256").update(key).digest("hex").slice(0, 8)}` : "ip");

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
    // 429: gap x2 and a 10 s+ pause (doubling while it repeats); the gap walks back slowly (3% per success)
    this.pacer = new Pacer(this.id, { minGap: opts.minGapMs, maxGap: Math.max(opts.minGapMs * 8, 15000), maxCooldown: 600000, baseCooldown: 10000, increase: 2, decrease: 0.03 });
    // every source gets a budget so rate-limit headers are honoured if an upstream starts sending them;
    // only adsb.lol assumes a quota before it has seen one
    this.quota = new QuotaBudget({ minIntervalMs: opts.minGapMs, ...(opts.quota || {}) });
    this.persistQuota = !!opts.persistQuota;
    // quota state belongs to whoever is counted upstream: the IP, or the API key (never stored, only a short hash)
    this.quotaScope = opts.quotaScope || "ip";
    this.blockedUntil = 0; // access denied / exhausted: no requests before this
    this.blockStreak = 0;
    this.errStreak = 0; // consecutive network / 5xx failures
    // health: ok | idle | backoff | error | disabled (state carries the detailed reason)
    this.status = { id: this.id, name: this.name, enabled: true, ok: false, health: "idle", state: "idle", lastOk: 0, lastOkAgoS: null, lastErr: "", lastErrAt: 0, nextTryInS: 0, mode: "starting", count: 0, aircraft: 0, requests: {}, homepage: this.homepage };
    this.lastResult = null; // "ok" | "limited" | "exhausted" | "denied" | "error"
    this.lastRequestAt = 0;
    this.requestCount = 0;
    if (this.persistQuota) this.loadQuota();
  }

  // ---------------------------------------------------------------- availability
  /** ms this source must stay silent (0 = may be asked now, subject to the pacer). metered=false: ignore the quota */
  holdMs(now = Date.now(), metered = true) {
    return Math.max(0, this.blockedUntil - now, metered && this.quota.paused(now) ? this.quota.resetsInMs(now) : 0, this.pacer.cooldownMs);
  }

  available(now = Date.now()) { return this.holdMs(now) === 0; }

  // ---------------------------------------------------------------- HTTP
  headers() { return { "user-agent": config.userAgent, accept: "application/json", ...this.extraHeaders }; }

  /** network / 5xx failure: pause base*2^(n-1) ms (max 5 min, jittered) so a dead upstream is not polled every few seconds */
  transient(what, baseMs) {
    this.pacer.error();
    this.errStreak++;
    const ms = this.pacer.jitter(Math.min(300000, baseMs * 2 ** Math.min(6, this.errStreak - 1)), 0.15);
    this.pacer.pause(ms);
    this.fail("error", `${what} — retrying in ${fmtDuration(ms / 1000)}`);
    if (this.errStreak === 1 || this.errStreak % 10 === 0) console.warn(`[${this.id}] ${this.status.lastErr} (x${this.errStreak})`);
  }

  /**
   * One request through the pacer. Never retries.
   * opts.metered=false: an upstream path that is not counted against the quota (adsb.lol routeset):
   * no quota token is spent, a quota pause does not block it and its headers don't update the budget.
   */
  async request(pathname, prio = 1, init = {}, { metered = true } = {}) {
    // fail fast instead of queueing behind a long pause (quota exhausted / access denied)
    let hold = this.holdMs(Date.now(), metered);
    if (hold > 2000) throw new SourceError(this.holdReason(hold), "hold");
    await this.pacer.take(prio);
    hold = this.holdMs(Date.now(), metered);
    if (hold > 0) throw new SourceError(this.holdReason(hold), "hold");
    if (metered) this.quota.take();
    this.lastRequestAt = Date.now();
    this.requestCount++;
    let res;
    try {
      res = await fetch(`${this.baseUrl}${pathname}`, { ...init, headers: { ...this.headers(), ...(init.headers || {}) }, signal: AbortSignal.timeout(12000) });
    } catch (e) {
      this.transient(e.name === "TimeoutError" ? "timeout" : `network error (${e.cause?.code || e.message})`, 5000);
      throw new SourceError(this.status.lastErr, "network");
    }
    const now = Date.now();
    const rl = parseRateLimit(res.headers, now);
    if (metered && rl && this.quota.update(rl, now)) this.saveQuota();

    if (res.ok) {
      let j;
      try { j = await res.json(); } catch { this.transient("invalid JSON", 15000); throw new SourceError("invalid JSON", "error", res.status); }
      this.pacer.ok();
      this.blockStreak = 0;
      this.errStreak = 0;
      if (metered && this.quota.paused(now)) this.pacer.pause(this.quota.resetsInMs(now)); // that was the last one for this window
      return j;
    }

    const body = await res.text().catch(() => "");
    const msg = (() => { try { return String(JSON.parse(body).error || "").slice(0, 160); } catch { return body.slice(0, 160).trim(); } })();
    if (res.status === 429) {
      if (metered && this.quota.exhausted(now)) {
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
      const ms = this.pacer.jitter(Math.min(12 * 3600e3, 3600e3 * 2 ** this.blockStreak++), 0.1);
      this.blockedUntil = now + ms;
      this.fail("denied", `access denied (HTTP ${res.status})${msg ? `: ${msg}` : ""}`);
      console.warn(`[${this.id}] ${this.status.lastErr} — pausing ${fmtDuration(ms / 1000)}`);
      throw new SourceError(this.status.lastErr, "denied", res.status);
    }
    if (res.status >= 400 && res.status < 500) {
      const ms = this.pacer.jitter(600000, 0.1);
      this.blockedUntil = now + ms;
      this.pacer.error();
      this.fail("error", `HTTP ${res.status}${msg ? `: ${msg}` : ""} — pausing ${fmtDuration(ms / 1000)}`);
      console.warn(`[${this.id}] ${this.status.lastErr}`);
      throw new SourceError(this.status.lastErr, "error", res.status);
    }
    this.transient(`HTTP ${res.status}`, 15000);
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
      if ((s.scope || "ip") !== this.quotaScope) return; // saved for the IP, now keyed (or another key): not ours
      if (this.quota.restore(s)) console.log(`[${this.id}] quota from cache: ${s.remaining}/${s.limit} left, resets in ${fmtDuration((s.resetAt - Date.now()) / 1000)}`);
      if (this.quota.exhausted()) this.pacer.pause(this.quota.resetsInMs());
    } catch { /* first start */ }
  }
  saveQuota() {
    if (!this.persistQuota) return;
    try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(this.quotaFile(), JSON.stringify({ ...this.quota.persistable(), scope: this.quotaScope })); } catch { /* optional */ }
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
    s.health = state === "ok" ? (this.lastResult === "ok" ? "ok" : "idle") : state === "idle" ? "idle"
      : state === "limited" || state === "exhausted" ? "backoff" : "error";
    s.nextTryInS = Math.round(hold / 1000);
    s.lastOkAgoS = s.lastOk ? Math.round((now - s.lastOk) / 1000) : null;
    return s;
  }
}
