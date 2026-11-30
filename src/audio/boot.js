// AeroScope sound add-on: procedural, spatial soundscape (Web Audio only - no audio files).
//  - aircraft: the loudest few nearby (voice budget per quality tier) as turbofan / turboprop / piston /
//    rotor voices driven by the aircraft layer's visual state (entry.fx: N1 spool, reversers, touchdown),
//    spatialised from the camera: retarded (emission-time) position, travel delay of engine changes and
//    events, Doppler, inverse-distance law + air absorption, HRTF for the nearest, smooth hand-overs
//  - events: take-off spool-up, reverse thrust after touchdown, tyre chirp, APU hum at the gate,
//    ground-ops bed at busy stands (ground-ops add-on)
//  - weather: wind + gust whooshes, rain, thunder delayed by the real distance to each lightning stroke,
//    everything muffled inside cloud; airport ambience; quiet high-altitude wind; cockpit hum
//  - drone cam: quiet squelched radio calls for the followed aircraft (ATC add-on phraseology / speech)
// Starts MUTED; the AudioContext is only created after a user gesture; suspended while hidden / silent.
// Main-thread work runs at a ~15 Hz control rate. Debug / control handle: window.__audio
import { AudioEngine, EngineVoice, ApuVoice, GroundOps, Ambience } from "./synth.js";
import {
  MAX_RANGE, REF_DIST, SPEED_OF_SOUND, KT, clamp, smoothstep, profileOf, engineState, voiceParams, dopplerFactor, retarded,
  airFc, rankTargets, windLevel, gustLevel, rainLevel, thunderParams, apuOn, historyAt, newHistory, pushHistory, readWeather,
} from "./model.js";
import { mountToggle } from "./ui.js";
import { DroneRadio } from "./radio.js";

const KEY_MUTED = "aeroscope.audio.muted", KEY_VOL = "aeroscope.audio.volume";
const TICK_MS = 66; // ~15 Hz control rate
const D2R = Math.PI / 180;
// voice budget per quality tier (low .. ultra): engine voices, of which HRTF-panned, APU voices
const TIERS = [{ voices: 2, hrtf: 0, apu: 1 }, { voices: 3, hrtf: 1, apu: 1 }, { voices: 4, hrtf: 2, apu: 2 }, { voices: 6, hrtf: 3, apu: 2 }];
const APU_RANGE = 450, GOPS_RANGE = 500, CHIRP_RANGE = 2500, THUNDER_MAX_ALT = 20000;
const CALM = { rain: 0, snow: 0, windKt: 0, gustKt: 0, thunder: false, fog: 0, inCloud: 0, cloudBaseM: null, snowCover: 0 };

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

