// adsb.lol: readsb v2 point queries + route lookups (routeset), under a DAILY per-IP quota.
//
// Measured (2026-11): every response carries
//   x-ratelimit-limit: 500, 500;w=86400   x-ratelimit-remaining: N   x-ratelimit-reset: <s>
// and an exhausted quota answers HTTP 429 with an empty body until the reset. The source
// therefore runs on a QuotaBudget: requests are spread so <= ADSBLOL_QUOTA_SHARE (90%) of
// what is left lasts until the reset; at remaining = 0 it stops (no retries) until reset.
// The quota state is persisted (data/cache/quota-adsblol.json) so restarts don't re-probe.
import { config } from "../config.js";
import { ReadsbSource } from "./readsb.js";

export class AdsbLolSource extends ReadsbSource {
  constructor(store) {
    const c = config.adsblol;
    super(store, {
      id: "adsblol", name: "adsb.lol", homepage: "https://adsb.lol",
      baseUrl: c.baseUrl, pointPath: c.pointPath, minGapMs: c.minGapMs,
      headers: c.apiKey ? { "api-auth": c.apiKey } : {},
      quota: { share: c.quotaShare, assumeLimit: c.assumedDailyQuota, assumeWindowS: 86400, burst: 3, initialTokens: 2 },
      persistQuota: true,
    });
    this.routeCache = new Map();
    this.routeInflight = new Map();
  }

  /**
   * Route by callsign (adsb.lol routeset, community standing data). Optional data:
   * answered from cache, otherwise only when the quota budget has a token to spare.
   */
  async route(callsign, lat, lon) {
    const key = String(callsign || "").trim().toUpperCase();
    if (!key) return null;
    const hit = this.routeCache.get(key);
    if (hit && Date.now() - hit.t < (hit.v ? 6 * 3600e3 : 3600e3)) return hit.v;
    if (this.routeInflight.has(key)) return this.routeInflight.get(key);
    if (!this.available() || !this.quota.canTake(0)) return null; // never wait for quota on a UI request
    const p = (async () => {
      const j = await this.request("/api/0/routeset", 3, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ planes: [{ callsign: key, lat: lat || 0, lng: lon || 0 }] }),
      });
      this.lastResult = "ok";
      this.status.lastOk = Date.now(); this.status.lastErr = "";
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
