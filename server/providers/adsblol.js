// adsb.lol provider (readsb v2 JSON). Point queries of up to 250 NM.
//  - focus loop: high-rate updates around wherever users are looking (takeoffs/landings)
//  - fallback sweep: covers busy regions worldwide when FlightRadar24 is unavailable
import { config } from "../config.js";

// Busy-airspace centres, each queried with a 250 NM radius during fallback sweeps.
const HOTSPOTS = [
  [40.7, -74], [42, -87.9], [33.6, -84.4], [32.9, -97], [39.8, -104.7], [34, -118.4], [37.6, -122.4], [47.4, -122.3],
  [25.8, -80.3], [29.9, -95.3], [45.5, -73.6], [43.7, -79.6], [49.2, -123.2], [19.4, -99.1], [36.1, -115.1], [38.9, -77],
  [51.5, -0.4], [49, 2.5], [50.1, 8.6], [52.3, 4.8], [48.4, 11.8], [40.5, -3.6], [41.8, 12.3], [47.5, 8.6], [55.6, 12.6],
  [59.6, 17.9], [52.2, 21], [41.3, 28.8], [37.9, 23.9], [45.6, 9], [55.4, 37.9], [53.4, -6.2],
  [25.3, 55.4], [25.3, 51.6], [28.6, 77.1], [19.1, 72.9], [13, 77.7], [1.36, 103.9], [13.7, 100.7], [22.3, 113.9],
  [31.2, 121.8], [40.1, 116.6], [37.5, 126.4], [35.6, 139.8], [34.4, 135.2], [25.1, 121.2], [14.5, 121], [-6.1, 106.7],
  [-33.9, 151.2], [-37.7, 144.8], [-27.4, 153.1], [-31.9, 116], [-36.9, 174.8],
  [-23.4, -46.5], [-34.8, -58.5], [-33.4, -70.8], [4.7, -74.1], [-12, -77.1], [-26.1, 28.2], [30.1, 31.4], [-1.3, 36.9],
  [6.6, 3.3], [33.4, -7.6], [24.9, 46.7], [21.7, 39.2], [64, -22.6], [61.2, -150], [21.3, -157.9],
];

export class AdsbLolProvider {
  constructor(store, focus, fallbackActive) {
    this.store = store;
    this.focus = focus;
    this.fallbackActive = fallbackActive;
    this.status = { name: "adsb.lol", ok: false, lastOk: 0, lastErr: "", count: 0, mode: "focus" };
    this.hot = 0;
    this.routeCache = new Map();
  }

  start() { this.loopFocus(); this.loopFallback(); }

  headers() {
    const h = { "user-agent": config.userAgent, accept: "application/json" };
    if (config.adsb.apiKey) h["api-auth"] = config.adsb.apiKey;
    return h;
  }

  async point(lat, lon, nm) {
    const url = `${config.adsb.baseUrl}/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${Math.round(Math.min(250, Math.max(5, nm)))}`;
    const res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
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
        vs: a.baro_rate ?? a.geom_rate ?? 0, gnd, t: Math.round(now - seen),
        cs: (a.flight || "").trim(), type: a.t || "", reg: a.r || "", sq: a.squawk || "",
        cat: a.category || "", roll: Number.isFinite(a.roll) ? a.roll : null,
        tr: Number.isFinite(a.track_rate) ? a.track_rate : null,
      });
      n++;
    }
    this.status.ok = true; this.status.lastOk = Date.now(); this.status.lastErr = "";
    return n;
  }

  async loopFocus() {
    for (;;) {
      await new Promise(r => setTimeout(r, config.adsb.focusSeconds * 1000));
      const foci = this.focus().slice(0, 2);
      if (!foci.length) continue;
      let total = 0;
      for (const f of foci) {
        try { total += await this.point(f.lat, f.lon, Math.min(250, f.r / 1.852)); }
        catch (e) { this.status.ok = false; this.status.lastErr = e.message; }
      }
      this.status.count = total;
    }
  }

  async loopFallback() {
    for (;;) {
      await new Promise(r => setTimeout(r, config.adsb.fallbackSweepGapMs));
      const active = this.fallbackActive();
      this.status.mode = active ? "global fallback" : "focus";
      if (!active) continue;
      const [lat, lon] = HOTSPOTS[this.hot++ % HOTSPOTS.length];
      try { await this.point(lat, lon, 250); }
      catch (e) { this.status.lastErr = e.message; await new Promise(r => setTimeout(r, 5000)); }
    }
  }

  /** Route lookup by callsign (adsb.lol routeset, from community standing data). */
  async route(callsign, lat, lon) {
    const key = callsign.trim().toUpperCase();
    if (!key) return null;
    const hit = this.routeCache.get(key);
    if (hit && Date.now() - hit.t < 3600_000) return hit.v;
    const res = await fetch(`${config.adsb.baseUrl}/api/0/routeset`, {
      method: "POST", headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ planes: [{ callsign: key, lat: lat || 0, lng: lon || 0 }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const r = Array.isArray(j) ? j[0] : null;
    const codes = (r?._airport_codes_iata || "").split("-").filter(Boolean);
    const v = r && codes.length >= 2 ? { from: codes[0], to: codes.at(-1), airline: r.airline_code || "" } : null;
    this.routeCache.set(key, { t: Date.now(), v });
    return v;
  }
}