const S = {
  muted: store.get(KEY_MUTED) !== "0", // default muted until the user opts in
  volume: clamp(parseFloat(store.get(KEY_VOL) ?? "0.7") || 0.7, 0, 1),
  eng: null, voices: [], apus: [], gops: null, amb: null, radio: null, ui: null, R: null,
  hidden: document.hidden, idle: false, quietSince: 0, wantRun: false, started: false,
  lastTick: 0, camPrev: null, camVel: { x: 0, y: 0, z: 0 }, camSpeed: 0,
  hist: new Map(), lastPrune: 0, lastScan: 0, apuWant: [], gopsT: null, groundH: 0, lastGround: 0,
  thunderQ: [], lastStrike: undefined, nextFakeThunder: 0, wx: CALM,
  stats: { ticks: 0, ms: 0, msMax: 0, active: 0, apu: 0, cands: 0 }, prof: null, levels: {}, log: [],
};
const log = (kind, o) => { S.log.push({ t: Date.now(), kind, ...o }); if (S.log.length > 60) S.log.splice(0, S.log.length - 60); };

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
  document.addEventListener("visibilitychange", () => { S.hidden = document.hidden; if (S.hidden) S.radio?.stop(); syncRun(); });
  document.addEventListener("keydown", e => {
    const t = e.target;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable) return;
    if (e.key === "m" || e.key === "M") { setMuted(!S.muted); S.ui.set(S.muted, false); }
  });
  R.api?.on?.("select", id => { if (id && S.eng && running()) S.eng.blip(true); });
  R.viewer.scene.preUpdate.addEventListener(onFrame);
  window.__audio = {
    get state() {
      return { muted: S.muted, volume: S.volume, ctx: S.eng?.ctx.state ?? "none", idle: S.idle, hidden: S.hidden, tier: tierOf(), voices: S.voices.filter(v => v.id != null).map(v => v.id),
        apu: S.apus.filter(a => a.id != null).map(a => a.id), gops: S.gopsT ? { d: Math.round(S.gopsT.d), n: S.gopsT.n } : null, levels: { ...S.levels }, wx: S.wx, stats: { ...S.stats },
        radio: S.radio ? { on: S.radio.enabled, id: S.radio.id, n: S.radio.n, speaking: S.radio.speaking } : null, thunderQ: S.thunderQ.map(q => ({ inMs: Math.round(q.at - Date.now()), km: +(q.dM / 1000).toFixed(2), real: q.real })) };
    },
    setMuted: m => { setMuted(!!m); S.ui.set(S.muted, false); },
    setVolume,
    get engine() { return S.eng; },
    get log() { return S.log.slice(); },
    get radioLog() { return S.radio?.log.slice() ?? []; },
    thunder: km => { const p = thunderParams((km ?? 3) * 1000); return p && S.eng ? S.eng.thunder(p, 0, 0) : null; },
    chirp: (lvl = 0.25) => S.eng?.chirp(lvl, 9000, 0, 0),
    voices: () => S.voices.filter(v => v.id != null).map(v => ({ id: v.id, kind: v.kind, out: +v.out.gain.value.toFixed(4), whineHz: Math.round(v.whine.frequency.value), roar: +v.roarG.gain.value.toFixed(3), roarFc: Math.round(v.roarLP.frequency.value), buzz: +v.buzzG.gain.value.toFixed(3), rumble: +v.rumbleG.gain.value.toFixed(3), air: Math.round(v.air.frequency.value), rate: +v.noise.playbackRate.value.toFixed(3), T: v.T == null ? null : +v.T.toFixed(2), rev: +v.rev.toFixed(2), d: Math.round(v.dbg?.d ?? 0), tau: +(v.dbg?.tau ?? 0).toFixed(2), dop: +(v.dbg?.dop ?? 1).toFixed(3), hrtf: v.panner.panningModel === "HRTF" })),
    _classes: { AudioEngine, EngineVoice, ApuVoice, GroundOps, Ambience },
    _S: S,
    profile(on = true) { S.prof = on ? {} : null; return on; },
    get prof() { return S.prof && Object.fromEntries(Object.entries(S.prof).map(([k, v]) => [k, { avg: +(v.ms / Math.max(1, v.n)).toFixed(4), max: +v.max.toFixed(2) }])); },
    _bench(n = 200) { if (!S.eng) return null; const t0 = performance.now(); for (let i = 0; i < n; i++) tick(performance.now(), TICK_MS / 1000, TICK_MS / 1000); return (performance.now() - t0) / n; },
  };
}

const running = () => S.eng && S.eng.ctx.state === "running";
const tierOf = () => { const t = window.__quality?.tier; return Number.isInteger(t) ? clamp(t, 0, 3) : 2; };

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
      S.amb = new Ambience(S.eng);
      S.radio = new DroneRadio(S.eng);
      S.radio.setVolume(S.volume);
    } catch (e) { console.warn("[audio] Web Audio unavailable", e); S.eng = null; return; }
  }
  S.idle = false; S.quietSince = 0;
  syncRun(!S.started ? 0.7 : 0.25); // first start: ~2 s fade-in
  S.started = true;
  S.ui?.set(S.muted, false);
}

function setMuted(m) {
  S.muted = m;
  store.set(KEY_MUTED, m ? "1" : "0");
  if (!m) { start(); S.eng?.blip(true); } else { S.radio?.stop(); syncRun(); }
}

function setVolume(v) {
  S.volume = clamp(v, 0, 1);
  store.set(KEY_VOL, String(Math.round(S.volume * 100) / 100));
  S.radio?.setVolume(S.volume);
  if (S.eng && S.wantRun) S.eng.setVolume(S.volume * S.volume * 1.2, 0.08); // perceptual curve
}

