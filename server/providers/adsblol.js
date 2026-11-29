// adsb.lol provider (readsb v2 JSON). Point queries of up to 250 NM.
//  - focus loop: high-rate updates around wherever users are looking (takeoffs/landings)
//  - global sweep over busy regions, prioritised to where FlightRadar24 data is stale:
//    fills FR24 gaps while it is rate limited and takes over completely when FR24 is
//    down; backs off to light enrichment as soon as FR24 is healthy again.
// adsb.lol rate-limits per IP and answers 429 with a Retry-After header (~50 s);
// one pacer serialises every request and honours it.
import { config } from "../config.js";
import { Pacer } from "../pacer.js";

// Busy-airspace centres, each queried with a 250 NM radius during sweeps.
const HOTSPOTS = [
  // North America
  [40.7, -74], [42.4, -71], [42, -87.9], [33.6, -84.4], [32.9, -97], [39.8, -104.7], [34, -118.4], [37.6, -122.4], [47.4, -122.3],
  [25.8, -80.3], [29.9, -95.3], [45.5, -73.6], [43.7, -79.6], [49.2, -123.2], [19.4, -99.1], [36.1, -115.1], [38.9, -77],
  [44.9, -93.2], [39.3, -94.7], [38.7, -90.4], [40.8, -111.9], [33.4, -112], [36.1, -86.7], [35.2, -80.9], [30.2, -97.7],
  [45.6, -122.6], [51.1, -114], [53.3, -113.6], [42.2, -83.4], [28.4, -81.3], [32.7, -117.2], [35.4, -97.6], [21, -86.9],
  [61.2, -150], [21.3, -157.9], [64, -22.6], [47.6, -52.7],
  // Europe
  [51.5, -0.4], [53.4, -2.3], [55.9, -3.4], [53.4, -6.2], [49, 2.5], [45.7, 5.1], [43.6, 1.4], [50.1, 8.6], [52.3, 4.8], [52.4, 13.5],
  [48.4, 11.8], [40.5, -3.6], [38.8, -9.1], [37.4, -5.9], [41.8, 12.3], [45.6, 9], [47.5, 8.6], [55.6, 12.6], [59.6, 17.9],
  [60.2, 11.1], [60.3, 25], [52.2, 21], [50.1, 14.3], [47.4, 19.2], [44.5, 26.1], [41.3, 28.8], [37.9, 23.9], [55.4, 37.9], [39.9, 32.8],
  // Middle East, Africa
  [25.3, 55.4], [25.3, 51.6], [24.9, 46.7], [21.7, 39.2], [32, 34.9], [30.1, 31.4], [33.4, -7.6], [-26.1, 28.2], [-1.3, 36.9], [6.6, 3.3],
  // Asia, Oceania
  [28.6, 77.1], [19.1, 72.9], [13, 77.7], [1.36, 103.9], [13.7, 100.7], [22.3, 113.9], [31.2, 121.8], [40.1, 116.6], [37.5, 126.4],
  [35.6, 139.8], [34.4, 135.2], [25.1, 121.2], [14.5, 121], [-6.1, 106.7], [3.1, 101.7],
  [-33.9, 151.2], [-37.7, 144.8], [-27.4, 153.1], [-31.9, 116], [-36.9, 174.8],
  // South America
  [-23.4, -46.5], [-22.8, -43.2], [-34.8, -58.5], [-33.4, -70.8], [4.7, -74.1], [-12, -77.1], [9.1, -79.4],
];

export class AdsbLolProvider {
  /** coverAge(lat, lon) -> seconds since FlightRadar24 last refreshed that area */
  constructor(store, focus, coverAge) {
    this.store = store;
    this.focus = focus;
    this.coverAge = coverAge;
    this.pacer = new Pacer("adsb", { minGap: config.adsb.minGapMs, maxGap: 15000, maxCooldown: 180000 });
    this.status = { name: "adsb.lol", ok: false, lastOk: 0, lastErr: "", count: 0, mode: "focus", hotspotsFresh: 0, requests: {} };
    this.hot = HOTSPOTS.map(([lat, lon]) => ({ lat, lon, last: 0, n: 0 }));
    this.routeCache = new Map();
  }

  start() { this.loopFocus(); this.loopSweep(); setInterval(() => this.updateStatus(), 5000); }

  headers() {
    const h = { "user-agent": config.userAgent, accept: "application/json" };
    if (config.adsb.apiKey) h["api-auth"] = config.adsb.apiKey;
    return h;
  }

