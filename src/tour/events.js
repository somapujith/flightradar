// "Best shot" event detection for the cinematic director: finds the moments worth filming in the
// live traffic around the camera (landings, take-offs, go-arounds, approach line-ups, pushbacks,
// contrails at golden hour, thunderstorms), predicts WHEN the key moment happens (touchdown,
// lift-off) and scores each one against the light and the weather where it happens.
//
//   const ev = new EventScanner(D);
//   ev.update()            per-aircraft history (speed trend, ground transitions, low approaches);
//                          call a few times per second while the tour runs
//   ev.scan(cam)           -> candidates [{ kind, id, ap, end, eta (s to the key moment), cine,
//                             tags, line (one-line caption), ... }]
//   ev.predict(c)          -> { ok, eta } re-estimated for the same candidate (live timing)
//   ev.actual(c, sinceMs)  -> Date.now() ms when the key moment was observed, or 0
//   ev.conditions(lat, lon, altM) -> light + weather at a place
import { angDiff, rwyFrame, clamp, gcDist, smoothstep, D2R, R2D } from "./math.js";
import { TYPE_NAMES } from "../data/aircraftTypes.js";
import { sunElevation } from "../core/geo.js";

const FT = 0.3048, KT = 0.514444;
const TDZ = 380; // m past the threshold: aiming point / touchdown zone
const TAN3 = Math.tan(3 * D2R);
// rotation speed (m/s) and take-off acceleration (m/s^2) by category
const VR = { heavy: 82, wide: 79, narrow: 74, regional: 67, turboprop: 56, bizjet: 63, light: 33 };
const ACC = { heavy: 1.7, wide: 1.85, narrow: 2.0, regional: 2.1, turboprop: 1.9, bizjet: 2.4, light: 1.4 };
const ROT_S = 1.0;
// final approach ground speed by category (m/s, no wind) and the distance it is reached at
const VREF = { heavy: 75, wide: 72, narrow: 69, regional: 65, turboprop: 60, bizjet: 64, light: 40 };
const STAB = 6000; // rotation -> wheels off (live feeds flip "on ground" at about Vr)
// "heavies" worth a special mention (the user-facing sense: A380 / 747 / 777 / A350 / A340)
const HEAVY = /^(A38|B74|B77|A35|A34|AN12|A124|A225|B78X)/;
const SHORT_TYPE = [
  [/^A38/, "A380"], [/^B74/, "747"], [/^B77/, "777"], [/^A35/, "A350"], [/^A34/, "A340"], [/^A33/, "A330"],
  [/^B78/, "787"], [/^B76/, "767"], [/^B75/, "757"], [/^A3[12]|^A2[01]N|^A19|^A31/, "A320"], [/^B73|^B3[89]M/, "737"],
  [/^E1[79]|^E19|^E2/, "E-Jet"], [/^CRJ/, "CRJ"], [/^AT[47]/, "ATR"], [/^DH8/, "Dash 8"], [/^MD11/, "MD-11"],
];
const A320FAM = { A318: "A318", A319: "A319", A320: "A320", A20N: "A320neo", A321: "A321", A21N: "A321neo", B738: "737-800", B38M: "737 MAX 8", B39M: "737 MAX 9", B737: "737-700", B739: "737-900" };

export const EVENT_KINDS = ["landing", "takeoff", "goaround", "lineup", "storm", "contrail", "pushback"];

export class EventScanner {
  constructor(D) {
    this.D = D;
    this.trk = new Map(); // id -> per-aircraft history
    this.watch = new Set(); // ids always tracked (the director's current / reserved targets)
    this.lastUpd = 0;
    this.q = {}; // contrail scratch
  }

