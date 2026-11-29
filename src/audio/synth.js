// Web Audio graph: shared buses + noise buffers + algorithmic reverb, a small pool of aircraft
// engine voices (jet / prop / rotor generators in one reusable voice), ambient beds and one-shots.
// Every continuous parameter change goes through setTargetAtTime (no zipper noise / clicks).
import { clamp } from "./model.js";

const TC = 0.12; // default smoothing time constant (s)

// Smoothed targets never "finish", which would keep a-rate params on the per-sample path forever
// (very costly for biquad coefficients / panner geometry). Those params run at k-rate (per 128-frame block).
export function kRate(...params) { for (const p of params) { try { p.automationRate = "k-rate"; } catch { /* unsupported */ } } }

export function setP(param, v, t, tc = TC) {
  if (!param || !isFinite(v)) return;
  param.setTargetAtTime(v, t, tc);
}

function noiseBuffer(ctx, seconds, color) {
  const n = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.random() * 2 - 1;
    if (color === "pink") { // Paul Kellet's refined pink filter
      b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11; b6 = w * 0.115926;
    } else if (color === "brown") {
      last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5;
    } else d[i] = w;
  }
  // crossfade the loop seam
  const fade = Math.min(2048, n >> 3);
  for (let i = 0; i < fade; i++) { const a = i / fade; d[n - fade + i] = d[n - fade + i] * (1 - a) + d[i] * a; }
  return buf;
}

// Cheap algorithmic reverb (convolution costs ~10% of a core): damped feedback combs split over L/R.
function combReverb(ctx, t60 = 1.6) {
  const input = ctx.createGain();
  const pre = ctx.createDelay(0.1); pre.delayTime.value = 0.025;
  const merger = ctx.createChannelMerger(2);
  input.connect(pre);
  [0.0297, 0.0371, 0.0411, 0.0437, 0.0533, 0.0617].forEach((dt, i) => {
    const d = ctx.createDelay(0.1); d.delayTime.value = dt;
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2600 - i * 180; lp.Q.value = -3; // dB (monotone) - any resonance makes the loop unstable
    const fb = ctx.createGain(); fb.gain.value = Math.pow(10, (-3 * dt) / t60);
    pre.connect(d); d.connect(lp).connect(fb).connect(d);
    lp.connect(merger, 0, i % 2);
  });
  const out = ctx.createGain(); out.gain.value = 0.22;
  merger.connect(out);
  return { input, out };
}

function pulseWave(ctx, harmonics = 10) { // narrow positive pulse train (rotor "whop")
  const re = new Float32Array(harmonics + 1), im = new Float32Array(harmonics + 1);
  for (let k = 1; k <= harmonics; k++) re[k] = Math.cos((k / (harmonics + 1)) * Math.PI * 0.5);
  return ctx.createPeriodicWave(re, im);
}

