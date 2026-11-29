// AeroScope sound add-on: procedural, spatial soundscape (Web Audio only - no audio files).
// Nearby aircraft engines (HRTF-panned, Doppler, spool), wind / rain / thunder, airport ambience,
// cockpit hum. Starts MUTED; the AudioContext is only created after a user gesture.
// Debug / control handle: window.__audio
import { AudioEngine, EngineVoice, Ambience } from "./synth.js";
import { MAX_RANGE, clamp, smoothstep, thrustOf, profileOf, voiceParams, dopplerFactor, selectTargets, windLevel, rainLevel, parseWeather } from "./model.js";
import { mountToggle } from "./ui.js";

const KEY_MUTED = "aeroscope.audio.muted", KEY_VOL = "aeroscope.audio.volume";
const N_VOICES = 4, N_HRTF = 2, TICK_MS = 66; // ~15 Hz control rate
const D2R = Math.PI / 180;

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

const S = {
  muted: store.get(KEY_MUTED) !== "0", // default muted until the user opts in
  volume: clamp(parseFloat(store.get(KEY_VOL) ?? "0.7") || 0.7, 0, 1),
  eng: null, voices: [], amb: null, ui: null, R: null,
  hidden: document.hidden, idle: false, quietSince: 0, wantRun: false,
  lastTick: 0, lastWx: 0, wx: null, nextThunder: 0,
  camPrev: null, camVel: { x: 0, y: 0, z: 0 }, camSpeed: 0,
  accel: new Map(), stats: { ticks: 0, ms: 0, active: 0 }, levels: {},
};

const poll = setInterval(() => {
  const R = window.__radar;
  if (R?.ctx?.layer && R.viewer && R.Cesium) { clearInterval(poll); try { install(R); } catch (e) { console.error("[audio] install failed", e); } }
}, 300);

function install(R) {
  S.R = R;
  S.ui = mountToggle({ muted: S.muted, volume: S.volume, onToggle: setMuted, onVolume: setVolume });
  // the dock may be re-rendered / styled later by the HUD: re-check placement a few times
  let n = 0; const re = setInterval(() => { S.ui.place(); if (++n > 10) clearInterval(re); }, 1500);
  if (!S.muted) armGesture();
  document.addEventListener("visibilitychange", () => { S.hidden = document.hidden; syncRun(); });
  document.addEventListener("keydown", e => {
    const t = e.target;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable) return;
    if (e.key === "m" || e.key === "M") { setMuted(!S.muted); S.ui.set(S.muted, false); }
  });
  R.api?.on?.("select", id => { if (id && S.eng && running()) S.eng.blip(true); });
  R.viewer.scene.preUpdate.addEventListener(onFrame);
  window.__audio = {
    get state() { return { muted: S.muted, volume: S.volume, ctx: S.eng?.ctx.state ?? "none", idle: S.idle, hidden: S.hidden, voices: S.voices.map(v => v.id), levels: { ...S.levels }, wx: S.wx, stats: { ...S.stats } }; },
    setMuted: m => { setMuted(!!m); S.ui.set(S.muted, false); },
    setVolume,
    thunder: km => S.eng?.thunder(km ?? 3),
    voices: () => S.voices.map(v => ({ id: v.id, out: +v.out.gain.value.toFixed(4), whineHz: Math.round(v.whine.frequency.value), roar: +v.roarG.gain.value.toFixed(3), thump: +v.thumpAmt.gain.value.toFixed(3), buzz: +v.buzzG.gain.value.toFixed(3), air: Math.round(v.air.frequency.value), rate: +v.noise.playbackRate.value.toFixed(3), T: v.T == null ? null : +v.T.toFixed(2) })),
    _classes: { AudioEngine, EngineVoice, Ambience },
    _S: S,
    _bench(n = 200) { const t0 = performance.now(); for (let i = 0; i < n; i++) tick(performance.now(), TICK_MS / 1000, TICK_MS / 1000); return (performance.now() - t0) / n; },
  };
}

const running = () => S.eng && S.eng.ctx.state === "running";

function armGesture() {
  const go = () => { window.removeEventListener("pointerdown", go, true); window.removeEventListener("keydown", go, true); if (!S.muted) start(); };
  window.addEventListener("pointerdown", go, true);
  window.addEventListener("keydown", go, true);
  S.ui?.set(false, true);
}