  // ------------------------------------------------------------------ history
  /** per-aircraft speed trend, ground transitions and low approaches (cheap; call at 2-4 Hz) */
  update() {
    const D = this.D, now = Date.now();
    if (now - this.lastUpd < 200) return;
    this.lastUpd = now;
    const ents = D.layer?.entries;
    if (!ents) return;
    for (const e of ents.values()) {
      if (e.lat == null || !e.ac) continue;
      const id = e.ac.id;
      const low = e.gnd || e.h < 2600;
      if (!low && !this.watch.has(id)) continue;
      let T = this.trk.get(id);
      if (!T) { T = { t: now, gs: e.gs, a: 0, an: 0, gnd: !!e.gnd, tTouch: 0, tLift: 0, appr: null, ga: null, seen: now }; this.trk.set(id, T); }
      const f = e.ac.fix;
      if (f && Number.isFinite(f.gs) && Number.isFinite(f.t)) {
        // live track: acceleration = least-squares slope of the last few REPORTED speeds (the
        // drawn speed jitters while positions blend between fixes)
        if (f.t !== T.ft) {
          T.ft = f.t;
          const H = T.fh || (T.fh = []);
          H.push(f.t / 1000, f.gs);
          if (H.length > 8) H.splice(0, 2);
          const a = slope(H);
          if (a != null && Math.abs(a) < 8) { T.a = a; T.an = H.length / 2; }
        }
      } else {
        const dt = (now - T.t) / 1000;
        if (dt >= 0.35) {
          const a = (e.gs - T.gs) / dt;
          if (Number.isFinite(a) && Math.abs(a) < 8) { T.a += (a - T.a) * Math.min(1, dt / 1.4); T.an++; }
          T.gs = e.gs; T.t = now;
        }
      }
      T.seen = now;
      // standing still (lined up and waiting): since when
      if (e.gnd && e.gs < 1) T.still ??= now; else if (e.gs > 2 || !e.gnd) T.still = null;
      // ground / air transitions (the visual model's own detection when it has one)
      const fx = e.fx;
      if (T.gnd !== !!e.gnd) {
        if (e.gnd && e.gs > 25) T.tTouch = fx?.touchdownT > now - 3000 ? fx.touchdownT : now;
        else if (!e.gnd) T.tLift = fx?.liftoffT > now - 3000 ? fx.liftoffT : now;
        T.gnd = !!e.gnd;
        if (e.gnd) { T.appr = null; T.ga = null; } else T.a = 0;
        if (T.fh) T.fh.length = 0;
      }
      // low approach -> climb = go-around
      if (!e.gnd && e.h < 900) {
        const agl = Number.isFinite(e.agl) ? e.agl : e.h;
        if (e.vs < -0.5 && agl < 520) {
          const r = D.arrivalInfo(e);
          if (r && r.dist < 7000) {
            if (!T.appr || T.appr.end !== r.end) T.appr = { ap: r.ap, end: r.end, minAgl: agl, t: now };
            else { T.appr.minAgl = Math.min(T.appr.minAgl, agl); T.appr.t = now; }
          }
        } else if (T.appr && e.vs > 2.5 && agl > T.appr.minAgl + 30 && T.appr.minAgl < 330 && now - T.appr.t < 60000) {
          T.ga = { t0: now, ap: T.appr.ap, end: T.appr.end, minAgl: T.appr.minAgl };
          T.appr = null;
        }
      }
    }
    if (now - (this.lastPrune || 0) > 10000) {
      this.lastPrune = now;
      for (const [id, T] of this.trk) if (now - T.seen > 30000 && !this.watch.has(id)) this.trk.delete(id);
    }
  }

  /** when the key moment of a candidate was observed (Date.now() ms), 0 = not yet */
  actual(c, since) {
    const T = c.id && this.trk.get(c.id);
    if (!T) return 0;
    if (c.kind === "landing" || c.kind === "lineup" || c.kind === "storm") return T.tTouch > since ? T.tTouch : 0;
    if (c.kind === "takeoff") return T.tLift > since ? T.tLift : 0;
    return 0;
  }