let suspendTimer = 0;
function syncRun(fadeTc = 0.25) {
  const eng = S.eng;
  if (!eng) return;
  const want = !S.muted && !S.hidden && !S.idle;
  S.wantRun = want;
  clearTimeout(suspendTimer);
  if (want) {
    if (eng.ctx.state !== "running") eng.ctx.resume().catch(() => {});
    eng.setVolume(S.volume * S.volume * 1.2, fadeTc);
  } else {
    eng.setVolume(0, 0.08); // fade, then suspend (no CPU while muted / hidden / silent)
    suspendTimer = setTimeout(() => { if (!S.wantRun && eng.ctx.state === "running") eng.ctx.suspend().catch(() => {}); }, 450);
  }
}

// --------------------------------------------------------------------------- control loop
const rel = { x: 0, y: 0, z: 0 }, u = { x: 0, y: 0, z: 0 }, vS = { x: 0, y: 0, z: 0 }, ret = { x: 0, y: 0, z: 0, d: 0, tau: 0 };
const vp = {}, st = { T: 0, rev: 0 }, ho = { rev: 0 };
const cands = [], candPool = [], apuC = [], near = [], keep = new Set(), want = new Map(), wantA = new Map();
const NEAR_MS = 500, NEAR_PAD = 600; // full entry scan at 2 Hz into a near list (aircraft move < 150 m in between)
const ambIn = { wind: 0, gust: 0, hi: 0, rain: 0, airport: 0, cockpit: 0, ckThrust: 0, ckSpeed: 0 };
const gopsIn = { level: 0, fc: 0, pan: 0, gpu: false, belt: false, hyd: false, tug: false };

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
  const ms = performance.now() - t0, s = S.stats;
  s.ticks++; s.ms = s.ms * 0.95 + ms * 0.05; s.msMax = Math.max(s.msMax * 0.995, ms);
}

// aircraft velocity (ECEF, m/s) from heading / ground speed / vertical speed; returns the nose unit
// vector (horizontal) in nose
const nose = { x: 0, y: 0, z: 0 };
function velocityOf(e, out) {
  const la = (e.lat ?? 0) * D2R, lo = (e.lon ?? 0) * D2R, h = (e.hdg ?? 0) * D2R;
  const sla = Math.sin(la), cla = Math.cos(la), slo = Math.sin(lo), clo = Math.cos(lo);
  const sh = Math.sin(h), ch = Math.cos(h);
  nose.x = -slo * sh + -sla * clo * ch; nose.y = clo * sh + -sla * slo * ch; nose.z = cla * ch;
  const gs = e.gs || 0, vsp = e.gnd ? 0 : (e.vs || 0);
  out.x = nose.x * gs + cla * clo * vsp; out.y = nose.y * gs + cla * slo * vsp; out.z = nose.z * gs + sla * vsp;
  return out;
}

let markT = 0;
function mark(k) {
  if (!S.prof) return;
  const t = performance.now(), p = S.prof[k] || (S.prof[k] = { ms: 0, n: 0, max: 0 });
  p.ms += t - markT; p.n++; p.max = Math.max(p.max, t - markT); markT = t;
}