export class AudioEngine {
  constructor(ctxIn) { // ctxIn: optional (e.g. an OfflineAudioContext for benchmarking)
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = this.ctx = ctxIn || new AC({ latencyHint: "playback" });
    this.master = ctx.createGain(); this.master.gain.value = 0;
    // cheap safety limiter: linear-ish below ~0.5, soft tanh knee above (instead of a DynamicsCompressor)
    this.clip = ctx.createWaveShaper();
    const N = 2048, curve = new Float32Array(N);
    for (let i = 0; i < N; i++) { const x = (i / (N - 1)) * 2 - 1, a = Math.abs(x); curve[i] = Math.sign(x) * (a < 0.5 ? a : 0.5 + 0.5 * Math.tanh((a - 0.5) / 0.5)); }
    this.clip.curve = curve;
    this.master.connect(this.clip).connect(ctx.destination);
    this.engineBus = ctx.createGain(); this.engineBus.gain.value = 0.9; this.engineBus.connect(this.master);
    this.ambBus = ctx.createGain(); this.ambBus.gain.value = 0.8; this.ambBus.connect(this.master);
    this.uiBus = ctx.createGain(); this.uiBus.gain.value = 0.5; this.uiBus.connect(this.master);
    this.reverb = combReverb(ctx);
    this.reverbIn = ctx.createGain(); this.reverbIn.gain.value = 1;
    const wet = ctx.createGain(); wet.gain.value = 0.55;
    wet.connect(this.master);
    // plugged in (input and output) only while something sends to it: unpulled nodes cost nothing
    this.reverbLink = new Link(this.reverbIn, this.reverb.input);
    this.reverbOutLink = new Link(this.reverb.out, wet);
    this.reverbUntil = 0;
    this.white = noiseBuffer(ctx, 3, "white");
    this.pink = noiseBuffer(ctx, 4, "pink");
    this.brown = noiseBuffer(ctx, 4, "brown");
    this.pulse = pulseWave(ctx);
  }
  get now() { return this.ctx.currentTime; }
  noise(buf, rate = 1) {
    const s = this.ctx.createBufferSource();
    s.buffer = buf; s.loop = true; s.playbackRate.value = rate;
    s.start(0, Math.random() * buf.duration);
    return s;
  }
  filter(type, f, q = 0.707) {
    const b = this.ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q;
    kRate(b.frequency, b.Q, b.detune, b.gain); return b;
  }
  // keep the convolver plugged while sends are active (+ its tail); unplug when unused (it costs CPU even on silence)
  useReverb(t, hold = 3) { this.reverbUntil = Math.max(this.reverbUntil, t + hold); this.reverbLink.set(true); this.reverbOutLink.set(true); }
  reverbTick(t) {
    if (this.reverbLink.on && t > this.reverbUntil) this.reverbLink.set(false);
    if (this.reverbOutLink.on && t > this.reverbUntil + 2.5) this.reverbOutLink.set(false); // after the tail decays
  }
  gain(v = 0) { const g = this.ctx.createGain(); g.gain.value = v; return g; }
  osc(type, f) {
    const o = this.ctx.createOscillator();
    if (type === "pulse") o.setPeriodicWave(this.pulse); else o.type = type;
    o.frequency.value = f; kRate(o.frequency, o.detune); o.start(); return o;
  }
  setVolume(v, tc = 0.25) { setP(this.master.gain, v, this.now, tc); }

  // soft UI blip (two short sines)
  blip(up = true) {
    const ctx = this.ctx, t = this.now + 0.01;
    const freqs = up ? [880, 1318.5] : [1318.5, 880];
    freqs.forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      const t0 = t + i * 0.07;
      g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(0.09, t0 + 0.012); g.gain.exponentialRampToValueAtTime(0.0005, t0 + 0.22);
      o.connect(g).connect(this.uiBus); o.start(t0); o.stop(t0 + 0.25);
      o.onended = () => { o.disconnect(); g.disconnect(); };
    });
  }

  // procedural thunder: noise through a down-sweeping lowpass with a randomized rumble envelope
  thunder(distKm = 4) {
    const ctx = this.ctx, t = this.now + 0.05;
    const dur = 3.5 + Math.random() * 4 + distKm * 0.3;
    const src = this.noise(this.brown, 1);
    const crack = this.noise(this.white, 1);
    const lp = this.filter("lowpass", clamp(3200 / distKm, 160, 2400), 0.9);
    const g = ctx.createGain(); g.gain.value = 0;
    const cg = ctx.createGain(); cg.gain.value = 0;
    const loud = clamp(1.4 / Math.sqrt(distKm), 0.25, 1.1);
    // envelope: several rolling peaks decaying
    this.useReverb(this.now, dur + 3);
    const N = 48, curve = new Float32Array(N);
    let peak = 1, nextPeak = 0;
    for (let i = 0; i < N; i++) {
      const x = i / (N - 1);
      if (i >= nextPeak) { peak = (0.45 + Math.random() * 0.55) * Math.pow(1 - x, 1.4); nextPeak = i + 3 + Math.floor(Math.random() * 7); }
      curve[i] = Math.max(0.0001, loud * peak * (0.65 + 0.35 * Math.random()) * Math.min(1, x * (distKm < 2 ? 40 : 10)));
    }
    curve[N - 1] = 0;
    g.gain.setValueCurveAtTime(curve, t, dur);
    lp.frequency.setValueAtTime(lp.frequency.value, t);
    lp.frequency.exponentialRampToValueAtTime(90, t + dur);
    if (distKm < 3) { // close strike: sharp crack
      cg.gain.setValueAtTime(0, t); cg.gain.linearRampToValueAtTime(0.35 * loud, t + 0.01); cg.gain.exponentialRampToValueAtTime(0.0005, t + 0.5);
    }
    const hp = this.filter("highpass", 1200);
    src.connect(lp).connect(g);
    crack.connect(hp).connect(cg);
    g.connect(this.ambBus); g.connect(this.reverbIn); cg.connect(this.reverbIn); cg.connect(this.ambBus);
    const end = t + dur + 0.2;
    src.stop(end); crack.stop(end);
    src.onended = () => { for (const n of [src, crack, lp, hp, g, cg]) n.disconnect(); };
  }

  close() { try { this.ctx.close(); } catch { /* already closed */ } }
}