  // ------------------------------------------------------------------ conditions
  /** light + weather at a place: { sun, golden, night, rising, rain, snow, fog, thunder, wet, windKt, windDir, gustKt, vis, local } */
  conditions(lat, lon, altM = 0) {
    const D = this.D;
    const sun = D.sunAt(lat, lon);
    // at altitude the sun sets later: horizon dip
    const e = sun + (altM > 300 ? Math.sqrt(2 * altM / 6.371e6) * R2D : 0);
    const golden = smoothstep(14, 5, e) * smoothstep(-2.8, 0.2, e);
    const night = smoothstep(-4.5, -9, e);
    const rising = sunElevation(D.envTime() + 600e3, lat, lon) > sun;
    const out = { sun: e, golden, night, rising, rain: 0, snow: 0, fog: 0, thunder: false, wet: 0, windKt: 0, windDir: 0, gustKt: 0, vis: 20000, local: 0 };
    const wx = window.__weather?.sys?.wx, ws = window.__weatherState;
    if (!wx) return out;
    // the weather report covers the area around where it was fetched; a forced (demo) weather
    // follows the camera everywhere
    let k = 0;
    if (wx.forced) k = 1;
    else if (Number.isFinite(wx.lat) && Number.isFinite(wx.lon)) k = 1 - smoothstep(45000, 110000, gcDist(lat, lon, wx.lat, wx.lon));
    if (k <= 0) return out;
    const rate = Number(wx.precipRate) || 0;
    out.local = k;
    out.rain = k * (wx.precipType === "rain" ? clamp(rate / 6, 0, 1) : 0);
    out.snow = k * (wx.precipType === "snow" ? clamp(rate / 2.5, 0, 1) : 0);
    out.vis = Number.isFinite(wx.visibilityM) ? wx.visibilityM : 20000;
    out.fog = k * clamp(wx.fog ? 1 : 1 - (out.vis - 600) / 2400, 0, 1);
    out.thunder = !!wx.thunder && k > 0.5;
    out.wet = k * Math.max(clamp(ws?.wetness ?? 0, 0, 1), out.rain > 0 ? 0.7 : 0);
    out.windKt = Number(wx.windKt) || 0; out.windDir = Number(wx.windDir) || 0; out.gustKt = Number(wx.gustKt) || 0;
    return out;
  }

  // ------------------------------------------------------------------ prediction
  /** remaining seconds to touchdown for an aligned arrival (null if unusable) */
  landingEta(e, r) {
    const gs = Math.max(35, speedOf(e, 0));
    // touchdown distance from the threshold: the aiming point, nudged by where a 3 degree path
    // from the current height meets the runway
    const agl = Number.isFinite(e.agl) ? e.agl : e.h;
    let tdz = TDZ;
    if (agl > 10 && r.dist > 600) tdz = 0.55 * TDZ + 0.45 * clamp(agl / TAN3 - r.dist, 120, 900);
    const d = r.dist + tdz;
    if (d < 40) return null;
    // speed: arrivals slow down roughly linearly with distance to their final approach speed,
    // reached ~6 km out (stabilised approach), then hold it to the flare. Faster / slower than
    // the type's reference: trust the observed speed close in.
    const vRef = VREF[e.ac.category] ?? 70;
    return { eta: approachTime(d, gs, Math.min(gs, vRef)), tdz, d };
  }