function tick(pnow, dt, gap) {
  if (S.prof) markT = performance.now();
  const { R, eng, amb } = S;
  const { viewer, ctx } = R;
  const cam = viewer.scene.camera;
  const cp = cam.positionWC, dir = cam.directionWC, up = cam.upWC, right = cam.rightWC;
  const carto = cam.positionCartographic, camH = carto.height;
  const nowMs = Date.now(), tSec = pnow / 1000;
  // listener velocity. Riding with an aircraft (drone / chase / follow / cockpit): that aircraft's own
  // velocity - finite differences of a camera glued to a 1 Hz track jump at every track correction, and
  // with both moving at ~250 m/s the Doppler formula amplifies that noise ~5x. Otherwise: finite
  // difference (teleports ignored), smoothed.
  const camCtl0 = R.ctx.camCtl, m0 = camCtl0?.mode;
  const rideId = R.tour?.droneId ?? (m0 === "chase" || m0 === "follow" || m0 === "cockpit" ? camCtl0.targetId : null);
  const rideE = rideId != null ? R.ctx.layer.entries.get(rideId) : null;
  if (rideE && rideE.d2 > 0 && rideE.d2 < 25e6) {
    velocityOf(rideE, S.camVel);
    S.camSpeed = Math.hypot(S.camVel.x, S.camVel.y, S.camVel.z);
  } else if (S.camPrev) {
    const vx = (cp.x - S.camPrev.x) / gap, vy = (cp.y - S.camPrev.y) / gap, vz = (cp.z - S.camPrev.z) / gap;
    const sp = Math.hypot(vx, vy, vz), ok = sp < 1500, k = 1 - Math.exp(-dt / 0.45);
    S.camVel.x += ((ok ? vx : 0) - S.camVel.x) * k; S.camVel.y += ((ok ? vy : 0) - S.camVel.y) * k; S.camVel.z += ((ok ? vz : 0) - S.camVel.z) * k;
    S.camSpeed = Math.hypot(S.camVel.x, S.camVel.y, S.camVel.z);
  }
  if (!S.camPrev) S.camPrev = { x: 0, y: 0, z: 0 };
  S.camPrev.x = cp.x; S.camPrev.y = cp.y; S.camPrev.z = cp.z;
  // terrain under the camera (1 Hz) for the height above ground
  if (pnow - S.lastGround > 1000) {
    S.lastGround = pnow;
    try { const h = viewer.scene.globe?.getHeight?.(carto); if (Number.isFinite(h)) S.groundH = h; } catch { /* no terrain yet */ }
  }
  const agl = Math.max(0, camH - (camH < 9000 ? S.groundH : 0));
  let wx = CALM;
  try { wx = readWeather(window.__weatherState, window.__weather, nowMs) || CALM; } catch { wx = CALM; }
  S.wx = wx;

  const camCtl = ctx.camCtl;
  const cockpit = camCtl?.mode === "cockpit";
  const ownId = cockpit ? camCtl.targetId : null;
  const droneId = R.tour?.droneId ?? null;
  const riding = droneId != null || camCtl?.mode === "chase" || camCtl?.mode === "follow";
  const entries = ctx.layer.entries;
  const live = eng.ctx.state === "running";
  const B = TIERS[tierOf()];
  const scan = pnow - S.lastScan > 500; // APU / ground-ops scans at 2 Hz
  if (scan) S.lastScan = pnow;

  mark("pre");
  // --- per-aircraft pass: engine-state history (for the travel delay), touchdown events, candidates
  const max2 = camH < MAX_RANGE * 3 ? MAX_RANGE * MAX_RANGE : 0;
  cands.length = 0; apuC.length = 0;
  let nc = 0;
  if (pnow - (S.lastNear || 0) > NEAR_MS) { // the layer can hold thousands of entries: only the near ones per tick
    S.lastNear = pnow; near.length = 0;
    const r2 = (MAX_RANGE + NEAR_PAD) ** 2;
    if (max2) for (const e of entries.values()) if (e.d2 > 0 && e.d2 < r2) near.push(e);
  }
  mark("near");
  if (max2) for (const e of near) {
    if (!(e.d2 > 0 && e.d2 < max2)) continue; // d2 0: not sampled yet
    const ac = e.ac, id = ac?.id;
    if (id == null || id === ownId) continue;
    let h = S.hist.get(id);
    if (!h) { h = newHistory(); h.gs = e.gs || 0; h.at = tSec; h.a = 0; h.roll = 0; h.gnd = e.gnd; h.td = undefined; S.hist.set(id, h); }
    h.seen = tSec;
    // ground-speed derivative (take-off roll vs. roll-out), lightly smoothed
    const adt = tSec - h.at;
    if (adt > 0.3) { h.a += (((e.gs || 0) - h.gs) / adt - h.a) * 0.5; h.gs = e.gs || 0; h.at = tSec; }
    h.roll = e.gnd && h.a > 0.8 ? h.roll + dt : 0;
    const s = engineState(e, h.a, nowMs, h.roll, st);
    pushHistory(h, tSec, s ? s.T : -1, s ? s.rev : 0);
    touchdown(e, h, nowMs, cp, right, live);
    const d = Math.sqrt(e.d2);
    if (s) {
      const c = candPool[nc] || (candPool[nc] = { e: null, d: 0, T: 0, rev: 0, h: null, score: 0 });
      c.e = e; c.d = d; c.T = s.T; c.rev = s.rev; c.h = h; nc++;
      cands.push(c);
    } else if (scan && e.gnd && d < APU_RANGE && (e.gs || 0) < 0.6) {
      const prof = profileOf(ac.category);
      if (apuOn(id, prof)) apuC.push({ e, d, prof });
    }
  }
  S.stats.cands = cands.length;
  if (tSec - S.lastPrune > 2) { S.lastPrune = tSec; for (const [id, h] of S.hist) if (tSec - h.seen > 10) S.hist.delete(id); }

  mark("scan");
  // --- voice selection + hand-over (fade out the old, fade in the new; spare voices cover the fades)
  keep.clear(); want.clear();
  for (const v of S.voices) if (v.id != null && !v.releaseAt) keep.add(v.id);
  const targets = rankTargets(cands, B.voices, keep, droneId);
  for (const t of targets) want.set(t.e.ac.id, t);
  for (const v of S.voices) {
    if (v.id != null && !want.has(v.id) && !v.releaseAt) v.release(tSec);
    if (v.releaseAt && tSec - v.releaseAt > 1.4) v.free();
  }
  let rank = 0;
  for (const [id, tg] of want) {
    const back = S.voices.find(v => v.id === id);
    if (back) { back.releaseAt = 0; rank++; continue; } // came back while fading out: just fade in again
    let free = S.voices.find(v => v.id == null);
    if (!free && S.voices.length < B.voices + 2) S.voices.push((free = new EngineVoice(eng)));
    if (free) free.assign(id, profileOf(tg.e.ac.category), rank < B.hrtf); // HRTF for the nearest / loudest only
    rank++;
  }
  // while the context is suspended (idle), don't queue automation events: they would pile up on a frozen clock
  let active = 0;
  for (const v of S.voices) {
    if (v.id == null || v.releaseAt) continue;
    const tg = want.get(v.id);
    if (!tg) continue;
    active++;
    if (!live) continue;
    const e = tg.e, h = tg.h, prof = profileOf(e.ac.category);
    rel.x = e.pos.x - cp.x; rel.y = e.pos.y - cp.y; rel.z = e.pos.z - cp.z;
    velocityOf(e, vS);
    retarded(rel.x, rel.y, rel.z, vS.x, vS.y, vS.z, ret); // where the sound we hear now was emitted
    const d = Math.max(1, ret.d);
    u.x = -ret.x / d; u.y = -ret.y / d; u.z = -ret.z / d; // source -> listener
    const front = nose.x * u.x + nose.y * u.y + nose.z * u.z;
    const dop = dopplerFactor(u, vS, S.camVel);
    // engine state at emission time: thrust changes / reversers reach the listener d/c later
    const Td = historyAt(h, tSec - ret.tau, ho), revd = Td < 0 ? 0 : ho.rev;
    const target = Td < 0 ? 0 : Td;
    if (v.T == null) { v.T = target; v.rev = revd; }
    else {
      v.T += (target - v.T) * (1 - Math.exp(-dt / (target > v.T ? 1.5 : 1.2))); // spool: up slower than down
      v.rev += (revd - v.rev) * (1 - Math.exp(-dt / 0.5));
    }
    voiceParams(prof, v.T, v.rev, d, front, dop, e.gnd ? e.gs || 0 : 0, vp);
    if (Td < 0) vp.level = 0; // engines were off when this sound left
    if (prof.kind === "piston") vp.pulseF *= 1 + (Math.random() - 0.5) * 0.05; // uneven firing
    vp.dop = dop;
    if (cockpit) vp.level *= 0.55; // heard through the fuselage
    v.dbg = v.dbg || {}; v.dbg.d = d; v.dbg.tau = ret.tau; v.dbg.dop = dop;
    const fresh = v.fresh;
    v.apply(vp, 0.12);
    // camera-local direction for the panner (listener at the origin facing -z), from the emission point
    const lx = ret.x * right.x + ret.y * right.y + ret.z * right.z;
    const ly = ret.x * up.x + ret.y * up.y + ret.z * up.z;
    const lz = -(ret.x * dir.x + ret.y * dir.y + ret.z * dir.z);
    const ln = Math.max(1e-6, Math.hypot(lx, ly, lz));
    v.setPos((lx / ln) * 2, (ly / ln) * 2, (lz / ln) * 2, fresh);
  }
  S.stats.active = active;
  mark("voices");

  // --- APU hum at the gate (nearest parked aircraft whose APU runs)
  if (scan) { apuC.sort((a, b) => a.d - b.d); S.apuWant = apuC.slice(0, B.apu); }
  let apuN = 0;
  {
    wantA.clear();
    for (const a of S.apuWant) if (a.e.d2 > 0) wantA.set(a.e.ac.id, a);
    for (const a of S.apus) {
      if (a.id != null && !wantA.has(a.id) && !a.releaseAt) a.release(tSec);
      if (a.releaseAt && tSec - a.releaseAt > 4) a.free();
    }
    for (const [id, c] of wantA) {
      const back = S.apus.find(a => a.id === id);
      if (back) { back.releaseAt = 0; continue; }
      let free = S.apus.find(a => a.id == null);
      if (!free && S.apus.length < B.apu + 1) S.apus.push((free = new ApuVoice(eng)));
      if (free) free.assign(id, 5600 + (hashStr(id) % 1600));
    }
    for (const a of S.apus) {
      if (a.id == null || a.releaseAt) continue;
      const c = wantA.get(a.id);
      if (!c) continue;
      apuN++;
      if (!live) continue;
      const e = c.e, d = Math.max(1, Math.sqrt(e.d2));
      const lvl = 0.35 * c.prof.apu * Math.min(1, 25 / d) * (1 - smoothstep(APU_RANGE * 0.7, APU_RANGE, d)) * (cockpit ? 0.4 : 1);
      a.update(lvl, airFc(d), panOf(e.pos, cp, right, d));
    }
  }
  S.stats.apu = apuN;
  mark("apu");

  // --- ground operations at the busiest nearby stand (ground-ops add-on)
  if (scan) S.gopsT = camH < 3000 ? scanGroundOps(nowMs) : null;
  const G = S.gopsT;
  if (G || S.gops) {
    if (!S.gops && G) S.gops = new GroundOps(eng);
    if (live) {
      const e = G?.e;
      const d = e && e.d2 > 0 ? Math.max(1, Math.sqrt(e.d2)) : 1e9;
      const lvl = G ? 0.5 * Math.min(1, 30 / d) * (0.55 + 0.45 * Math.min(G.n, 4) / 4) * (1 - smoothstep(GOPS_RANGE * 0.7, GOPS_RANGE, d)) * (cockpit ? 0.3 : 1) : 0;
      gopsIn.level = lvl; gopsIn.fc = airFc(d); gopsIn.pan = e ? panOf(e.pos, cp, right, d) : 0;
      gopsIn.gpu = !!G?.gpu; gopsIn.belt = !!G?.belt; gopsIn.hyd = !!G?.hyd; gopsIn.tug = !!G?.tug;
      S.gops.update(gopsIn, tSec);
      S.levels.gops = lvl;
    }
  }

  mark("gops");
  // --- ambience
  let own = null, ownT = 0;
  if (cockpit && ownId != null) { own = entries.get(ownId); ownT = own ? (engineState(own, 0, nowMs, 0, st)?.T ?? 0) : 0; }
  const lv = S.levels;
  lv.wind = windLevel(agl, camH, wx.windKt, cockpit ? 0 : S.camSpeed, riding) * (cockpit ? 0.2 : 1);
  lv.gust = gustLevel(wx.windKt, wx.gustKt, agl) * (cockpit ? 0.2 : 1);
  lv.hi = smoothstep(4000, 10000, camH);
  lv.rain = rainLevel(wx.rain, camH, wx.cloudBaseM) * (cockpit ? 0.45 : 1);
  lv.airport = cockpit ? 0 : airportLevel(ctx, cam, camH) * (1 - 0.4 * clamp(ctx.env?.night || 0, 0, 1));
  lv.cockpit = cockpit && own ? 1 : 0;
  lv.muffle = clamp(wx.inCloud * 0.92 + wx.snow * 0.25 + wx.snowCover * 0.1 + wx.fog * 0.08, 0, 1);
  if (live) {
    ambIn.wind = lv.wind; ambIn.gust = lv.gust; ambIn.hi = lv.hi; ambIn.rain = lv.rain; ambIn.airport = lv.airport;
    ambIn.cockpit = lv.cockpit; ambIn.ckThrust = ownT; ambIn.ckSpeed = own?.gs ?? 0;
    S.ambDt = (S.ambDt || 0) + dt;
    if (S.stats.ticks & 1 || S.ambDt > 0.3) { amb.update(ambIn, S.ambDt, tSec); S.ambDt = 0; } // beds move slowly: ~7 Hz is plenty
    eng.setMuffle(lv.muffle);
  }
  if (active > 0 || lv.airport > 0.001) eng.useReverb(eng.now);
  eng.reverbTick(eng.now);

  // --- thunder: each lightning stroke of the weather add-on is heard d / 343 s later, d = the real
  // distance from the camera to the stroke (weather sys.lightning.cur); without stroke positions a
  // random 3-14 km; without the weather system at all, a random schedule while thunder is reported
  mark("amb");
  thunderTick(wx, camH, cp, right, nowMs, live);
  mark("thunder");

  // --- drone-cam radio
  try { S.radio.tick(droneId, droneId != null ? entries.get(droneId) : null, live && !S.muted && !S.hidden, nowMs); } catch (e) { if (!S.radioErr) { S.radioErr = true; console.warn("[audio] radio", e); } }

  mark("radio");
  // --- idle suspend: nothing audible for 3 s -> suspend the context (resume as soon as something is)
  let thunderSoon = false;
  for (const q of S.thunderQ) if (q.at - nowMs < 2500) thunderSoon = true;
  const audible = active > 0 || apuN > 0 || (lv.gops || 0) > 0.003 || lv.wind > 0.004 || lv.rain > 0.004 || lv.airport > 0.004 || lv.cockpit > 0 || thunderSoon || S.radio?.speaking;
  if (audible) { S.quietSince = 0; if (S.idle) { S.idle = false; syncRun(); } }
  else if (!S.idle) {
    if (!S.quietSince) S.quietSince = tSec;
    else if (tSec - S.quietSince > 3) { S.idle = true; syncRun(); }
  }
}