// Switchable connection. Web Audio only renders what the destination pulls, so a disconnected
// branch costs no CPU - idle generators / beds / spare voices are unplugged rather than just muted.
class Link {
  constructor(src, dst) { this.src = src; this.dst = dst; this.on = false; this.offSince = 0; }
  set(on) {
    this.offSince = 0;
    if (on === this.on) return;
    this.on = on;
    if (on) this.src.connect(this.dst); else { try { this.src.disconnect(this.dst); } catch { /* not connected */ } }
  }
  // on while level > 0; unplug only after it has been silent for `hold` s (lets the fade finish)
  level(lv, t, hold = 5) {
    if (lv > 1e-3) this.set(true);
    else if (this.on) { if (!this.offSince) this.offSince = t; else if (t - this.offSince > hold) this.set(false); }
  }
}

// One reusable aircraft voice: all generators exist permanently; per-aircraft-kind mixes are set via gains.
export class EngineVoice {
  constructor(eng) {
    this.eng = eng;
    const ctx = eng.ctx;
    this.id = null; this.releaseAt = 0;
    this.noise = eng.noise(eng.white);
    this.roarLP = eng.filter("lowpass", 600, 0.6);
    this.roarG = eng.gain();
    this.thumpLP = eng.filter("lowpass", 380, 0.9);
    this.thumpG = eng.gain(0); // amplitude driven by the pulse LFO
    this.thumpAmt = eng.gain(0);
    this.pulse = eng.osc("pulse", 18);
    this.pulseDepth = eng.gain(0);
    this.whine = eng.osc("sine", 3000);
    this.whineG = eng.gain();
    this.whine2 = eng.osc("triangle", 1500);
    this.whine2G = eng.gain();
    this.buzz = eng.osc("sawtooth", 80);
    this.buzzLP = eng.filter("lowpass", 700, 1.2);
    this.buzzG = eng.gain();
    this.mix = eng.gain(1);
    this.air = eng.filter("lowpass", 8000, 0.5);
    this.out = eng.gain(0);
    this.send = eng.gain(0);
    const p = this.panner = ctx.createPanner();
    p.panningModel = "HRTF"; p.distanceModel = "linear"; p.rolloffFactor = 0; p.refDistance = 1; p.maxDistance = 1e4;
    kRate(p.positionX, p.positionY, p.positionZ, p.orientationX, p.orientationY, p.orientationZ);
    this.noise.connect(this.roarLP).connect(this.roarG).connect(this.mix);
    this.noise.connect(this.thumpLP).connect(this.thumpG).connect(this.thumpAmt);
    this.pulse.connect(this.pulseDepth).connect(this.thumpG.gain);
    this.whine.connect(this.whineG);
    this.whine2.connect(this.whine2G);
    this.buzz.connect(this.buzzLP).connect(this.buzzG);
    this.mix.connect(this.air).connect(this.out).connect(p);
    this.out.connect(this.send);
    this.L = {
      thump: new Link(this.thumpAmt, this.mix), whine: new Link(this.whineG, this.mix), whine2: new Link(this.whine2G, this.mix),
      buzz: new Link(this.buzzG, this.mix), main: new Link(p, eng.engineBus), send: new Link(this.send, eng.reverbIn),
    };
    this.setPos(0, 0, -1, true);
  }
  // plug in only the generators this aircraft kind uses; hq = HRTF (else cheaper equal-power panning)
  configure(prof, hq) {
    const L = this.L;
    L.thump.set(prof.kind === "rotor");
    L.whine.set(prof.whine > 0); L.whine2.set(prof.whine > 0);
    L.buzz.set(prof.kind !== "jet");
    L.main.set(true); L.send.set(true);
    const pm = hq ? "HRTF" : "equalpower";
    if (this.panner.panningModel !== pm) this.panner.panningModel = pm;
  }
  unplug() { for (const l of Object.values(this.L)) l.set(false); }
  setPos(x, y, z, instant) {
    const p = this.panner, t = this.eng.now;
    if (p.positionX) {
      if (instant) { p.positionX.setValueAtTime(x, t); p.positionY.setValueAtTime(y, t); p.positionZ.setValueAtTime(z, t); }
      else {
        for (const [prm, val] of [[p.positionX, x], [p.positionY, y], [p.positionZ, z]]) {
          prm.cancelScheduledValues(t); prm.setValueAtTime(prm.value, t); prm.linearRampToValueAtTime(val, t + 0.07);
        }
      }
    } else p.setPosition(x, y, z);
  }
  // fresh assignment: jump pitches instantly (no audible glide from the previous aircraft), fade in
  assign(id, prof, hq) { this.id = id; this.fresh = true; this.releaseAt = 0; this.configure(prof, hq); }
  free() { this.id = null; this.releaseAt = 0; this.T = null; this.unplug(); }
  release(t) { this.releaseAt = t; setP(this.out.gain, 0, this.eng.now, 0.15); setP(this.send.gain, 0, this.eng.now, 0.15); }
  apply(v, spool) {
    const t = this.eng.now, f = this.fresh;
    const tcF = f ? 0.005 : spool; // engine spool smoothing for pitch & filters
    const setF = (param, val, tc) => (f ? param.setValueAtTime(val, t) : setP(param, val, t, tc));
    setF(this.whine.frequency, Math.max(20, v.whineF), tcF);
    setF(this.whine2.frequency, Math.max(20, v.whineF * 0.5), tcF);
    setF(this.buzz.frequency, v.buzzF, tcF);
    setF(this.pulse.frequency, v.pulseF, tcF);
    setF(this.roarLP.frequency, clamp(v.roarFc, 60, 16000), tcF);
    setF(this.buzzLP.frequency, v.buzzFc, tcF);
    setF(this.air.frequency, v.airFc, 0.2);
    setF(this.noise.playbackRate, clamp(v.dop ?? 1, 0.6, 1.6), 0.1);
    setP(this.whineG.gain, v.whine, t, 0.3);
    setP(this.whine2G.gain, v.whine2, t, 0.3);
    setP(this.buzzG.gain, v.buzz, t, 0.3);
    this.L.buzz.level(v.buzz, t, 2); // jets only use it at takeoff thrust
    setP(this.roarG.gain, v.roar, t, 0.3);
    setP(this.thumpAmt.gain, v.thump, t, 0.3);
    setP(this.pulseDepth.gain, v.thump > 0 ? 1 : 0, t, 0.1);
    setP(this.out.gain, v.level, t, f ? 0.25 : 0.1);
    setP(this.send.gain, v.level * v.send, t, 0.2);
    this.fresh = false;
  }
}

