// Adaptive request pacer shared by every call to one upstream.
// - one request slot every `gap` ms (+ up to 5% random spacing), higher priority waiters first
// - AIMD: each success shaves the gap a little, a rate-limit answer multiplies it
// - rate-limit answers also pause the upstream (Retry-After when given, else a jittered
//   cooldown that grows only while the limit keeps being hit)
// - jitter keeps restarts / several instances on one shared egress IP from retrying in lockstep
export class Pacer {
  /**
   * opts: minGap / maxGap / startGap (ms between requests), maxCooldown (ms), baseCooldown (first
   * 429 pause, doubles per consecutive 429), increase (gap factor per 429), decrease (share of the
   * distance to minGap removed per success), jitter (0..1, random spread of cooldowns)
   */
  constructor(name, { minGap = 1000, maxGap = 30000, startGap = minGap, maxCooldown = 120000, baseCooldown = 6000, increase = 1.5, decrease = 0.06, jitter = 0.2 } = {}) {
    this.name = name;
    this.minGap = minGap;
    this.maxGap = maxGap;
    this.maxCooldown = maxCooldown;
    this.baseCooldown = baseCooldown;
    this.increase = increase;
    this.decrease = decrease;
    this.jitterF = Math.min(0.5, Math.max(0, jitter));
    this.gap = Math.max(minGap, startGap);
    this.nextAt = 0;
    this.cooldownUntil = 0;
    this.streak = 0; // consecutive rate-limit answers
    this.waiters = [];
    this.timer = null;
    this.log = []; // [t, kind] kind: 1 ok, 2 limited, 3 error (last 10 min)
    this.lastOkAt = 0; this.lastLimitedAt = 0; this.lastErrorAt = 0;
  }

  /** ms spread randomly by +-jitter (never below 0) */
  jitter(ms, j = this.jitterF) { return Math.max(0, Math.round(ms * (1 + (Math.random() * 2 - 1) * j))); }

  /** Resolves when the caller may send its request. Higher `prio` goes first. */
  take(prio = 0) {
    return new Promise(resolve => {
      this.waiters.push({ prio, resolve, seq: this.seqN = (this.seqN || 0) + 1 });
      this.waiters.sort((a, b) => b.prio - a.prio || a.seq - b.seq);
      this.pump();
    });
  }

  /** Number of callers waiting with at least this priority. */
  queued(minPrio = -Infinity) { return this.waiters.filter(w => w.prio >= minPrio).length; }

  pump() {
    if (this.timer || !this.waiters.length) return;
    const now = Date.now();
    const at = Math.max(this.nextAt, this.cooldownUntil);
    if (at <= now) {
      // spacing jitter only ever slows down (never faster than `gap`)
      this.nextAt = now + this.gap * (1 + Math.random() * 0.05);
      this.waiters.shift().resolve();
      if (this.waiters.length) this.pump();
      return;
    }
    this.timer = setTimeout(() => { this.timer = null; this.pump(); }, at - now);
  }

  mark(kind) {
    const now = Date.now();
    this.log.push([now, kind]);
    while (this.log.length && now - this.log[0][0] > 600000) this.log.shift();
  }

  ok() {
    this.mark(1);
    this.lastOkAt = Date.now();
    this.streak = 0;
    // gentle decrease: the pacer keeps probing for the upstream's real budget instead of
    // sticking at a timid rate, but walks back slowly after a rate-limit answer
    this.gap = Math.max(this.minGap, this.gap - Math.max(50, (this.gap - this.minGap) * this.decrease));
  }

  error() { this.mark(3); this.lastErrorAt = Date.now(); }

  /** Upstream said "too many requests". retryAfterMs: header value, if any. Returns the pause (ms). */
  limited(retryAfterMs = 0) {
    this.mark(2);
    this.lastLimitedAt = Date.now();
    this.streak++;
    this.gap = Math.min(this.maxGap, this.gap * this.increase);
    const base = Math.min(this.maxCooldown, this.baseCooldown * 2 ** Math.min(6, this.streak - 1));
    const cool = Math.max(retryAfterMs || 0, this.jitter(base));
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + cool);
    return cool;
  }

  /** Hold every request for at least `ms` (quota exhausted, access denied, ...). Does not touch the gap. */
  pause(ms) {
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.max(0, ms));
    if (this.timer) { clearTimeout(this.timer); this.timer = null; this.pump(); }
  }

  /** Lift a pause early (e.g. a quota window rolled over). */
  resume() {
    this.cooldownUntil = 0;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; this.pump(); }
  }

  get coolingDown() { return Date.now() < this.cooldownUntil; }
  get cooldownMs() { return Math.max(0, this.cooldownUntil - Date.now()); }

  stats(windowMs = 60000) {
    const now = Date.now();
    let ok = 0, lim = 0, err = 0;
    for (const [t, k] of this.log) if (now - t < windowMs) k === 1 ? ok++ : k === 2 ? lim++ : err++;
    return { gapMs: Math.round(this.gap), okPerMin: ok, limitedPerMin: lim, errPerMin: err, coolingDownS: Math.max(0, Math.round((this.cooldownUntil - now) / 1000)) };
  }
}