function start() {
  if (!S.eng) {
    try {
      S.eng = new AudioEngine();
      for (let i = 0; i < N_VOICES; i++) S.voices.push(new EngineVoice(S.eng));
      S.amb = new Ambience(S.eng);
    } catch (e) { console.warn("[audio] Web Audio unavailable", e); S.eng = null; return; }
  }
  S.idle = false; S.quietSince = 0;
  syncRun();
  S.ui?.set(S.muted, false);
}

function setMuted(m) {
  S.muted = m;
  store.set(KEY_MUTED, m ? "1" : "0");
  if (!m) { start(); S.eng?.blip(true); } else syncRun();
}

function setVolume(v) {
  S.volume = clamp(v, 0, 1);
  store.set(KEY_VOL, String(Math.round(S.volume * 100) / 100));
  if (S.eng && S.wantRun) S.eng.setVolume(S.volume * S.volume * 1.2, 0.08); // perceptual curve
}

let suspendTimer = 0;
function syncRun() {
  const eng = S.eng;
  if (!eng) return;
  const want = !S.muted && !S.hidden && !S.idle;
  S.wantRun = want;
  clearTimeout(suspendTimer);
  if (want) {
    if (eng.ctx.state !== "running") eng.ctx.resume().catch(() => {});
    eng.setVolume(S.volume * S.volume * 1.2, 0.25);
  } else {
    eng.setVolume(0, 0.08); // fade, then suspend (no CPU while muted / hidden / silent)
    suspendTimer = setTimeout(() => { if (!S.wantRun && eng.ctx.state === "running") eng.ctx.suspend().catch(() => {}); }, 450);
  }
}

// --------------------------------------------------------------------------- control loop
const tmp = { x: 0, y: 0, z: 0 }, u = { x: 0, y: 0, z: 0 }, vS = { x: 0, y: 0, z: 0 }, vp = {};

// preUpdate hook: fully guarded so an audio problem can never stop Cesium's render loop
let lastErr = 0;
function onFrame() {
  try { frame(); } catch (e) {
    const t = performance.now();
    if (t - lastErr > 5000) { lastErr = t; console.error("[audio]", e); } // rate-limited
  }
}

function frame() {
  const pnow = performance.now();
  if (pnow - S.lastTick < TICK_MS) return;
  const gap = (pnow - (S.lastTick || pnow)) / 1000;
  if (!(gap > 0) || gap > 2) S.camPrev = null; // long stall / first tick: don't derive camera velocity from it
  const dt = Math.min(0.5, gap) || TICK_MS / 1000;
  S.lastTick = pnow;
  if (!S.eng || S.muted || S.hidden) { S.camPrev = null; return; } // zero work while muted
  const t0 = performance.now();
  tick(pnow, dt, gap);
  const st = S.stats; st.ticks++; st.ms = st.ms * 0.95 + (performance.now() - t0) * 0.05;
}