  async get(url, prio, init = {}) {
    await this.pacer.take(prio);
    let res;
    try { res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(12000), ...init }); }
    catch (e) { this.pacer.error(); throw new Error(e.name === "TimeoutError" ? "timeout" : e.message); }
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after")) * 1000 || 0;
      res.body?.cancel().catch(() => {});
      const cool = this.pacer.limited(ra);
      if (this.pacer.streak === 1) console.warn(`[adsb] rate limited, pausing ${Math.round(cool / 1000)}s`);
      throw new Error("rate limited (HTTP 429)");
    }
    if (!res.ok) { this.pacer.error(); res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
    const j = await res.json();
    this.pacer.ok();
    return j;
  }

  async point(lat, lon, nm, prio) {
    nm = Math.round(Math.min(250, Math.max(5, nm)));
    const j = await this.get(`${config.adsb.baseUrl}/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${nm}`, prio);
    const now = j.now || Date.now();
    let n = 0;
    for (const a of j.ac || []) {
      if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
      const seen = (a.seen_pos ?? a.seen ?? 0) * 1000;
      if (seen > 60000) continue;
      const gnd = a.alt_baro === "ground";
      this.store.upsert({
        src: "adsb", hex: a.hex,
        lat: a.lat, lon: a.lon,
        alt: gnd ? 0 : (typeof a.alt_baro === "number" ? a.alt_baro : a.alt_geom ?? 0),
        gs: a.gs ?? 0, trk: a.track ?? a.true_heading ?? a.mag_heading ?? 0,
        vs: a.baro_rate ?? a.geom_rate ?? 0, gnd, t: Math.min(Date.now(), Math.round(now - seen)),
        cs: (a.flight || "").trim(), type: a.t || "", reg: a.r || "", sq: a.squawk || "",
        cat: a.category || "", roll: Number.isFinite(a.roll) ? a.roll : null,
        tr: Number.isFinite(a.track_rate) ? a.track_rate : null,
      });
      n++;
    }
    this.store.coverEvent({ src: "adsb", t: Date.now(), circle: [lat, lon, nm * 1.852] });
    this.status.lastOk = Date.now(); this.status.lastErr = "";
    return n;
  }

  async loopFocus() {
    for (;;) {
      await new Promise(r => setTimeout(r, config.adsb.focusSeconds * 1000));
      const foci = this.focus().slice(0, 2).filter(f => f.r <= 1500);
      if (!foci.length || this.pacer.queued(2)) continue;
      let total = 0;
      for (const f of foci) {
        try { total += await this.point(f.lat, f.lon, Math.min(250, f.r / 1.852), 2); }
        catch (e) { this.status.lastErr = e.message; }
      }
      this.status.count = total;
    }
  }

  /** seconds a hotspot may go without an adsb.lol refresh */
  interval(h) {
    if (config.adsb.sweep === "always") return 30;
    return this.coverAge(h.lat, h.lon) > config.adsb.fr24FreshSeconds ? 30 : 300;
  }

  async loopSweep() {
    if (config.adsb.sweep === "off") return;
    for (;;) {
      const now = Date.now();
      let best = null, bestOver = 0;
      for (const h of this.hot) {
        const over = (now - h.last) / 1000 - this.interval(h);
        if (over > bestOver) { bestOver = over; best = h; }
      }
      if (!best || this.pacer.queued(1)) { await new Promise(r => setTimeout(r, 1000)); continue; }
      try { best.n = await this.point(best.lat, best.lon, 250, 1); best.last = Date.now(); }
      catch (e) { this.status.lastErr = e.message; best.last = Date.now() - this.interval(best) * 1000 + 20000; }
    }
  }

  updateStatus() {
    const now = Date.now();
    const s = this.status;
    const fr24Stale = this.hot.filter(h => this.coverAge(h.lat, h.lon) > config.adsb.fr24FreshSeconds).length;
    s.hotspotsFresh = this.hot.filter(h => now - h.last < 120000).length;
    s.hotspots = this.hot.length;
    s.mode = config.adsb.sweep === "off" ? "focus only"
      : fr24Stale === this.hot.length ? "global fallback"
      : fr24Stale > 0 ? `filling ${fr24Stale} stale FR24 areas` : "focus + enrichment";
    s.sweepCount = this.hot.reduce((a, h) => a + (now - h.last < 300000 ? h.n : 0), 0);
    Object.assign(s.requests = {}, this.pacer.stats());
    s.ok = now - s.lastOk < 60000;
  }

  /** Route lookup by callsign (adsb.lol routeset, from community standing data). */
  async route(callsign, lat, lon) {
    const key = callsign.trim().toUpperCase();
    if (!key) return null;
    const hit = this.routeCache.get(key);
    if (hit && Date.now() - hit.t < 3600_000) return hit.v;
    if (this.pacer.coolingDown) return null; // optional data: never wait out a rate-limit pause
    const j = await this.get(`${config.adsb.baseUrl}/api/0/routeset`, 3, {
      method: "POST", headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ planes: [{ callsign: key, lat: lat || 0, lng: lon || 0 }] }),
    });
    const r = Array.isArray(j) ? j[0] : null;
    const codes = (r?._airport_codes_iata || "").split("-").filter(Boolean);
    const v = r && codes.length >= 2 ? { from: codes[0], to: codes.at(-1), airline: r.airline_code || "" } : null;
    this.routeCache.set(key, { t: Date.now(), v });
    if (this.routeCache.size > 5000) this.routeCache.delete(this.routeCache.keys().next().value);
    return v;
  }
}
