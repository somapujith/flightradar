// Rate-limit header parsing + a quota-aware request budget.
//
// adsb.lol (and possibly other community APIs) answer with headers such as
//   x-ratelimit-limit: 500, 500;w=86400     (limit, then the policy: 500 per 86400 s)
//   x-ratelimit-remaining: 0
//   x-ratelimit-reset: 15480                (seconds until the window resets)
// on success *and* on HTTP 429. QuotaBudget turns that into an even spend rate so a
// daily quota lasts the whole day: (1 - share) of the limit is kept back as a reserve and
// the rest is spread evenly, one request every reset / (remaining - reserve) (token bucket
// with a small burst for user-driven lookups). Hard stop at the reserve / at remaining = 0
// until the window resets.

const hget = (h, name) => {
  if (!h) return null;
  const v = typeof h.get === "function" ? h.get(name) : h[name] ?? h[name.toLowerCase()];
  return v === undefined || v === null || v === "" ? null : String(v);
};
const firstInt = s => {
  const m = /-?\d+(?:\.\d+)?/.exec(s || "");
  return m ? Number(m[0]) : null;
};

/** "120" | "Wed, 21 Oct 2026 07:28:00 GMT" -> seconds (or null) */
export function parseRetryAfter(v, now = Date.now()) {
  if (v === null || v === undefined || v === "") return null;
  if (/^\s*\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, (t - now) / 1000) : null;
}

/** reset header -> seconds from now. Accepts delta seconds, epoch seconds or epoch ms. */
function resetSeconds(v, now) {
  const n = firstInt(v);
  if (n === null) return null;
  if (n > 1e12) return Math.max(0, (n - now) / 1000); // epoch ms
  if (n > 1e9) return Math.max(0, n - now / 1000); // epoch s
  return Math.max(0, n);
}

/**
 * Parse x-ratelimit-* / ratelimit-* / retry-after headers.
 * headers: a fetch Headers object or a plain {name: value} object (lower-case names).
 * Returns null when the response carries no rate-limit information at all.
 */
export function parseRateLimit(headers, now = Date.now()) {
  const pick = n => hget(headers, `x-ratelimit-${n}`) ?? hget(headers, `ratelimit-${n}`);
  const limitH = pick("limit"), remH = pick("remaining"), resetH = pick("reset");
  const policyH = pick("policy");
  const retryAfterS = parseRetryAfter(hget(headers, "retry-after"), now);
  if (limitH === null && remH === null && resetH === null && retryAfterS === null) return null;

  const limit = firstInt(limitH);
  // policies: "500;w=86400" (in the limit header after the first value, or in *-policy)
  let windowS = null;
  const pols = [...`${limitH || ""},${policyH || ""}`.matchAll(/(\d+)\s*;\s*w=(\d+)/g)].map(m => ({ q: +m[1], w: +m[2] }));
  if (pols.length) windowS = (pols.find(p => p.q === limit) || pols.reduce((a, b) => (b.w > a.w ? b : a))).w;
  const remaining = firstInt(remH);
  return {
    limit: limit ?? null,
    remaining: remaining === null ? null : Math.max(0, Math.floor(remaining)),
    resetS: resetSeconds(resetH, now),
    windowS,
    retryAfterS,
  };
}

export function fmtDuration(s) {
  s = Math.max(0, Math.round(s));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}

/**
 * Even-spend budget for a request quota.
 * Without any header seen yet it assumes `assumeLimit` per `assumeWindowS` (0 = unlimited).
 */
export class QuotaBudget {
  constructor({ share = 0.9, assumeLimit = 0, assumeWindowS = 86400, burst = 3, initialTokens = 2, minIntervalMs = 1000 } = {}) {
    this.share = share;
    this.assumeLimit = assumeLimit;
    this.assumeWindowS = assumeWindowS;
    this.burst = burst;
    this.minIntervalMs = minIntervalMs;
    this.limit = null; this.remaining = null; this.resetAt = 0; this.windowS = null;
    this.seenAt = 0; // last time headers were seen
    this.peak = null; // highest `remaining` seen (stands in for the limit if the upstream sends none)
    this.tokens = initialTokens;
    this.refilledAt = 0;
  }

  /** true once the upstream told us about its quota */
  get known() { return this.seenAt > 0; }

  /** apply parsed headers (parseRateLimit result) */
  update(info, now = Date.now()) {
    if (!info || (info.limit === null && info.remaining === null && info.resetS === null)) return false;
    this.refill(now);
    if (info.limit !== null) this.limit = info.limit;
    if (info.windowS !== null) this.windowS = info.windowS;
    if (info.remaining !== null) { this.remaining = info.remaining; this.peak = Math.max(this.peak ?? 0, info.remaining); }
    if (info.resetS !== null) this.resetAt = now + info.resetS * 1000;
    else if (this.resetAt <= now && (this.windowS || this.remaining === 0)) this.resetAt = now + (this.windowS || 3600) * 1000; // no reset header: assume a full window (1 h if unknown)
    this.seenAt = now;
    this.clampTokens(now);
    return true;
  }

