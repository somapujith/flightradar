// Shared helpers for the tour add-on: airport build state, runway inference for live traffic,
// sun state and caption text.
import { AIRLINE_NAMES, TYPE_NAMES, CATEGORY_INFO } from "../data/aircraftTypes.js";
import { sunElevation } from "../core/geo.js";
import { angDiff, rwyFrame, R2D } from "./math.js";

const RF = { along: 0, cross: 0 };

export function makeContext(R) {
  const ctx = R.ctx;
  const D = {
    R, ctx, viewer: R.viewer, scene: R.viewer.scene,
    get layer() { return ctx.layer; }, get fleet() { return ctx.fleet; }, get airports() { return ctx.airports; },
    get apMgr() { return ctx.apMgr; }, get camCtl() { return ctx.camCtl; }, get sim() { return ctx.sim; }, get env() { return ctx.env; },
    get api() { return R.api || null; },

    envTime() { const env = ctx.env; return env?.time || Date.now() + (env?.offsetHours || 0) * 3600e3; },
    sunAt(lat, lon) { return sunElevation(D.envTime(), lat, lon); },
    extentOf(ap) {
      const f = ctx.camCtl?.constructor?.airportExtent;
      return f ? f(ap) : { lat: ap.lat, lon: ap.lon, r: 1800 };
    },
    layoutOf(ap) { return ctx.layoutStore?.get(ap.icao) || ctx.apMgr?.sceneFor(ap.icao)?.layout || null; },
    /** 0 = nothing, 1 = layout cached (OSM), 2 = 3D scene built, 3 = built from real OSM data */
    builtLevel(ap) {
      if (!ap) return 0;
      const sc = ctx.apMgr?.sceneFor(ap.icao);
      if (sc?.layout) return sc.layout.synthetic ? 2 : 3;
      return ctx.layoutStore?.get(ap.icao) ? 1 : 0;
    },
    camLatLon() {
      const c = R.viewer.scene.camera.positionCartographic;
      return { lat: c.latitude * R2D, lon: c.longitude * R2D, h: c.height };
    },

    /** Runway end an airborne aircraft is lined up with (sim: exact plan; live: inferred). */
    arrivalInfo(e) {
      const ac = e.ac;
      if (ac.kind === "sim") {
        if (!ac.arrEnd || !ac.dest) return null;
        const ph = e.phase_;
        if (ph !== "Final approach" && ph !== "Approach" && ph !== "Descending" && ph !== "Landing rollout") return null;
        return endInfo(e, ac.arrEnd, ac.dest, 30000);
      }
      const near = ctx.airports.nearby(e.lat, e.lon, 24000, 1);
      let best = null;
      for (const { ap } of near) {
        for (const rw of ap.runways) {
          if (rw.lenM < 900) continue;
          for (const end of rw.ends) {
            const r = endInfo(e, end, ap, 22000);
            if (r && (!best || r.dist < best.dist)) best = r;
          }
        }
      }
      return best;
    },

    /** Runway end a ground aircraft is rolling on (live) — {ap, end, along, len} or null */
    runwayOf(e) {
      const near = ctx.airports.nearby(e.lat, e.lon, 6000, 1);
      for (const { ap } of near) {
        for (const rw of ap.runways) {
          for (const end of rw.ends) {
            if (Math.abs(angDiff(e.hdg, end.hdg)) > 12) continue;
            rwyFrame(end, e.lat, e.lon, RF);
            if (Math.abs(RF.cross) < 45 + (rw.widthM || 45) / 2 && RF.along > -150 && RF.along < rw.lenM + 100) {
              return { ap, end, along: RF.along, len: rw.lenM };
            }
          }
        }
      }
      return null;
    },

    nearestAirport(lat, lon, r = 8000) { return ctx.airports.nearest(lat, lon, r, 1)?.ap || null; },

    describe(e) {
      const ac = e.ac, m = ac.meta || {};
      const cs = m.cs || m.fl || m.reg || String(ac.id).toUpperCase();
      const fl = m.fl && m.fl !== cs ? m.fl : m.reg && m.reg !== cs ? m.reg : "";
      const airline = AIRLINE_NAMES[m.al] || "";
      const type = TYPE_NAMES[m.type] || m.type || CATEGORY_INFO[ac.category]?.name || "";
      const apName = code => {
        if (!code) return "";
        const ap = ctx.airports.get(code);
        return ap ? `${ap.iata || ap.icao} ${shortCity(ap.city)}` : code;
      };
      const from = apName(m.from || ac.origin?.iata || ac.origin?.icao), to = apName(m.to || ac.dest?.iata || ac.dest?.icao);
      return { cs, fl, airline, type, from, to, heavy: ac.category === "heavy", cat: ac.category };
    },

    sunLabel(el) {
      if (el < -6) return "Night";
      if (el < -0.8) return "Blue hour";
      if (el < 9) return "Golden hour";
      return "Daylight";
    },
    utcString() {
      const d = new Date(D.envTime());
      return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}Z`;
    },
    apLabel(ap) { return ap ? `${shortName(ap)}` : ""; },
  };
  return D;
}

function endInfo(e, end, ap, maxD) {
  if (Math.abs(angDiff(e.hdg, end.hdg)) > 24) return null;
  rwyFrame(end, e.lat, e.lon, RF);
  const dist = -RF.along;
  if (dist < -2500 || dist > maxD) return null;
  if (Math.abs(RF.cross) > 350 + Math.max(0, dist) * 0.05) return null;
  return { ap, end, dist, cross: RF.cross };
}

export function shortCity(c) { return String(c || "").split(/[,/(]/)[0].trim(); }
export function shortName(ap) {
  const n = String(ap.name || ap.icao).replace(/\s+(International|Intl\.?|Regional)?\s*Airport$/i, "").replace(/\s+Airport$/i, "");
  return n;
}
export function fmtNum(n) { return Math.round(n).toLocaleString("en-US"); }
export function fmtEta(s) {
  if (!Number.isFinite(s)) return "—";
  s = Math.max(0, Math.round(s));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${s}s`;
}

