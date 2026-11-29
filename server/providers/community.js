// Community ADS-B coordinator: schedules every readsb-v2 source by role.
//
//  focus  (adsb.fi, airplanes.live): the area users look at, every ADSB_FOCUS_SECONDS,
//         alternating between the available focus sources (each one is asked half as often)
//  fill   (same sources, modest rate): busy-airspace hotspots where FlightRadar24 data is
//         stale (all of them when FR24 is off/down), one request per ADSB_FILL_GAP_MS in
//         total, paused while nobody is connected
//  extra  (adsb.lol, daily quota): focus area every ADSBLOL_FOCUS_SECONDS at most, paced by
//         its quota budget, plus cached route lookups for the flight card
import { config } from "../config.js";
import { ReadsbSource } from "./readsb.js";
import { AdsbLolSource } from "./adsblol.js";
import { fmtDuration } from "./quota.js";

// Busy-airspace centres, each queried with a 250 NM radius during fills.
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

/** every community source id, in HUD order (also the store `src` tags) */
export const COMMUNITY_SOURCES = [
  { id: "adsbfi", name: "adsb.fi", role: "focus" },
  { id: "airplaneslive", name: "airplanes.live", role: "focus" },
  { id: "adsblol", name: "adsb.lol", role: "extra" },
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class CommunityAdsb {
  /**
   * focus(): [{lat, lon, r(km), at}] most recent first
   * coverAge(lat, lon): seconds since FR24 refreshed that area (Infinity when FR24 is off)
   * active(): false when no browser has been connected for a while (fill pauses)
   */
  constructor(store, { focus, coverAge, active = () => true }) {
    this.store = store;
    this.focus = focus;
    this.coverAge = coverAge;
    this.active = active;
    this.sources = new Map(); // id -> source (enabled only)
    this.disabled = new Map(); // id -> status stub
    const mk = {
      adsbfi: () => new ReadsbSource(store, { id: "adsbfi", name: "adsb.fi", homepage: "https://adsb.fi", ...pick(config.adsbfi) }),
      airplaneslive: () => new ReadsbSource(store, { id: "airplaneslive", name: "airplanes.live", homepage: "https://airplanes.live", ...pick(config.airplaneslive) }),
      adsblol: () => new AdsbLolSource(store),
    };
    for (const { id, name } of COMMUNITY_SOURCES) {
      const on = config.adsb.enabled && config[id].enabled;
      if (on) this.sources.set(id, mk[id]());
      else this.disabled.set(id, { id, name, enabled: false, ok: false, state: "disabled", lastOk: 0, lastErr: "disabled", mode: config.adsb.enabled ? `disabled (${id.toUpperCase()}_ENABLED=false)` : "disabled (ADSB_ENABLED=false)" });
    }
    this.focusSources = [...this.sources.values()].filter(s => s.id !== "adsblol");
    this.lol = this.sources.get("adsblol") || null;
    this.hot = HOTSPOTS.map(([lat, lon]) => ({ lat, lon, last: 0, n: 0 }));
    this.rr = 0; this.fillRr = 0; this.focusCycle = 0;
    this.lastFocusAt = 0; this.lastFillAt = 0; this.lastLolAt = 0;
    this.use = new Map(); // id -> {focusAt, fillAt}
    this.timers = [];
    this.stopped = false;
  }

  get any() { return this.sources.size > 0; }

  start() {
    if (!this.any) return;
    if (this.focusSources.length) { this.loopFocus(); this.loopFill(); }
    if (this.lol) this.loopLol();
    this.timers.push(setInterval(() => this.updateStatus(), 5000));
    this.updateStatus();
  }

  stop() { this.stopped = true; this.timers.forEach(clearInterval); }

  foci() { return this.focus().slice(0, 2).filter(f => f.r <= 1500); }

  mark(id, what) {
    const u = this.use.get(id) || {};
    u[what] = Date.now();
    this.use.set(id, u);
  }

  /** next focus-role source that may be asked now (round robin) */
  nextSource(prio, counter) {
    const list = this.focusSources;
    for (let i = 0; i < list.length; i++) {
      const s = list[(this[counter] + i) % list.length];
      if (s.available() && !s.pacer.queued(prio) && s.quota.canTake(0)) { this[counter] = (this[counter] + i + 1) % list.length; return s; }
    }
    return null;
  }

  async loopFocus() {
    while (!this.stopped) {
      await sleep(500);
      const foci = this.foci();
      if (!foci.length || Date.now() - this.lastFocusAt < config.adsb.focusSeconds * 1000) continue;
      const s = this.nextSource(2, "rr");
      if (!s) continue;
      // with two foci, every third refresh goes to the second one
      const f = foci.length > 1 && this.focusCycle++ % 3 === 2 ? foci[1] : foci[0];
      this.lastFocusAt = Date.now();
      this.mark(s.id, "focusAt");
      try { await s.point(f.lat, f.lon, f.r / 1.852, 2); } catch { /* status has it */ }
    }
  }

  /** seconds a hotspot may go without a community refresh (Infinity = not needed) */
  interval(h) {
    if (config.adsb.sweep === "always") return config.adsb.fillSeconds * 2;
    return this.coverAge(h.lat, h.lon) > config.adsb.fr24FreshSeconds ? config.adsb.fillSeconds : Infinity;
  }

  async loopFill() {
    if (config.adsb.sweep === "off") return;
    while (!this.stopped) {
      await sleep(Math.min(1000, Math.max(100, config.adsb.fillGapMs / 2)));
      if (!this.active() || Date.now() - this.lastFillAt < config.adsb.fillGapMs) continue;
      const now = Date.now();
      let best = null, bestOver = 0;
      for (const h of this.hot) {
        const over = (now - h.last) / 1000 - this.interval(h);
        if (over > bestOver) { bestOver = over; best = h; }
      }
      if (!best) continue;
      const s = this.nextSource(1, "fillRr");
      if (!s) continue;
      this.lastFillAt = Date.now();
      this.mark(s.id, "fillAt");
      try { best.n = await s.point(best.lat, best.lon, 250, 1); best.last = Date.now(); }
      catch { best.last = Date.now() - Math.min(this.interval(best), 3600) * 1000 + 20000; } // let other hotspots go first
    }
  }

  /** adsb.lol: focus area at most every ADSBLOL_FOCUS_SECONDS, never beyond its quota budget */
  async loopLol() {
    const s = this.lol;
    while (!this.stopped) {
      await sleep(2000);
      const foci = this.foci();
      if (!foci.length || !s.available()) continue;
      if (Date.now() - this.lastLolAt < config.adsblol.focusSeconds * 1000) continue;
      if (!s.quota.canTake(1)) continue; // keep one token for route lookups
      this.lastLolAt = Date.now();
      this.mark(s.id, "focusAt");
      try { await s.point(foci[0].lat, foci[0].lon, foci[0].r / 1.852, 2); } catch { /* status has it */ }
    }
  }

  /** route lookup (adsb.lol only; cached; null when the quota can't spare it) */
  async route(callsign, lat, lon) {
    if (!this.lol) return null;
    try { return await this.lol.route(callsign, lat, lon); } catch { return null; }
  }

  staleHotspots() { return this.hot.filter(h => this.interval(h) !== Infinity).length; }

  updateStatus() {
    const now = Date.now();
    const stale = this.staleHotspots();
    for (const s of this.sources.values()) {
      const u = this.use.get(s.id) || {};
      const parts = [];
      if (now - (u.focusAt || 0) < 60000) parts.push("focus");
      if (s.id !== "adsblol" && now - (u.fillAt || 0) < 60000) {
        parts.push(stale === this.hot.length ? `global fallback (FR24 stale or off, ${stale} areas)` : `filling ${stale} stale FR24 areas`);
      }
      let activity = parts.join(" + ");
      if (s.id === "adsblol" && s.quota.snapshot(now)) {
        const q = s.quota.snapshot(now);
        const left = q.remaining !== null && q.limit ? `${q.remaining}/${q.limit} left${(q.windowS ?? 0) >= 80000 ? " today" : ""}` : "";
        const pace = `1 req / ${fmtDuration(Math.max(q.intervalS, config.adsblol.focusSeconds))}`;
        activity = activity ? `${activity} (quota-paced: ${pace}${left ? `, ${left}` : ""})` : `standby — quota-paced${left ? `, ${left}` : ""}`;
      }
      s.updateStatus(activity);
      s.status.role = s.id === "adsblol" ? "extra" : "focus";
    }
  }

  /** {adsbfi, airplaneslive, adsblol}: per-source health entries */
  statuses() {
    const out = {};
    for (const { id } of COMMUNITY_SOURCES) out[id] = this.sources.get(id)?.status || this.disabled.get(id);
    return out;
  }

  /** legacy single "adsb" entry (old HUD): ok when any community source is ok */
  summary() {
    const all = [...this.sources.values()].map(s => s.status);
    if (!all.length) return { name: "ADS-B", ok: false, lastOk: 0, lastErr: "disabled", mode: "disabled", alias: true };
    const ok = all.filter(s => s.ok);
    return {
      name: ok.length ? ok.map(s => s.name).join(" + ") : "ADS-B", ok: ok.length > 0, alias: true,
      lastOk: Math.max(...all.map(s => s.lastOk || 0)), lastErr: ok.length ? "" : all.map(s => `${s.name}: ${s.lastErr || s.mode}`).join("; "),
      mode: all.map(s => `${s.name}: ${s.mode}`).join(" · "),
      count: all.reduce((a, s) => a + (s.count || 0), 0),
    };
  }
}

const pick = c => ({ baseUrl: c.baseUrl, pointPath: c.pointPath, minGapMs: c.minGapMs });
