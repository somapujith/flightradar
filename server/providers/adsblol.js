// adsb.lol: readsb v2 point queries + route lookups (routeset).
//
// Documented (api.adsb.lol/docs, 2026-11): the key goes in `x-api-key`. Metered paths (/v2/...)
// count against a quota, /api/0/routeset is free. No key: 500 requests/day *per IP*; a free key
// is counted per key instead (anonymous 500/day, ad-hoc 1,000/day, feeder 7,200/day). Every
// metered response carries
//   x-ratelimit-limit: 500, 500;w=86400   x-ratelimit-remaining: N   x-ratelimit-reset: <s>
// and an exhausted quota answers HTTP 429 (+ Retry-After) until the reset.
//
// On a host with shared egress IPs (Render free plan) the per-IP quota is shared with every
// other tenant and is usually gone early in the day: set ADSBLOL_API_KEY there.
//
// The source runs on a QuotaBudget: requests are spread so <= ADSBLOL_QUOTA_SHARE (90%) of what
// is left lasts until the reset; at the reserve / at remaining = 0 it stops (no retries) until the
// reset. The quota state is persisted per scope (IP or key hash, data/cache/quota-adsblol.json)
// so restarts don't re-probe.
import { config } from "../config.js";
import { ReadsbSource, keyScope } from "./readsb.js";

export class AdsbLolSource extends ReadsbSource {
  constructor(store) {
    const c = config.adsblol;
    super(store, {
      id: "adsblol", name: "adsb.lol", homepage: "https://adsb.lol",
      baseUrl: c.baseUrl, pointPath: c.pointPath, minGapMs: c.minGapMs,
      headers: c.apiKey ? { "x-api-key": c.apiKey } : {},
      quota: { share: c.quotaShare, assumeLimit: c.assumedDailyQuota, assumeWindowS: 86400, burst: 3, initialTokens: 2 },
      persistQuota: true,
      quotaScope: keyScope(c.apiKey),
    });
    this.keyed = !!c.apiKey;
    this.status.keyed = this.keyed; // health: whether an API key is configured (never the key itself)
    this.routeCache = new Map();
    this.routeInflight = new Map();
  }

  /**
   * Route by callsign (adsb.lol routeset, community standing data). Optional data, answered
   * from cache when possible. The routeset path is not metered, so it works while the point
   * quota is used up; it still goes through the pacer and is skipped during access-denied /
   * rate-limit pauses (a UI request never waits for one).
   */
  async route(callsign, lat, lon) {
    const key = String(callsign || "").trim().toUpperCase();
    if (!key) return null;
    const hit = this.routeCache.get(key);
    if (hit && Date.now() - hit.t < (hit.v ? 6 * 3600e3 : 3600e3)) return hit.v;
    if (this.routeInflight.has(key)) return this.routeInflight.get(key);
    if (this.holdMs(Date.now(), false) > 0) return null;
    const p = (async () => {
      const j = await this.request("/api/0/routeset", 3, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ planes: [{ callsign: key, lat: lat || 0, lng: lon || 0 }] }),
      }, { metered: false });
      const r = Array.isArray(j) ? j[0] : null;
      const codes = (r?._airport_codes_iata || "").split("-").filter(Boolean);
      const v = r && codes.length >= 2 ? { from: codes[0], to: codes.at(-1), airline: r.airline_code || "" } : null;
      this.routeCache.set(key, { t: Date.now(), v });
      if (this.routeCache.size > 5000) this.routeCache.delete(this.routeCache.keys().next().value);
      return v;
    })().finally(() => this.routeInflight.delete(key));
    this.routeInflight.set(key, p);
    return p;
  }
}