// camera-local stereo pan (-1 left .. 1 right) of a world point
function panOf(p, cp, right, d) {
  return clamp(((p.x - cp.x) * right.x + (p.y - cp.y) * right.y + (p.z - cp.z) * right.z) / Math.max(1, d), -1, 1);
}

// touchdown -> tyre chirp, heard d / c after the wheels hit the runway
function touchdown(e, h, nowMs, cp, right, live) {
  const fx = e.fx;
  let tdMs = 0;
  if (fx && fx.init && nowMs - (fx.t || 0) < 1500) {
    const td = fx.touchdownT || 0;
    if (h.td === undefined) h.td = td;
    else if (td > h.td) { h.td = td; if (nowMs - td < 3000) tdMs = td; }
  } else {
    if (h.td === undefined) h.td = 0;
    if (h.gnd === false && e.gnd && (e.gs || 0) > 50 * KT) tdMs = nowMs;
  }
  h.gnd = e.gnd;
  if (!tdMs || !live) return;
  const d = Math.sqrt(e.d2);
  if (d > CHIRP_RANGE) return;
  const prof = profileOf(e.ac?.category);
  const level = 0.3 * Math.sqrt(prof.loud) * Math.min(1, REF_DIST / Math.max(d, 1)) * (1 - smoothstep(CHIRP_RANGE * 0.6, CHIRP_RANGE, d));
  const when = S.eng.now + Math.max(0, d / SPEED_OF_SOUND - (nowMs - tdMs) / 1000);
  S.eng.chirp(level, airFc(d), panOf(e.pos, cp, right, d), when);
  log("chirp", { id: e.ac?.id, d: Math.round(d), delay: +(when - S.eng.now).toFixed(2), level: +level.toFixed(4) });
}

