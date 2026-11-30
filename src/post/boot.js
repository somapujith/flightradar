// AeroScope add-on: clean, cinematic image. Fully automatic (no buttons):
//   built-ins  MSAA (tiered), HDR + PBR-neutral tonemapping with day / night exposure, FXAA
//              (without TAA), close-range ambient occlusion, thresholded HDR bloom (builtins.js)
//   aero-12-taa         temporal anti-aliasing, high / ultra                 (taa.js)
//   aero-30-shafts      god rays + occlusion-aware lens flare                (lens.js)
//   aero-40-dof         drone-cam depth of field on the followed aircraft    (cine.js)
//   aero-45-motionblur  camera-motion blur (drone cam, camera flights)       (cine.js)
//   aero-50-grade       time-of-day colour grade, drone-cam vignette, dither (grade.js)
//   drone-cam shake     turbulence / approach / touchdown buffeting           (shake.js)
// It also keeps every "aero-<order>-<name>" stage in order as others add theirs (order.js).
// Scales with core/quality.js; compiles its programs in the background (core/prewarm.js).
// Automation / debug surface: window.__post (no UI).
import { Cartographic } from "cesium";
import { quality } from "../core/quality.js";
import { installOrder } from "./order.js";
import { Builtins } from "./builtins.js";
import { Lens } from "./lens.js";
import { Cine } from "./cine.js";
import { Grade } from "./grade.js";
import { Shake } from "./shake.js";
import { Taa } from "./taa.js";
import { profile } from "./timing.js";

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