  /** remaining seconds to lift-off for an aircraft lined up / rolling on a runway */
  takeoffEta(e, r) {
    const cat = e.ac.category || "narrow";
    const vr = VR[cat] ?? 72;
    const T = this.trk.get(e.ac.id);
    let a = ACC[cat] ?? 1.9;
    if (T && T.an >= 3 && T.a > 0.6) a = clamp(0.25 * a + 0.75 * T.a, 1.0, 3.2);
    // reported speed, carried forward to now with the observed acceleration
    const gs = speedOf(e, T && T.an >= 3 ? clamp(T.a, 0, 3.2) : 0);
    // rolling = accelerating along the runway (a slow, steady backtrack / taxi is not a take-off)
    const rolling = gs > 4 && !!T && T.an >= 3 && T.a > 0.35;
    if (gs > 4 && !rolling) return null;
    let eta, hold = 0;
    if (rolling) eta = Math.max(0.5, (vr - gs) / a + ROT_S);
    else {
      // lined up, waiting: spool-up (when the model shows it) means brake release is seconds away;
      // otherwise the longer it has waited, the sooner it goes
      const n1 = e.fx?.n1 ?? 0;
      const waited = T?.still ? (Date.now() - T.still) / 1000 : 0;
      hold = n1 > 0.75 ? 2.5 : Math.max(4, 20 - 0.8 * waited);
      eta = hold + vr / a + ROT_S;
    }
    const tr = Math.max(0, eta - ROT_S - hold);
    const sLift = clamp(r.along + gs * tr + 0.5 * a * tr * tr, r.along + 200, r.len - 250);
    return { eta, rolling, sLift, a, vr, hold };
  }

  /** re-estimate a candidate's timing from the live state: { ok, eta } */
  predict(c) {
    const D = this.D;
    const e = c.id && D.layer.entries.get(c.id);
    if (c.kind === "landing" || c.kind === "lineup" || (c.kind === "storm" && c.id && c.end)) {
      if (!e || e.lat == null) return { ok: false, eta: 0 };
      if (e.gnd) {
        const T = this.trk.get(c.id);
        return { ok: true, eta: T?.tTouch ? (T.tTouch - Date.now()) / 1000 : 0, landed: true };
      }
      rwyFrame(c.end, e.lat, e.lon, RF);
      if (Math.abs(RF.cross) > 600 + Math.max(0, -RF.along) * 0.06 || Math.abs(angDiff(e.hdg, c.end.hdg)) > 35) return { ok: false, eta: 0 };
      const T = this.trk.get(c.id);
      if (T?.ga && Date.now() - T.ga.t0 < 120000) return { ok: false, eta: 0, ga: true };
      const r = this.landingEta(e, { dist: -RF.along });
      return r ? { ok: true, eta: r.eta } : { ok: true, eta: 0 };
    }
    if (c.kind === "takeoff") {
      if (!e || e.lat == null) return { ok: false, eta: 0 };
      if (!e.gnd) {
        const T = this.trk.get(c.id);
        return { ok: true, eta: T?.tLift ? (T.tLift - Date.now()) / 1000 : 0, airborne: true };
      }
      rwyFrame(c.end, e.lat, e.lon, RF);
      if (Math.abs(RF.cross) > 80 || Math.abs(angDiff(e.hdg, c.end.hdg)) > 20) return { ok: false, eta: 0 };
      const t = this.takeoffEta(e, { along: RF.along, len: c.end.rw.lenM });
      if (!t) return { ok: true, eta: c.eta ?? 0 }; // momentary speed noise: keep the last estimate
      c.rolling = t.rolling;
      return { ok: true, eta: t.eta, rolling: t.rolling, sLift: t.sLift };
    }
    return { ok: !c.id || !!e, eta: 0 };
  }

