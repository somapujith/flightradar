// Community ADS-B coordinator: schedules every readsb-v2 source (adsb.fi, airplanes.live,
// adsb.lol). The sources take turns (round robin); each one stays behind its own pacer and
// quota budget, so a source in backoff is simply skipped and the others carry on.
//
//  focus     the area viewers look at (index.js tracks each client's camera view), every
//            ADSB_FOCUS_SECONDS
//  hub sweep 250 NM circles around ~100 busy airports, one request per gap (all sources together):
//            - fill:     FlightRadar24 is stale in some hub areas -> those first   (ADSB_FILL_GAP_MS)
//            - takeover: FR24 has failed for ADSB_TAKEOVER_SECONDS (or is off) -> every hub,
//                        busiest most often                                       (ADSB_TAKEOVER_GAP_MS)
//            - baseline: FR24 healthy -> slow rotation, keeps the ADS-B path verified and the
//                        store FR24-independent                                   (ADSB_BASELINE_GAP_SECONDS)
//            - keep-warm while nobody is connected: much slower                   (ADSB_IDLE_*_SECONDS)
//  adsb.lol  joins the rotation only when its daily quota budget has a token (it keeps one for
//            focus requests); route lookups for the flight card use its free routeset path
import { config } from "../config.js";
import { ReadsbSource } from "./readsb.js";
import { AdsbLolSource } from "./adsblol.js";
import { fmtDuration } from "./quota.js";
import { pollingIdle, KEEP_WARM_SWEEP_SECONDS } from "../activity.js";

// Busy-airspace centres, each queried with a 250 NM radius during the hub sweep.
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

