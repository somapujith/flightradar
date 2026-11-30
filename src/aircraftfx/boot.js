// AeroScope add-on: atmospheric effects around aircraft - contrails at cruise, wingtip / flap-tip
// vortex condensation, engine heat haze, tyre smoke at touchdown, runway spray. Fully automatic
// (no UI); budgets follow the shared quality tier. Self-installs once the radar context exists.
// Debug handle: window.__aircraftfx (stats, CFG, TIERS, setEnabled, weather, sun).
import { AircraftFX, CFG, TIERS } from "./system.js";
import { STAGE_NAME } from "./haze.js";

const poll = setInterval(() => {
  const R = window.__radar;
  if (R?.ctx?.layer && R.ctx.fleet && R.viewer?.scene) { clearInterval(poll); install(R); }
}, 300);

function install(R) {
  let fx;
  try { fx = new AircraftFX(R); } catch (e) { console.warn("[aircraftfx] not available:", e?.message || e); return; }
  const scene = R.viewer.scene;
  let errors = 0, offUntil = 0;
  scene.preUpdate.addEventListener(() => {
    if (offUntil && performance.now() < offUntil) return;
    if (offUntil) { offUntil = 0; fx.setEnabled(true); }
    try { fx.update(Date.now()); }
    catch (e) {
      // never take the frame down: back off, and give up after repeated failures
      errors++;
      console.warn("[aircraftfx] update failed:", String(e?.stack || e).split("\n").slice(0, 3).join(" | "));
      fx.setEnabled(false);
      offUntil = errors < 4 ? performance.now() + 3000 * errors : Infinity;
    }
  });
  // A render error stops Cesium's loop. If our draw commands could be involved (they were drawn in
  // the failing frame), switch the effects off for a while and restart rendering.
  // Only errors that are ours count: thrown from this chunk, or a shader / program failure while
  // our commands were drawn (other add-ons' errors are left to them).
  const self = import.meta.url.split("/").pop().split("?")[0];
  scene.renderError.addEventListener((_s, err) => {
    const drawn = fx.trails.stats.trails > 0 || fx.particles.stats.drawn > 0 || fx.haze.n > 0;
    const txt = `${err?.message || ""}\n${err?.stack || ""}`;
    const ours = (self && txt.includes(self)) || (drawn && /shader|compile|link|program/i.test(err?.message || ""));
    if (!ours) return;
    errors++;
    console.warn("[aircraftfx] render error with effects active - effects paused", err?.message || err);
    fx.setEnabled(false);
    fx.haze.disable();
    offUntil = errors < 4 ? performance.now() + 5000 * errors : Infinity;
    setTimeout(() => {
      document.querySelectorAll(".cesium-widget-errorPanel").forEach(el => el.remove());
      R.viewer.useDefaultRenderLoop = true;
    }, 30);
  });
  window.__aircraftfx = {
    fx, CFG, TIERS, STAGE_NAME,
    get stats() {
      const s = fx.stats;
      return { ...s, tier: fx.tier, enabled: fx.enabled, trails: fx.trails.stats.trails, commits: fx.trails.stats.commits,
        particles: fx.particles.used, spawned: fx.particles.stats.spawned, alive: fx.particles.alive, plumes: fx.haze.n, weather: { ...fx.atmo.w } };
    },
    setEnabled: v => fx.setEnabled(!!v),
    /** live particles by kind (debug) */
    census() {
      const P = fx.particles, d = P.data, out = {}, t = P.time;
      for (let i = 0; i < P.used; i++) {
        const o = i * 16, age = t - d[o + 3];
        if (d[o + 3] < P.minBirth || age < 0 || age > d[o + 7]) continue;
        const k = d[o + 12] | 0;
        const c = out[k] || (out[k] = { n: 0, a: 0, s1: 0 });
        c.n++; c.a += d[o + 13]; c.s1 += d[o + 9];
      }
      for (const c of Object.values(out)) { c.a = +(c.a / c.n).toFixed(3); c.s1 = +(c.s1 / c.n).toFixed(2); }
      return { t: +t.toFixed(1), head: P.head, used: P.used, limit: P.limit, touches: fx.stats.touches || 0, kinds: out };
    },
    slots: () => fx.trails.slots.filter(s => s.used).map(s => ({ id: s.id, n: s.count, alive: +s.alive.toFixed(2), rel: s.releasing,
      s: +(s.q?.s ?? 0).toFixed(2), life: Math.round(s.q?.life ?? 0), spread: +(s.q?.spread ?? 0).toFixed(2), rhi: +(s.q?.rhi ?? 0).toFixed(2), T: Math.round(s.q?.T ?? 0) })),
    near: () => fx.near.map(e => { const st = fx.states.get(e.ac.id); return { id: e.ac.id, d: Math.round(Math.sqrt(e.d2)), ph: st?.phase, pw: +(st?.power ?? 0).toFixed(2), agl: Math.round(st?.agl ?? 0), gs: Math.round(e.gs), s: +(st?.F.s ?? 0).toFixed(2), fx: e.fx?.phase }; }),
    /** force local weather for testing: { rain, wetness, fog, tempC, windKt, windDir, cloudBaseM, cloudCover, dewPointC } or null */
    weather: o => { fx.atmo.override = o ? { ...o } : null; fx.atmo.update(Date.now()); return fx.atmo.w; },
    /** set the scene clock so the sun stands at `elev` degrees at a location (test helper) */
    sun(elev, lat, lon, rising = false) {
      const env = R.ctx.env;
      const fp = R.ctx.apMgr?.focusPoint || {};
      lat = lat ?? fp.lat ?? 51.47; lon = lon ?? fp.lon ?? -0.46;
      const el = h => sunElev(Date.now() + h * 3600e3, lat, lon);
      let best = 0, bestErr = Infinity;
      for (let h = -24; h <= 24; h += 0.05) {
        const a = el(h), b = el(h + 0.05);
        if (rising ? b < a : b > a) continue;
        const err = Math.abs(a - elev);
        if (err < bestErr) { bestErr = err; best = h; }
      }
      env.offsetHours = best;
      if (R.state) R.state.timeOffset = best;
      return { offsetHours: +best.toFixed(2), elev: +el(best).toFixed(2) };
    },
  };
}

function sunElev(ms, lat, lon) {
  const D2R = Math.PI / 180, n360 = a => ((a % 360) + 360) % 360;
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const g = n360(357.529 + 0.98560028 * d) * D2R;
  const q = n360(280.459 + 0.98564736 * d);
  const L = n360(q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * D2R;
  const e = (23.439 - 0.00000036 * d) * D2R;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = n360(280.46061837 + 360.98564736629 * d);
  const ha = (gmst + lon) * D2R - ra;
  const la = lat * D2R;
  return Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha)) / D2R;
}