  /** restore persisted state ({limit, remaining, resetAt, windowS, seenAt}) */
  restore(s, now = Date.now()) {
    if (!s || !(s.resetAt > now)) return false;
    Object.assign(this, { limit: s.limit ?? null, remaining: s.remaining ?? null, resetAt: s.resetAt, windowS: s.windowS ?? null, seenAt: s.seenAt || now });
    this.refilledAt = now;
    this.clampTokens(now);
    return true;
  }

  persistable() { return { limit: this.limit, remaining: this.remaining, resetAt: this.resetAt, windowS: this.windowS, seenAt: this.seenAt }; }

  /** the current window has ended: assume a fresh full quota until headers say otherwise */
  rolled(now) { return this.resetAt > 0 && now >= this.resetAt; }

  exhausted(now = Date.now()) { return this.remaining === 0 && !this.rolled(now); }

  /** requests kept back until the reset: (1 - share) of the limit (safety margin for restarts,
   *  other instances on the same IP, clock skew). Paced spending stops at this level. */
  reserveCount() {
    const ref = this.limit ?? this.peak ?? 0;
    return Math.floor((1 - this.share) * ref + 1e-9);
  }

  /** current window figures are known (headers seen, window not over) */
  live(now) { return this.known && !this.rolled(now) && this.remaining !== null; }

  /** requests still spendable before the reset (Infinity if unknown) */
  usable(now = Date.now()) { return this.live(now) ? this.remaining - this.reserveCount() : Infinity; }

  /** the reserve is reached (but the upstream would still answer) */
  reserveReached(now = Date.now()) { return !this.exhausted(now) && this.usable(now) < 1; }

  /** no request may be sent until the reset */
  paused(now = Date.now()) { return this.exhausted(now) || this.reserveReached(now); }

  /** ms until the quota window resets (0 if unknown / passed) */
  resetsInMs(now = Date.now()) { return this.resetAt > now ? this.resetAt - now : 0; }

  /** budgeted spacing between requests right now */
  intervalMs(now = Date.now()) {
    if (this.paused(now)) return this.resetsInMs(now);
    let iv;
    if (this.live(now) && this.resetAt > now) {
      iv = (this.resetAt - now) / this.usable(now); // spread what is spendable evenly until the reset
    } else {
      const lim = this.limit ?? (this.known ? null : this.assumeLimit || null);
      const win = this.windowS ?? this.assumeWindowS;
      iv = lim ? (win * 1000) / (lim * this.share) : 0;
    }
    return Math.max(this.minIntervalMs, iv);
  }

  clampTokens(now = Date.now()) {
    const cap = this.live(now) ? Math.max(0, Math.min(this.burst, this.usable(now))) : this.burst;
    if (this.tokens > cap) this.tokens = cap;
  }

  refill(now = Date.now()) {
    if (this.rolled(now) && this.remaining !== null) {
      // window over: we do not know the new numbers yet, assume the full limit is back
      this.remaining = this.limit ?? null;
      this.resetAt = this.windowS ? this.resetAt + Math.ceil((now - this.resetAt) / (this.windowS * 1000) + 1e-9) * this.windowS * 1000 : 0;
      if (this.tokens < 1) this.tokens = 1;
    }
    if (!this.refilledAt) this.refilledAt = now;
    const dt = now - this.refilledAt;
    this.refilledAt = now;
    if (dt <= 0 || this.paused(now)) return;
    const iv = this.intervalMs(now);
    this.tokens = iv > 0 ? this.tokens + dt / iv : this.burst;
    this.clampTokens(now);
  }

  /** may a request be sent now, keeping `reserve` tokens for higher-value callers? */
  canTake(reserve = 0, now = Date.now()) {
    this.refill(now);
    return !this.paused(now) && this.tokens >= 1 + reserve - 1e-9;
  }

  /** ms until canTake(reserve) becomes true (Infinity-safe estimate) */
  waitMs(reserve = 0, now = Date.now()) {
    this.refill(now);
    if (this.paused(now)) return this.resetsInMs(now);
    const need = 1 + reserve - this.tokens;
    return need <= 0 ? 0 : need * this.intervalMs(now);
  }

  /** consume one request */
  take(now = Date.now()) {
    this.refill(now);
    this.tokens = Math.max(0, this.tokens - 1);
    if (this.remaining !== null && this.remaining > 0) this.remaining--; // optimistic; corrected by the next headers
  }

  /** health payload: {limit, remaining, resetsInS, windowS, intervalS, reserve, assumed} (null until known/assumed) */
  snapshot(now = Date.now()) {
    if (!this.known && !this.assumeLimit) return null;
    const rolled = this.rolled(now);
    return {
      limit: this.limit ?? (this.known ? null : this.assumeLimit),
      remaining: rolled ? this.limit ?? null : this.remaining,
      resetsInS: Math.round(this.resetsInMs(now) / 1000),
      windowS: this.windowS ?? (this.known ? null : this.assumeWindowS),
      intervalS: Math.round(this.intervalMs(now) / 1000),
      reserve: this.known ? this.reserveCount() : Math.floor((1 - this.share) * this.assumeLimit + 1e-9),
      assumed: !this.known,
    };
  }
}