// Ambient beds: wind, rain, airport, cockpit. Each is a few nodes; levels are driven from boot.js.
export class Ambience {
  constructor(eng) {
    this.eng = eng;
    const bus = eng.ambBus;
    // wind: pink noise, two drifting band-passes (whistle + body)
    this.windSrc = eng.noise(eng.pink);
    this.windBP = eng.filter("bandpass", 520, 0.9);
    this.windBody = eng.filter("lowpass", 240, 0.7);
    this.windG = eng.gain(); this.windBodyG = eng.gain(); this.windOut = eng.gain(1);
    this.windSrc.connect(this.windBP).connect(this.windG).connect(this.windOut);
    this.windSrc.connect(this.windBody).connect(this.windBodyG).connect(this.windOut);
    // rain: white noise band-limited hiss + patter band
    this.rainSrc = eng.noise(eng.white);
    this.rainHP = eng.filter("highpass", 1400, 0.5);
    this.rainLP = eng.filter("lowpass", 9000, 0.5);
    this.rainG = eng.gain();
    this.patterBP = eng.filter("bandpass", 3200, 3);
    this.patterG = eng.gain();
    this.rainOut = eng.gain(1);
    this.rainSrc.connect(this.rainHP).connect(this.rainLP).connect(this.rainG).connect(this.rainOut);
    this.rainSrc.connect(this.patterBP).connect(this.patterG).connect(this.rainOut);
    // airport: distant rumble + slow-beating far-off engine hum, mostly via the reverb
    this.apSrc = eng.noise(eng.brown);
    this.apLP = eng.filter("lowpass", 260, 0.7);
    this.apG = eng.gain();
    this.apHum1 = eng.osc("sine", 176); this.apHum2 = eng.osc("sine", 178.7); this.apHum3 = eng.osc("triangle", 1170);
    this.apHumG = eng.gain(); this.apHum3G = eng.gain(0.06);
    this.apSrc.connect(this.apLP).connect(this.apG);
    this.apHum1.connect(this.apHumG); this.apHum2.connect(this.apHumG);
    this.apHum3.connect(this.apHum3G).connect(this.apHumG);
    this.apOut = eng.gain(0);
    this.apG.connect(this.apOut); this.apHumG.connect(this.apOut);
    this.apSend = eng.gain(1); this.apOut.connect(this.apSend);
    // cockpit: airframe rumble, airflow hiss, engine drone, avionics hum
    this.ckRumble = eng.noise(eng.brown);
    this.ckRumbleLP = eng.filter("lowpass", 150, 0.8);
    this.ckRumbleG = eng.gain();
    this.ckAir = eng.noise(eng.pink);
    this.ckAirBP = eng.filter("bandpass", 1800, 0.6);
    this.ckAirG = eng.gain();
    this.ckDrone = eng.osc("sawtooth", 82);
    this.ckDroneLP = eng.filter("lowpass", 260, 1.5);
    this.ckDroneG = eng.gain();
    this.ckHum = eng.osc("sine", 400);
    this.ckHumG = eng.gain(0.012);
    this.ckOut = eng.gain(0);
    this.ckRumble.connect(this.ckRumbleLP).connect(this.ckRumbleG).connect(this.ckOut);
    this.ckAir.connect(this.ckAirBP).connect(this.ckAirG).connect(this.ckOut);
    this.ckDrone.connect(this.ckDroneLP).connect(this.ckDroneG).connect(this.ckOut);
    this.ckHum.connect(this.ckHumG).connect(this.ckOut);
    this.G = { wind: new Link(this.windOut, bus), rain: new Link(this.rainOut, bus), ap: new Link(this.apOut, bus), apRev: new Link(this.apSend, eng.reverbIn), ck: new Link(this.ckOut, bus) };
    this.gust = 0; this.gustT = 0;
  }
  // inputs: {wind 0..1, rain 0..1, airport 0..1, cockpit 0..1, ckThrust, ckSpeed m/s}
  update(s, dt) {
    const t = this.eng.now;
    // gust random walk (slow), drives level + whistle centre frequency
    this.gust = clamp(this.gust + (Math.random() - 0.5) * dt * 1.6 - this.gust * dt * 0.35, -0.6, 0.6);
    const g = 1 + this.gust;
    setP(this.windG.gain, 0.22 * s.wind * g, t, 0.6);
    setP(this.windBodyG.gain, 0.35 * s.wind * (0.8 + 0.4 * g), t, 0.8);
    setP(this.windBP.frequency, 380 + 520 * s.wind * g, t, 0.9);
    setP(this.rainG.gain, 0.13 * s.rain, t, 0.8);
    setP(this.patterG.gain, 0.05 * s.rain * (0.6 + Math.random() * 0.8), t, 0.05);
    setP(this.rainLP.frequency, 6500 + 3000 * s.rain, t, 1);
    setP(this.apOut.gain, 0.5 * s.airport, t, 1.2);
    setP(this.apG.gain, 0.5, t, 1);
    setP(this.apHumG.gain, 0.025 * (0.7 + 0.3 * Math.sin(t * 0.21)), t, 1);
    const G = this.G;
    G.wind.level(s.wind, t); G.rain.level(s.rain, t); G.ap.level(s.airport, t); G.apRev.level(s.airport, t); G.ck.level(s.cockpit, t);
    const ck = s.cockpit, sp = clamp(s.ckSpeed / 250, 0, 1), th = s.ckThrust ?? 0;
    setP(this.ckOut.gain, 0.9 * ck, t, 0.4);
    setP(this.ckRumbleG.gain, 0.25 + 0.45 * sp, t, 0.6);
    setP(this.ckAirG.gain, 0.03 + 0.16 * sp, t, 0.6);
    setP(this.ckAirBP.frequency, 900 + 1600 * sp, t, 0.8);
    setP(this.ckDroneG.gain, th > 0 ? 0.04 + 0.09 * th : 0, t, 1.2);
    setP(this.ckDrone.frequency, 62 + 46 * th, t, 1.5);
  }
}