function thunderTick(wx, camH, cp, right, nowMs, live) {
  const sys = window.__weather?.sys;
  const ls = sys?.lastStrike;
  if (typeof ls === "number") {
    if (S.lastStrike === undefined) S.lastStrike = ls;
    else if (ls !== S.lastStrike) {
      S.lastStrike = ls;
      if (nowMs - ls < 4000 && camH < THUNDER_MAX_ALT) {
        const cur = sys.lightning?.cur;
        let dM, pan, real = false;
        if (cur?.pos && Number.isFinite(cur.pos.x) && Math.abs((cur.t0 || 0) - ls) < 250) {
          const dx = cur.pos.x - cp.x, dy = cur.pos.y - cp.y, dz = cur.pos.z - cp.z;
          dM = Math.hypot(dx, dy, dz); real = true;
          pan = clamp((dx * right.x + dy * right.y + dz * right.z) / Math.max(1, dM), -1, 1);
        } else { dM = 3000 + Math.random() * 11000; pan = (Math.random() - 0.5) * 1.2; }
        const p = thunderParams(dM);
        if (p && S.thunderQ.length < 6) S.thunderQ.push({ at: ls + p.delay * 1000, p, pan, flash: ls, dM, real });
        log("flash", { dM: Math.round(dM), real, delay: p ? +p.delay.toFixed(2) : null, audible: !!p });
      }
    }
  } else if (wx.thunder && camH < 15000) {
    if (!S.nextFakeThunder) S.nextFakeThunder = nowMs + 4000 + Math.random() * 12000;
    else if (nowMs > S.nextFakeThunder) {
      S.nextFakeThunder = nowMs + 9000 + Math.random() * 28000;
      const dM = 2000 + Math.random() * 12000, p = thunderParams(dM);
      if (p) S.thunderQ.push({ at: nowMs, p, pan: (Math.random() - 0.5) * 1.2, flash: nowMs, dM, real: false });
    }
  } else S.nextFakeThunder = 0;
  for (let i = 0; i < S.thunderQ.length; i++) {
    const q = S.thunderQ[i];
    if (nowMs < q.at - 200) continue;
    S.thunderQ.splice(i--, 1);
    if (!live || nowMs - q.at > 1500) continue;
    const r = S.eng.thunder(q.p, S.eng.now + Math.max(0, (q.at - nowMs) / 1000), q.pan);
    log("thunder", { dM: Math.round(q.dM), real: q.real, sinceFlash: +((q.at - q.flash) / 1000).toFixed(2), dur: +r.dur.toFixed(1), level: +q.p.level.toFixed(3) });
  }
}