function tick(pnow, dt, gap) {
  const { R, eng, amb } = S;
  const { viewer, ctx } = R;
  const cam = viewer.scene.camera;
  const cp = cam.positionWC, dir = cam.directionWC, up = cam.upWC, right = cam.rightWC;
  const camH = cam.positionCartographic.height;
  // camera velocity (finite difference, teleports ignored, smoothed)
  if (S.camPrev) {
    const vx = (cp.x - S.camPrev.x) / gap, vy = (cp.y - S.camPrev.y) / gap, vz = (cp.z - S.camPrev.z) / gap;
    const sp = Math.hypot(vx, vy, vz), ok = sp < 1500, k = 1 - Math.exp(-dt / 0.25);
    S.camVel.x += ((ok ? vx : 0) - S.camVel.x) * k; S.camVel.y += ((ok ? vy : 0) - S.camVel.y) * k; S.camVel.z += ((ok ? vz : 0) - S.camVel.z) * k;
    S.camSpeed = Math.hypot(S.camVel.x, S.camVel.y, S.camVel.z);
  } else S.camPrev = { x: 0, y: 0, z: 0 };
  S.camPrev.x = cp.x; S.camPrev.y = cp.y; S.camPrev.z = cp.z;

  if (pnow - S.lastWx > 1000) { S.lastWx = pnow; try { S.wx = parseWeather(window.__weather); } catch { S.wx = null; } }
  const wx = S.wx || { rain: 0, wind: 0, thunder: false };

  const camCtl = ctx.camCtl;
  const cockpit = camCtl?.mode === "cockpit";
  const ownId = cockpit ? camCtl.targetId : null;
  const entries = ctx.layer.entries;
  const tSec = pnow / 1000;

  // --- aircraft voices
  const thrustFor = e => thrustOf(e, accelOf(e, tSec));
  const keep = new Set();
  for (const v of S.voices) if (v.id != null && !v.releaseAt) keep.add(v.id);
  const targets = camH < MAX_RANGE * 3 ? selectTargets(entries, N_VOICES, ownId, thrustFor, MAX_RANGE, keep) : [];
  const want = new Map(targets.map(x => [x.e.ac.id, x]));
  for (const v of S.voices) {
    if (v.id != null && !want.has(v.id) && !v.releaseAt) v.release(tSec);
    if (v.releaseAt && tSec - v.releaseAt > 0.7) v.free();
  }
  let rank = 0;
  for (const [id, tg] of want) {
    const back = S.voices.find(v => v.id === id);
    if (back) { back.releaseAt = 0; rank++; continue; } // came back while fading out: just fade in again
    const free = S.voices.find(v => v.id == null);
    if (free) free.assign(id, profileOf(tg.e.ac.category), rank < N_HRTF); // HRTF for the loudest two only
    rank++;
  }
  // while the context is suspended (idle), don't queue automation events: they would pile up on a frozen clock
  const live = eng.ctx.state === "running";
  let active = 0;
  for (const v of S.voices) {
    if (v.id == null || v.releaseAt) continue;
    const tg = want.get(v.id);
    if (!tg) continue;
    active++;
    if (!live) continue;
    const e = tg.e;
    tmp.x = e.pos.x - cp.x; tmp.y = e.pos.y - cp.y; tmp.z = e.pos.z - cp.z;
    const d = Math.max(1, Math.hypot(tmp.x, tmp.y, tmp.z));
    u.x = -tmp.x / d; u.y = -tmp.y / d; u.z = -tmp.z / d; // source -> listener
    // aircraft velocity in ECEF from heading / ground speed / vertical speed
    const la = (e.lat ?? 0) * D2R, lo = (e.lon ?? 0) * D2R, h = (e.hdg ?? 0) * D2R;
    const sla = Math.sin(la), cla = Math.cos(la), slo = Math.sin(lo), clo = Math.cos(lo);
    const sh = Math.sin(h), ch = Math.cos(h);
    const fx = -slo * sh + -sla * clo * ch, fy = clo * sh + -sla * slo * ch, fz = cla * ch; // nose (horizontal)
    const gs = e.gs || 0, vsp = e.vs || 0;
    vS.x = fx * gs + cla * clo * vsp; vS.y = fy * gs + cla * slo * vsp; vS.z = fz * gs + sla * vsp;
    const front = fx * u.x + fy * u.y + fz * u.z;
    const dop = dopplerFactor(u, vS, S.camVel);
    // engine spool (slow up, a bit quicker down)
    if (v.fresh || v.T == null) v.T = tg.T;
    else v.T += (tg.T - v.T) * (1 - Math.exp(-dt / (tg.T > v.T ? 2.2 : 1.6)));
    const prof = profileOf(e.ac.category);
    voiceParams(prof, v.T, d, front, dop, vp);
    vp.dop = dop;
    if (cockpit) vp.level *= 0.55; // heard through the fuselage
    const fresh = v.fresh;
    v.apply(vp, 0.12);
    // camera-local direction for the HRTF panner (listener sits at origin facing -z)
    const lx = tmp.x * right.x + tmp.y * right.y + tmp.z * right.z;
    const ly = tmp.x * up.x + tmp.y * up.y + tmp.z * up.z;
    const lz = -(tmp.x * dir.x + tmp.y * dir.y + tmp.z * dir.z);
    const ln = Math.max(1e-6, Math.hypot(lx, ly, lz));
    v.setPos((lx / ln) * 2, (ly / ln) * 2, (lz / ln) * 2, fresh);
  }
  S.stats.active = active;
  if (S.accel.size > 64) for (const [id, a] of S.accel) if (tSec - a.t > 5) S.accel.delete(id);

  // --- ambience
  let own = null, ownT = 0;
  if (cockpit && ownId != null) { own = entries.get(ownId); ownT = own ? thrustFor(own) ?? 0 : 0; }
  const lv = S.levels;
  lv.wind = windLevel(camH, wx.wind, cockpit ? 0 : S.camSpeed) * (cockpit ? 0.2 : 1);
  lv.rain = rainLevel(wx.rain, camH) * (cockpit ? 0.45 : 1);
  lv.airport = cockpit ? 0 : airportLevel(ctx, cam, camH);
  lv.cockpit = cockpit && own ? 1 : 0;
  if (live) amb.update({ wind: lv.wind, rain: lv.rain, airport: lv.airport, cockpit: lv.cockpit, ckThrust: ownT, ckSpeed: own?.gs ?? 0 }, dt);
  if (active > 0 || lv.airport > 0.001) eng.useReverb(eng.now);
  eng.reverbTick(eng.now);

  // --- thunder: follow the weather add-on's lightning strikes (sound arrives d/343 s after the flash);
  // without strike info fall back to a random schedule
  const strike = window.__weather?.sys?.lastStrike;
  if (wx.thunder && camH < 15000) {
    if (typeof strike === "number") {
      if (S.lastStrike == null) S.lastStrike = strike;
      else if (strike !== S.lastStrike) {
        S.lastStrike = strike;
        if (tSec - (S.lastBoom || 0) > 4) { // not every flash gets its own rumble
          const km = 1 + Math.random() * 8;
          S.lastBoom = tSec;
          S.pendingThunder = { at: tSec + Math.min(km * 2.9, 12), km };
        }
      }
      S.nextThunder = S.pendingThunder ? S.pendingThunder.at : 0;
    } else if (!S.nextThunder) S.nextThunder = tSec + 4 + Math.random() * 12;
    else if (tSec > S.nextThunder) { S.pendingThunder = { at: tSec, km: 1 + Math.random() * 9 }; S.nextThunder = tSec + 9 + Math.random() * 28; }
    if (S.pendingThunder && tSec >= S.pendingThunder.at && live) { eng.thunder(S.pendingThunder.km); S.pendingThunder = null; }
  } else { S.nextThunder = 0; S.pendingThunder = null; }

  // --- idle suspend: nothing audible for 3 s -> suspend the context (resume as soon as something is)
  const audible = active > 0 || lv.wind > 0.004 || lv.rain > 0.004 || lv.airport > 0.004 || lv.cockpit > 0 || (S.nextThunder && S.nextThunder - tSec < 2);
  if (audible) { S.quietSince = 0; if (S.idle) { S.idle = false; syncRun(); } }
  else if (!S.idle) {
    if (!S.quietSince) S.quietSince = tSec;
    else if (tSec - S.quietSince > 3) { S.idle = true; syncRun(); }
  }
}