// hub-sweep job labels (per-source activity in /api/health)
const JOBS = {
  fill: n => `filling ${n} hub areas where FR24 is stale`,
  takeover: n => `FR24 takeover (${n} hub areas)`,
  warmup: n => `covering ${n} hub areas FR24 has not refreshed yet`,
  baseline: () => "hub baseline",
  keepwarm: () => "keep-warm (no viewers)",
};
const BASELINE_REVISIT_S = 900; // a hub in baseline mode is due again after this

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class CommunityAdsb {
  /**
   * focus(): [{lat, lon, r(km), at}] most recent first
   * coverAge(lat, lon): seconds since FR24 refreshed that area (Infinity when FR24 is off or failing)
   * active(): false when no browser has been connected for a while (hub sweep drops to keep-warm)
   * fr24State(): "up" | "down" | "off" (labels only: "warmup" vs "takeover"; unknown = takeover)
   */
  constructor(store, { focus, coverAge, active = () => true, fr24State = () => "unknown" }) {
    this.store = store;
    this.focus = focus;
    this.coverAge = coverAge;
    this.active = active;
    this.fr24State = fr24State;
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
      else this.disabled.set(id, { id, name, enabled: false, ok: false, health: "disabled", state: "disabled", lastOk: 0, lastErr: "disabled", count: 0, aircraft: 0, mode: config.adsb.enabled ? `disabled (${id.toUpperCase()}_ENABLED=false)` : "disabled (ADSB_ENABLED=false)" });
    }
    this.rotation = [...this.sources.values()];
    this.lol = this.sources.get("adsblol") || null;
    this.hot = HOTSPOTS.map(([lat, lon]) => ({ lat, lon, last: 0, n: 0 }));
    this.rr = 0; this.fillRr = 0; this.focusCycle = 0;
    this.lastFocusAt = 0; this.lastFillAt = 0;
    this.use = new Map(); // id -> {job: last time}
    this.sweep = { mode: "starting", job: "", stale: 0, hubs: this.hot.length, gapS: 0, viewers: false };
    this.timers = [];
    this.stopped = false;
  }

  get any() { return this.sources.size > 0; }

  start() {
    if (!this.any) return;
    this.loopFocus();
    this.loopFill();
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

  /** may source s take a request of this priority now (focus 2, sweep 1)? */
  eligible(s, prio, now) {
    if (!s.available(now) || s.pacer.queued(prio)) return false;
    if (s === this.lol) {
      // quota-paced extra: never closer than ADSBLOL_FOCUS_SECONDS, sweep keeps one token for focus
      if (now - s.lastRequestAt < config.adsblol.focusSeconds * 1000) return false;
      return s.quota.canTake(prio >= 2 ? 0 : 1, now);
    }
    return s.quota.canTake(0, now);
  }

  /** next source that may be asked now (round robin, skipping sources in backoff) */
  nextSource(prio, counter) {
    const list = this.rotation, now = Date.now();
    for (let i = 0; i < list.length; i++) {
      const k = (this[counter] + i) % list.length, s = list[k];
      if (this.eligible(s, prio, now)) { this[counter] = (k + 1) % list.length; return s; }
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
      this.mark(s.id, "focus");
      try { await s.point(f.lat, f.lon, f.r / 1.852, 2); } catch { /* status has it */ }
    }
  }

  /** FR24 data younger than this (s) counts as fresh; FR24 itself revisits slowly while nobody watches */
  freshS() {
    return pollingIdle() ? Math.max(config.adsb.fr24FreshSeconds, KEEP_WARM_SWEEP_SECONDS * 1.5) : config.adsb.fr24FreshSeconds;
  }

  /**
   * What the hub sweep should do now: {mode, job, gapMs, best, stale}.
   * mode: fill | takeover | baseline | off; job adds keepwarm while nobody is connected.
   */
  plan(now = Date.now()) {
    const always = config.adsb.sweep === "always", fresh = this.freshS();
    let stale = 0, best = null, bestScore = 0;
    for (const h of this.hot) {
      const st = always || this.coverAge(h.lat, h.lon) > fresh;
      if (st) stale++;
      // stale hubs: busiest every fillSeconds, quieter ones 2-4x less often; fresh hubs: slow baseline
      const revisit = st ? config.adsb.fillSeconds * (!h.last || h.n >= 100 ? 1 : h.n >= 30 ? 2 : 4) : BASELINE_REVISIT_S;
      const over = (now - h.last) / 1000 - revisit;
      if (over <= 0) continue;
      const score = over + (st ? 1e7 : 0); // stale hubs always before baseline ones
      if (score > bestScore) { bestScore = score; best = h; }
    }
    const viewers = this.active();
    // most hubs stale: FR24 down / off = takeover; FR24 up = it has not reached them yet (start-up) = warmup (same rate)
    const most = stale >= this.hot.length * 0.8;
    const mode = config.adsb.sweep === "off" ? "off" : most ? (this.fr24State() === "up" && !always ? "warmup" : "takeover") : stale ? "fill" : "baseline";
    let gapMs = 0;
    if (mode === "takeover" || mode === "warmup") gapMs = viewers ? config.adsb.takeoverGapMs : config.adsb.idleTakeoverGapSeconds * 1000;
    else if (mode === "fill") gapMs = viewers ? config.adsb.fillGapMs : config.adsb.idleTakeoverGapSeconds * 1000;
    else if (mode === "baseline") gapMs = (viewers ? config.adsb.baselineGapSeconds : config.adsb.idleGapSeconds) * 1000;
    const job = !viewers && mode !== "off" ? "keepwarm" : mode;
    return { mode, job, gapMs, best: gapMs > 0 ? best : null, stale, viewers };
  }

  async loopFill() {
    while (!this.stopped) {
      await sleep(500);
      const now = Date.now();
      const p = this.plan(now);
      this.sweep = { mode: p.mode, job: p.job, stale: p.stale, hubs: this.hot.length, gapS: p.gapMs / 1000, viewers: p.viewers };
      if (!p.best || now - this.lastFillAt < p.gapMs) continue;
      const s = this.nextSource(1, "fillRr");
      if (!s) continue;
      const h = p.best;
      this.lastFillAt = now;
      this.mark(s.id, p.job === "keepwarm" ? "keepwarm" : p.mode);
      try { h.n = await s.point(h.lat, h.lon, 250, 1); h.last = Date.now(); }
      catch { h.last = Date.now() - config.adsb.fillSeconds * 1000 + 20000; } // let other hubs go first, retry this one in ~20 s
    }
  }

  /** route lookup (adsb.lol only; cached; null when unavailable) */
  async route(callsign, lat, lon) {
    if (!this.lol) return null;
    try { return await this.lol.route(callsign, lat, lon); } catch { return null; }
  }

  /** true while the community sources cover every hub because FR24 is failing or off */
  get takeover() { return this.sweep.mode === "takeover"; }

  updateStatus() {
    const now = Date.now();
    const per = this.store.srcCounts(now);
    const sw = this.sweep;
    for (const s of this.sources.values()) {
      const u = this.use.get(s.id) || {};
      const parts = [];
      if (now - (u.focus || 0) < 60000) parts.push("focus");
      for (const job of ["takeover", "warmup", "fill", "baseline", "keepwarm"]) {
        if (now - (u[job] || 0) < Math.max(90000, sw.gapS * 3000)) { parts.push(JOBS[job](sw.stale)); break; }
      }
      let activity = parts.join(" + ");
      if (s === this.lol && s.quota.snapshot(now)) {
        const q = s.quota.snapshot(now);
        const left = q.remaining !== null && q.limit ? `${q.remaining}/${q.limit} left${(q.windowS ?? 0) >= 80000 ? " today" : ""}` : "";
        const pace = `1 req / ${fmtDuration(Math.max(q.intervalS, config.adsblol.focusSeconds))}`;
        const who = s.keyed ? "key" : "per-IP";
        activity = activity ? `${activity} (quota-paced, ${who}: ${pace}${left ? `, ${left}` : ""})` : `standby — quota-paced, ${who}${left ? `, ${left}` : ""}`;
      }
      s.updateStatus(activity);
      s.status.role = s === this.lol ? "extra" : "focus";
      s.status.aircraft = per[s.id] || 0;
    }
  }

  /** {adsbfi, airplaneslive, adsblol}: per-source health entries */
  statuses() {
    const out = {};
    for (const { id } of COMMUNITY_SOURCES) out[id] = this.sources.get(id)?.status || this.disabled.get(id);
    return out;
  }

  /** aggregate "adsb" entry (alias: true; older HUDs): ok when any community source is ok, plus the sweep state */
  summary() {
    const all = [...this.sources.values()].map(s => s.status);
    const sweep = { ...this.sweep, takeover: this.takeover };
    if (!all.length) return { name: "ADS-B", ok: false, health: "disabled", lastOk: 0, lastErr: "disabled", mode: "disabled", alias: true, count: 0, sweep };
    const ok = all.filter(s => s.ok);
    const rank = { ok: 0, idle: 1, backoff: 2, error: 3 };
    return {
      name: ok.length ? ok.map(s => s.name).join(" + ") : "ADS-B", ok: ok.length > 0, alias: true,
      health: all.map(s => s.health).sort((a, b) => (rank[a] ?? 9) - (rank[b] ?? 9))[0] || "idle", // best of the sources
      lastOk: Math.max(...all.map(s => s.lastOk || 0)), lastErr: ok.length ? "" : all.map(s => `${s.name}: ${s.lastErr || s.mode}`).join("; "),
      mode: all.map(s => `${s.name}: ${s.mode}`).join(" · "),
      count: all.reduce((a, s) => a + (s.count || 0), 0),
      sweep,
    };
  }
}

const pick = c => ({ baseUrl: c.baseUrl, pointPath: c.pointPath, minGapMs: c.minGapMs });