// busiest turnaround near the camera from the ground-ops add-on (read-only, defensive: its internals
// may change - any surprise just means no ground-ops bed)
function scanGroundOps(nowMs) {
  try {
    const fx = window.__groundfx?.fx;
    if (!fx?.enabled || !fx.airports?.size) return null;
    const t = nowMs / 1000;
    let best = null, bestScore = 0;
    for (const rec of fx.airports.values()) {
      if (!rec?.turns?.size) continue;
      for (const tr of rec.turns.values()) {
        const e = tr?.lv?.e;
        if (!e?.pos || !(e.d2 > 0) || e.d2 > GOPS_RANGE * GOPS_RANGE) continue;
        let n = 0, gpu = false, belt = false, hyd = false, tug = false;
        for (const v of tr.visits || []) {
          if (!(t >= v.t0 && t <= v.t1)) continue;
          const k = v.kind || "";
          if (k === "walker" || k === "headset") continue;
          n++;
          if (k === "gpu") gpu = true; else if (k === "belt" || k === "belt2" || k === "train") belt = true;
          else if (k === "catering" || k === "lav" || k === "fuel") hyd = true; else if (k === "tug") tug = true;
        }
        if (!n) continue;
        const d = Math.sqrt(e.d2), score = Math.min(n, 5) / Math.max(d, 25);
        if (score > bestScore) { bestScore = score; best = { e, d, n, gpu, belt, hyd, tug }; }
      }
    }
    return best;
  } catch { return null; }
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

function hashStr(s) { let h = 2166136261; s = String(s); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