function accelOf(e, tSec) {
  const id = e.ac?.id;
  let a = S.accel.get(id);
  if (!a) { S.accel.set(id, (a = { gs: e.gs || 0, t: tSec, a: 0 })); return 0; }
  const dt = tSec - a.t;
  if (dt > 0.4) { a.a += (((e.gs || 0) - a.gs) / dt - a.a) * 0.5; a.gs = e.gs || 0; a.t = tSec; }
  return a.a;
}

// nearest *built* (layout loaded) airport, camera within ~6 km and low
function airportLevel(ctx, cam, camH) {
  const scenes = ctx.apMgr?.scenes;
  if (!scenes || camH > 4000) return 0;
  const c = cam.positionCartographic, lat = c.latitude, lon = c.longitude;
  let best = 0;
  for (const sc of scenes.values()) {
    if (!sc?.scene?.layout || !sc.ap) continue;
    const ap = sc.ap, la = ap.lat * D2R, lo = ap.lon * D2R;
    const x = (lo - lon) * Math.cos((la + lat) / 2), y = la - lat;
    const d = Math.hypot(x, y) * 6371000;
    const agl = camH - (ap.elevM || 0);
    const l = (1 - smoothstep(2500, 7000, d)) * (1 - smoothstep(350, 2500, agl));
    if (l > best) best = l;
  }
  return best;
}