function install(R) {
  const viewer = R.viewer, scene = viewer.scene, col = scene.postProcessStages;
  const order = installOrder(scene);
  const builtins = new Builtins(viewer);
  builtins.setTier(quality.tier, quality.pref); // HDR on as early as possible: shaders compile once, in HDR
  const lens = new Lens(viewer);
  const cine = new Cine(viewer);
  const grade = new Grade(viewer);
  const shake = new Shake();
  const taa = new Taa(viewer);
  quality.on(t => builtins.setTier(t, quality.pref));

  const reduced = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
  const carto = new Cartographic();
  let ground = 0, groundT = 0, last = performance.now(), forced = null, bypass = false, warned = false;
  const f = { tier: 3, camH: 1e7, night: 0, sunElev: 0, space: 1, dio: 0, ill: 0, drone: null, cine: false, flight: 0, reduced: false, taa: false, bypass: false };
  const droneInfo = { id: null, entry: null, flying: false, len: 40 };

  scene.preRender.addEventListener(() => {
    const now = performance.now();
    const dt = Math.min(0.25, Math.max(0.001, (now - last) / 1000));
    last = now;
    try {
      const cam = scene.camera, env = R.ctx?.env;
      const c = cam.positionCartographic;
      if (now - groundT > 250) { // height above the ground (terrain), sampled at 4 Hz
        groundT = now;
        Cartographic.clone(c, carto);
        const g = c.height < 60000 ? scene.globe?.getHeight(carto) : undefined;
        ground = Number.isFinite(g) ? g : 0;
      }
      f.tier = quality.tier;
      f.camH = Math.max(1, c.height - ground);
      f.night = env?.night ?? 0;
      f.sunElev = env?.sunElev ?? 30;
      f.space = smooth(60000, 2.5e6, c.height);
      const dio = window.__diorama?.post;
      f.dio = dio?.main?.enabled ? Math.min(1, Math.max(0, dio.state?.strength ?? 1)) : 0;
      f.ill = Math.min(1, Math.max(0, window.__illustrate?.strength ?? 0));
      const T = R.tour, id = T?.droneId;
      const e = id ? R.ctx?.layer?.entry(id) : null;
      if (e) {
        droneInfo.id = id; droneInfo.entry = e; droneInfo.flying = !!T.droneCam?.flying;
        const meta = e.model && R.ctx.fleet?.[e.model._type];
        droneInfo.len = Math.max(20, Math.min(90, meta?.length || meta?.span || 45));
        f.drone = droneInfo;
      } else f.drone = null;
      f.cine = !!(T?.director?.active || T?.spot?.active);
      f.flight = cam._currentFlight || R.ctx?.camCtl?.blend || f.cine ? 1 : 0;
      f.reduced = reduced.matches;
      // drone-cam shake: hand the provider to the drone (src/tour/drone.js) once it exists
      const dc = T?.droneCam;
      if (dc && dc.offset !== shake.provider && dc.offset == null) dc.offset = shake.provider;
      // TAA first: it decides this frame's jitter, and FXAA (builtins) follows it
      f.bypass = bypass;
      taa.update(f);
      f.taa = taa.active;

      if (bypass) { // A/B comparisons: the stock look (LDR, no AO / bloom / lens / grade)
        if (scene.highDynamicRange) scene.highDynamicRange = false;
        for (const s of [col.ambientOcclusion, col.bloom, lens.stage, cine.dof, cine.motion, grade.stage]) if (s.enabled) s.enabled = false;
        if (!col.fxaa.enabled) col.fxaa.enabled = true;
        return;
      }
      builtins.update(f, dt);
      lens.update(f, dt);
      cine.update(f, dt);
      grade.update(f, dt);
      if (forced) for (const s of forced) if (!s.enabled) s.enabled = true;
    } catch (err) {
      if (!warned) { warned = true; console.warn("[post] frame", err); }
    }
  });

  // compile every program in the background (stages run at zero strength until linked, then the
  // per-frame logic decides again) so turning an effect on never hitches
  const warmList = () => [lens.stage, cine.dof, cine.motion, col.ambientOcclusion, col.bloom].filter(Boolean);
  const prewarm = async h => {
    forced = warmList();
    taa.forced = true; // its output pass links as a pass-through; the resolve program compiles in the background
    const t0 = performance.now();
    while (performance.now() - t0 < 15000) {
      await h.frames(2);
      const taaWarm = taa.prepare() && (!taa.stage || taa.stage.ready);
      if (forced.every(s => s.ready) && taaWarm) break;
    }
    forced = null;
    taa.forced = false;
  };
  try {
    if (window.__prewarm?.register) window.__prewarm.register("aero-post", prewarm, { priority: 5 });
    else (window.__prewarmQueue ||= []).push(["aero-post", prewarm, { priority: 5 }]);
  } catch (e) { console.warn("[post] prewarm", e); }

  window.__post = {
    builtins, lens, cine, grade, shake, taa, order, frame: f,
    setTonemapper: n => builtins.setTonemapper(n),
    /** A/B: true = stock image (LDR, no AO / bloom / TAA / lens / DOF / motion blur / grade / shake) */
    bypass(v) {
      bypass = !!v;
      shake.off = bypass;
      if (!bypass) { builtins.tier = -1; builtins.ao.on = false; builtins.setTier(quality.tier, quality.pref); grade.stage.enabled = true; }
      return bypass;
    },
    /** GPU ms per stage group (mode "stages") or per frame (mode "frame") */
    profile: opts => profile(viewer, {
      ao: col.ambientOcclusion, bloom: col.bloom, tonemap: col._tonemapping, fxaa: col.fxaa,
      ...Object.fromEntries(order.names().map(n => [n, col.getStageByName(n)]).filter(([n, s]) => n && s)),
    }, opts),
    state: () => ({
      tier: quality.tier, msaa: scene.msaaSamples, hdr: scene.highDynamicRange, tonemapper: builtins.tonemapperName, exposure: +builtins.exposure.toFixed(3),
      ao: { on: builtins.ao.on, k: +builtins.ao.strength.toFixed(3) }, bloom: { on: col.bloom.enabled, thr: +builtins.bloom.threshold.toFixed(2), k: +builtins.bloom.intensity.toFixed(3) },
      shafts: { on: lens.stage.enabled, shaft: +lens.shaft.toFixed(3), flare: +lens.flare.toFixed(3), sun: [+lens.sun.x.toFixed(3), +lens.sun.y.toFixed(3)], el: +lens.sunEl.toFixed(1) },
      dof: { on: cine.dof.enabled, k: +cine.dofK.toFixed(3), focus: Math.round(cine.focus), range: Math.round(cine.range) },
      motion: { on: cine.motion.enabled, k: +cine.mbK.toFixed(3) },
      taa: { on: taa.active, want: taa.want, warm: !!taa.warmDone, failed: taa.failed, fxaa: col.fxaa.enabled, objects: taa.objN, sharp: taa.sharp, feedback: taa.feedback.slice(), ...taa.stats },
      grade: Object.fromEntries(Object.entries(grade.v).map(([k, v]) => [k, +v.toFixed(3)])),
      shake: +shake.level.toFixed(3), stages: order.names(), frame: { ...f, drone: f.drone ? f.drone.id : null },
    }),
  };
}

let tries = 0;
(function wait() {
  const R = window.__radar;
  if (window.__post) return; // HMR / double import guard
  try { if (localStorage.getItem("aeroPost") === "0") return; } catch { /* storage blocked */ } // A/B kill switch
  if (!R?.viewer || !R.ctx?.env) { if (++tries < 4000) setTimeout(wait, 100); return; }
  try { install(R); } catch (e) { console.error("[post] install failed", e); }
})();