  // ------------------------------------------------------------------ scanning
  /** every interesting moment around the camera (unscored for distance / variety); hotOnly: just
   *  the short-lived ones (go-arounds, pushbacks) */
  scan(cam, hotOnly = false) {
    const D = this.D, now = Date.now();
    const out = [];
    const byEnd = new Map(); // runway end -> arrivals (approach line-ups)
    const condCache = new Map();
    const condAt = (ap, lat, lon, alt) => {
      if (!ap) return this.conditions(lat, lon, alt);
      let c = condCache.get(ap);
      if (!c) { c = this.conditions(ap.lat, ap.lon, 0); condCache.set(ap, c); }
      return c;
    };
    const near = (lat, lon) => gcDist(cam.lat, cam.lon, lat, lon);
    const gfx = pushbacks(D);
    const fxAtmo = window.__aircraftfx?.fx?.atmo;
    let cruiseN = 0;
    for (const e of D.layer.entries.values()) {
      if (e.lat == null || !e.ac) continue;
      const ac = e.ac, id = ac.id, cat = ac.category || "narrow";
      const info = typeInfo(e);
      if (!e.gnd) {
        const T = this.trk.get(id);
        // go-around in progress (seen descending low on an approach, now climbing away)
        if (T?.ga && now - T.ga.t0 < 50000 && e.vs > 0.5) {
          const cd = condAt(T.ga.ap);
          out.push(this.make("goaround", { e, id, ap: T.ga.ap, end: T.ga.end, eta: 0, info, cond: cd, lat: e.lat, lon: e.lon, camDist: near(e.lat, e.lon), age: (now - T.ga.t0) / 1000 }));
          continue;
        }
        if (hotOnly) continue;
        if (e.h < 1700 && e.vs < -0.8) {
          const r = D.arrivalInfo(e);
          if (!r || r.dist < 250) continue;
          const p = this.landingEta(e, r);
          if (!p) continue;
          const cd = condAt(r.ap);
          const c = this.make("landing", { e, id, ap: r.ap, end: r.end, eta: p.eta, tdz: p.tdz, dist: r.dist, info, cond: cd, lat: e.lat, lon: e.lon, camDist: near(e.lat, e.lon) });
          out.push(c);
          let L = byEnd.get(r.end);
          if (!L) byEnd.set(r.end, (L = []));
          L.push(c);
        } else if (e.altFt > 27000 && e.gs > 170 && cat !== "light" && cat !== "heli" && cat !== "turboprop") {
          // contrails: a sample of the cruise traffic near the camera, golden hour / moonlit only
          if (cruiseN > 60) continue;
          const d = near(e.lat, e.lon);
          if (d > 450000) continue;
          const cd = this.conditions(e.lat, e.lon, e.h);
          if (cd.golden < 0.25) continue;
          cruiseN++;
          let s = e.altFt > 30000 ? 0.7 : 0.4;
          if (fxAtmo) {
            try { fxAtmo.contrail(e.lat, e.lon, e.altFt, Date.now() / 3.6e6, fxAtmo.localWeight?.(e.lat, e.lon, cam.lat, cam.lon) ?? 0, this.q); s = this.q.s; }
            catch { /* the effects add-on is optional */ }
          }
          if (s < 0.35) continue;
          out.push(this.make("contrail", { e, id, ap: null, eta: 0, info, cond: cd, lat: e.lat, lon: e.lon, camDist: d, strength: s, persist: this.q.life > 120 }));
        }
        continue;
      }
      // ---- on the ground
      const T = this.trk.get(id);
      const pb = gfx.get(id);
      // (the model's own reverse-motion flag alone only counts at pushback speeds and not right
      // after a landing: position corrections on a decelerating roll-out can look like it)
      const fxPush = e.fx?.pushback && e.gs > 0.2 && e.gs < 2.5 && !(T?.tTouch && now - T.tTouch < 300000);
      if (pb || fxPush) {
        const ap = pb?.ap || D.nearestAirport(e.lat, e.lon, 5000);
        if (ap) out.push(this.make("pushback", { e, id, ap, eta: 0, info, cond: condAt(ap), lat: e.lat, lon: e.lon, camDist: near(e.lat, e.lon), bridge: !!pb?.bridge, age: pb?.age ?? 0, hdg0: pb?.hdg ?? e.hdg }));
        continue;
      }
      if (hotOnly) continue;
      if (T?.tTouch && now - T.tTouch < 90000) continue; // landing roll-out, not a departure
      if (e.gs > 45) continue; // too late to set up for the rotation
      const r = D.runwayOf(e);
      if (!r || r.along > r.len * 0.42 || r.len < 1200) continue;
      if (e.gs < 4 && Math.abs(angDiff(e.hdg, r.end.hdg)) > 8) continue; // crossing / turning, not lined up
      const p = this.takeoffEta(e, r);
      if (!p) continue;
      out.push(this.make("takeoff", { e, id, ap: r.ap, end: r.end, eta: p.eta, rolling: p.rolling, sLift: p.sLift, info, cond: condAt(r.ap), lat: e.lat, lon: e.lon, camDist: near(e.lat, e.lon) }));
    }
    if (hotOnly) return out;
    // several arrivals stacked on the same approach
    for (const [end, L] of byEnd) {
      if (L.length < 3) continue;
      L.sort((a, b) => a.dist - b.dist);
      const lead = L[0], last = L[L.length - 1];
      if (last.dist - lead.dist < 5000 || lead.dist < 1400) continue;
      out.push(this.make("lineup", { e: lead.e, id: lead.id, ids: L.map(c => c.id), n: L.length, ap: lead.ap, end, eta: lead.eta, tdz: lead.tdz, dist: lead.dist, info: lead.info, cond: lead.cond, lat: lead.lat, lon: lead.lon, camDist: lead.camDist }));
    }
    // a thunderstorm where the camera is (lightning only strikes near the camera)
    const cc = this.conditions(cam.lat, cam.lon, 0);
    if (cc.thunder) {
      const ap = D.airports.nearest(cam.lat, cam.lon, 45000, 2)?.ap || D.airports.nearest(cam.lat, cam.lon, 45000, 1)?.ap;
      if (ap?.runways?.length) {
        const ends = D.spotter?.rankEnds ? D.spotter.rankEnds(ap) : ap.runways.flatMap(r => r.ends);
        const end = ends[0];
        const arr = byEnd.get(end)?.sort((a, b) => a.dist - b.dist)[0];
        out.push(this.make("storm", { id: arr?.id || null, e: arr?.e || null, ap, end, eta: arr?.eta || 0, tdz: arr?.tdz, dist: arr?.dist, info: arr?.info || null, cond: condAt(ap), lat: ap.lat, lon: ap.lon, camDist: near(ap.lat, ap.lon) }));
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ scoring + caption
  make(kind, c) {
    c.kind = kind; c.ev = true;
    const cd = c.cond, I = c.info;
    const tags = [];
    let s = 0;
    const heavy = !!I?.heavy;
    const xw = c.end ? crosswind(cd, c.end.hdg) : { x: 0, head: 0 };
    c.xwind = Math.round(Math.abs(xw.x)); c.gust = Math.round(cd.gustKt || 0);
    const wetK = Math.max(cd.rain, cd.snow * 0.8, cd.wet * 0.5);
    if (kind === "landing" || kind === "lineup") {
      s = kind === "landing" ? 62 : 54 + 7 * Math.min(4, c.n - 2);
      if (heavy) { s += 20; tags.push("heavy"); }
      else if (I?.cat === "wide") { s += 8; tags.push("widebody"); }
      if (cd.rain > 0.08) { s += 14 + 12 * cd.rain; tags.push("rain"); }
      else if (cd.snow > 0.08) { s += 14 + 10 * cd.snow; tags.push("snow"); }
      else if (cd.wet > 0.4) { s += 6; tags.push("wet"); }
      if (cd.thunder) { s += 18; tags.push("thunder"); }
      if (cd.fog > 0.35) { s += 10 * cd.fog; tags.push("fog"); }
      if (cd.night > 0.5) { s += 16; tags.push("night"); }
      else if (cd.golden > 0.35) { s += 18 * cd.golden; tags.push("golden"); }
      if (c.xwind >= 10) { s += clamp((c.xwind - 6) * 1.2, 0, 18) + (c.gust > c.xwind + 8 ? 5 : 0); tags.push("crosswind"); }
      if (kind === "lineup" && cd.night > 0.5) s += 10; // landing lights stacked down the approach
    } else if (kind === "takeoff") {
      s = c.rolling ? 56 : 58;
      if (heavy) { s += 20; tags.push("heavy"); }
      else if (I?.cat === "wide") { s += 8; tags.push("widebody"); }
      if (cd.golden > 0.35) { s += 26 * cd.golden; tags.push("golden"); }
      else if (cd.night > 0.5) { s += 12; tags.push("night"); }
      if (wetK > 0.1) { s += 8 + 10 * wetK; tags.push(cd.snow > cd.rain ? "snow" : "rain"); }
      if (cd.thunder) { s += 10; tags.push("thunder"); }
      if (c.xwind >= 15) { s += 6; tags.push("crosswind"); }
    } else if (kind === "goaround") {
      s = 96;
      if (heavy) { s += 10; tags.push("heavy"); }
      if (cd.rain > 0.1 || cd.thunder) { s += 6; tags.push(cd.thunder ? "thunder" : "rain"); }
      if (cd.night > 0.5) s += 4;
      s -= clamp((c.age - 15) * 0.8, 0, 30);
    } else if (kind === "storm") {
      // the storm itself is the subject: it carries the weather bonus the airport events get too
      s = 82 + (c.id ? 12 : 0) + (cd.night > 0.5 || cd.sun < 0 ? 12 : 0) + 10 * cd.rain;
      tags.push("thunder");
    } else if (kind === "contrail") {
      s = 34 + 36 * cd.golden + 10 * clamp(c.strength, 0, 1) + (c.persist ? 6 : 0);
      if (heavy) { s += 10; tags.push("heavy"); }
      tags.push("golden");
    } else if (kind === "pushback") {
      s = 62 + (c.bridge ? 18 : 0) - clamp(c.age * 0.5, 0, 18);
      if (c.bridge) tags.push("bridge");
      if (heavy) { s += 16; tags.push("heavy"); }
      else if (I?.cat === "wide") { s += 8; tags.push("widebody"); }
      if (cd.night > 0.5) { s += 14; tags.push("night"); } // beacons, wands, lit apron
      else if (cd.golden > 0.35) { s += 10 * cd.golden; tags.push("golden"); }
      if (wetK > 0.2) { s += 6 + 6 * wetK; tags.push("rain"); } // reflections on the wet apron
    }
    c.cine = s;
    c.tags = tags;
    c.line = lineFor(c, cd);
    return c;
  }
}

const RF = { along: 0, cross: 0 };

/** current ground speed (m/s): the last reported speed (live tracks) carried forward with accel
 *  a, else the drawn speed */
function speedOf(e, a) {
  const f = e.ac?.fix;
  if (f && Number.isFinite(f.gs) && Number.isFinite(f.t)) {
    const age = (Date.now() - f.t) / 1000;
    if (age >= 0 && age < 8) return f.gs + a * Math.min(age, 3);
  }
  return e.gs;
}

/** least-squares slope of flat [t0, v0, t1, v1, ...] pairs (null if too few / too short) */
function slope(H) {
  const n = H.length / 2;
  if (n < 3 || H[H.length - 2] - H[0] < 1.5) return null;
  let st = 0, sv = 0;
  for (let i = 0; i < H.length; i += 2) { st += H[i]; sv += H[i + 1]; }
  st /= n; sv /= n;
  let num = 0, den = 0;
  for (let i = 0; i < H.length; i += 2) { const dt = H[i] - st; num += dt * (H[i + 1] - sv); den += dt * dt; }
  return den > 1e-6 ? num / den : null;
}

/** time (s) to fly d metres to touchdown from speed v0, slowing linearly with distance to vRef
 *  by STAB metres out, then constant */
function approachTime(d, v0, vRef) {
  const seg = (len, va, vb) => (Math.abs(va - vb) < 0.05 ? len / va : (len / (va - vb)) * Math.log(va / vb));
  // inside the stabilisation point the approach speed is held (a few knots bleed off at most)
  if (d <= STAB) return seg(d, v0, Math.max(vRef, v0 - 2));
  return seg(d - STAB, v0, vRef) + STAB / vRef;
}


/** wind components relative to a runway heading (kt): x = crosswind (right +), head = headwind */
function crosswind(cd, hdg) {
  if (!cd.windKt) return { x: 0, head: 0 };
  const a = (cd.windDir - hdg) * D2R;
  return { x: cd.windKt * Math.sin(a), head: cd.windKt * Math.cos(a) };
}

/** active pushbacks seen by the ground-life add-on (window.__groundfx): id -> { ap, bridge, age, hdg } */
function pushbacks(D) {
  const out = new Map();
  const fx = window.__groundfx?.fx;
  if (!fx?.airports || !fx.enabled) return out;
  const t = Date.now() / 1000;
  try {
    for (const rec of fx.airports.values()) {
      for (const lv of rec.live.values()) {
        if (lv.state !== "push" || !lv.push) continue;
        const age = t - lv.push.t0;
        if (age > 70) continue;
        const tr = lv.turn;
        const br = tr?.stand && rec.bridgeOf?.get(tr.stand);
        out.set(lv.id, { ap: rec.ap, bridge: !!(br && br.turn === tr && tr.dockOk), age, hdg: lv.park?.hdg ?? lv.hdg });
      }
    }
  } catch { /* the ground-life add-on is optional and may be mid-update */ }
  return out;
}

/** type + heavy flag + short marketing name ("A380", "777") */
export function typeInfo(e) {
  const m = e.ac?.meta || {}, code = String(m.type || "").toUpperCase();
  const cat = e.ac?.category || "";
  const heavy = cat === "heavy" || HEAVY.test(code);
  let short = A320FAM[code] || "";
  if (!short) for (const [re, n] of SHORT_TYPE) if (re.test(code)) { short = n; break; }
  if (!short) short = TYPE_NAMES[code]?.replace(/^(Airbus|Boeing|Embraer|Bombardier|ATR)\s+/, "") || code || "";
  return { code, short, heavy, cat };
}

function lineFor(c, cd) {
  const I = c.info, T = I?.short || "";
  const ty = (c.tags.includes("heavy") ? `Heavy ${T}` : T).trim();
  const when = cd.night > 0.5 ? "at night" : cd.golden > 0.35 ? (cd.rising ? "at sunrise" : "at sunset") : "";
  const wx = cd.thunder ? "in a thunderstorm" : cd.snow > 0.08 ? "in snow" : cd.rain > 0.08 ? "in rain" : cd.fog > 0.5 ? "in fog" : "";
  const xw = c.xwind >= 12 ? `${c.xwind} kt crosswind` : "";
  const join = (...p) => p.filter(Boolean).join(" ");
  switch (c.kind) {
    case "landing": return join(ty, "landing", wx || when) + (xw ? ` · ${xw}` : "");
    case "takeoff": return join(ty, "take-off", wx || when);
    case "goaround": return join("Go-around", T ? `· ${ty}` : "");
    case "lineup": return join(`${c.n} arrivals lined up`, when === "at night" ? "at night" : wx);
    case "storm": return join("Thunderstorm", c.ap ? `over ${c.ap.iata || c.ap.icao}` : "");
    case "contrail": return join("Contrails", cd.rising ? "at sunrise" : "at sunset", T ? `· ${ty}` : "");
    case "pushback": return join("Pushback", c.tags.includes("bridge") ? "· jet bridge retracting" : "", T ? `· ${ty}` : "");
  }
  return "";
}

export { TDZ, approachTime, crosswind, FT, KT };
