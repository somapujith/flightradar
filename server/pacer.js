// Adaptive request pacer shared by every call to one upstream.
// - one request slot every `gap` ms, higher priority waiters first (focus > sweep)
// - AIMD: each success shaves the gap a little, a rate-limit answer multiplies it
// - rate-limit answers also pause the upstream (Retry-After when given, else a
//   short cooldown that grows only while the limit keeps being hit)
export class Pacer {
  constructor(name, { minGap = 1000, maxGap = 30000, startGap = minGap, maxCooldown = 120000 } = {}) {
    this.name = name;
    this.minGap = minGap;
    this.maxGap = maxGap;
    this.maxCooldown = maxCooldown;
    this.gap = Math.max(minGap, startGap);
    this.nextAt = 0;
    this.cooldownUntil = 0;
    this.streak = 0; // consecutive rate-limit answers
    this.waiters = [];
    this.timer = null;
    this.log = []; // [t, kind] kind: 1 ok, 2 limited, 3 error (last 10 min)
  }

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
      this.nextAt = now + this.gap;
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
    this.streak = 0;
    // gentle decrease: ~7 successes walk back one 1.5x increase, so the pacer keeps
    // probing for the upstream's real budget instead of sticking at a timid rate
    this.gap = Math.max(this.minGap, this.gap - Math.max(50, (this.gap - this.minGap) * 0.06));
  }

  error() { this.mark(3); }

  /** Upstream said "too many requests". retryAfterMs: header value, if any. */
  limited(retryAfterMs = 0) {
    this.mark(2);
    this.streak++;
    this.gap = Math.min(this.maxGap, this.gap * 1.5);
    const base = Math.min(this.maxCooldown, 6000 * 2 ** Math.min(5, this.streak - 1));
    const cool = Math.max(retryAfterMs || 0, base);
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
