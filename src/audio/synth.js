// Web Audio graph (native nodes only): shared buses + procedural noise / rain / clank buffers + a cheap
// comb reverb; a pool of aircraft engine voices (turbofan / turboprop / piston / rotor generators in one
// reusable voice), APU voices, a ground-operations bed, ambient beds (wind + gusts, rain, airport,
// cockpit) and one-shots (thunder, tyre chirp, radio squelch, UI blip).
// Continuous parameters go through setTargetAtTime (no zipper noise / clicks) and are change-filtered,
// so steady sounds queue no automation at all. Idle branches are unplugged (unpulled nodes cost no CPU).
import { clamp } from "./model.js";

const TC = 0.12; // default smoothing time constant (s)
// gain staging (dBFS at the default volume): jet take-off at 250 m ~ -26, airport bed ~ -46, calm wind ~ -55,
// close thunder peaks ~ -12; the soft limiter only acts on the loudest close-range moments
const ENGINE_GAIN = 4.0, AMB_GAIN = 0.8;

// Smoothed targets never "finish", which would keep a-rate params on the per-sample path forever
// (very costly for biquad coefficients / panner geometry). Those params run at k-rate (per 128-frame block).
export function kRate(...params) { for (const p of params) { try { p.automationRate = "k-rate"; } catch { /* unsupported */ } } }

// change-filtered smoothed write: skips moves below tol (relative; 0.3% ~ 5 cents for pitches, gains and
// filter corners use ~1.5-2% ~ 0.15 dB) so steady sounds queue no automation (each call costs main-thread time)
export function setP(param, v, t, tc = TC, tol = 0.003) {
  if (!param || !isFinite(v)) return;
  const last = param._v;
  if (last !== undefined && Math.abs(v - last) <= Math.abs(last) * tol + 1e-5) return;
  param._v = v;
  param.setTargetAtTime(v, t, tc);
}
// immediate write (fresh voice assignment: no audible glide from the previous aircraft)
export function setNow(param, v, t) {
  if (!param || !isFinite(v)) return;
  param._v = v;
  param.cancelScheduledValues(t);
  param.setValueAtTime(v, t);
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
  seam(d, n);
  return buf;
}
function seam(d, n) { // crossfade the loop seam
  const fade = Math.min(2048, n >> 3);
  for (let i = 0; i < fade; i++) { const a = i / fade; d[n - fade + i] = d[n - fade + i] * (1 - a) + d[i] * a; }
}

// Rain on hard ground: stereo bed of thousands of tiny decaying pings (drop impacts / bubbles) with a few
// louder near drops, looped from a random offset. Rendered incrementally (step() within a time budget per
// control tick) so the first rain never stalls a frame.
class RainBuilder {
  constructor(ctx, sec = 3) {
    this.sr = ctx.sampleRate; this.n = Math.floor(this.sr * sec);
    this.buf = ctx.createBuffer(2, this.n, this.sr);
    this.d = [this.buf.getChannelData(0), this.buf.getChannelData(1)];
    this.per = 480 * sec; this.k = 0; this.done = false; this.pk = 1e-6; this.gain = 1;
  }
  drop(d) {
    const n = this.n, sr = this.sr, t0 = Math.floor(Math.random() * n), r = Math.random();
    const f = 1100 + r * r * 4800, amp = 0.03 + Math.pow(Math.random(), 4) * 0.55;
    const dec = (0.0012 + Math.random() * 0.004) * sr, len = Math.min(Math.floor(dec * 5), 1600);
    const w = 2 * Math.PI * f / sr, c2 = 2 * Math.cos(w), kd = Math.exp(-1 / dec);
    let y1 = Math.sin(-w), y2 = Math.sin(-2 * w), env = amp, pk = this.pk; // recursive sine (no Math.sin per sample)
    d[t0] += amp * 0.6 * (Math.random() * 2 - 1); // impact click
    for (let i = 0; i < len; i++) {
      const y = c2 * y1 - y2; y2 = y1; y1 = y;
      const j = t0 + i < n ? t0 + i : t0 + i - n;
      const v = (d[j] += env * y); env *= kd;
      if (v > pk) pk = v; else if (-v > pk) pk = -v;
    }
    this.pk = pk;
  }
  // work for up to budgetMs; true once the buffer is complete
  step(budgetMs = 1.5) {
    if (this.done) return true;
    const t0 = performance.now(), total = this.per * 2;
    while (this.k < total && performance.now() - t0 < budgetMs) for (let j = 0; j < 24 && this.k < total; j++, this.k++) this.drop(this.d[this.k & 1]);
    if (this.k < total) return false;
    for (const d of this.d) seam(d, this.n);
    this.gain = 0.9 / this.pk; // normalisation is applied at playback (no extra pass over the buffer)
    return (this.done = true);
  }
}

// Four short metallic clanks / thuds (baggage carts, chocks, cargo doors): inharmonic modal partials
// + an impact click, 0.6 s each, back to back in one buffer.
function clankBuffer(ctx) {
  const sr = ctx.sampleRate, seg = Math.floor(sr * 0.6), n = seg * 4, buf = ctx.createBuffer(1, n, sr), d = buf.getChannelData(0);
  const ratios = [1, 2.32, 3.87, 5.21, 7.13];
  for (let s = 0; s < 4; s++) {
    const f0 = [190, 260, 340, 120][s], o = s * seg;
    for (let p = 0; p < ratios.length; p++) {
      const f = f0 * ratios[p] * (0.97 + Math.random() * 0.06), w = 2 * Math.PI * f / sr, c2 = 2 * Math.cos(w);
      let y1 = Math.sin(-w), y2 = Math.sin(-2 * w), env = (0.5 / (p + 1)) * (s === 3 ? 0.6 : 1);
      const kd = Math.exp(-1 / ((0.05 + 0.25 / (p + 1)) * sr * (s === 3 ? 0.4 : 1)));
      for (let i = 0; i < seg - 64; i++) { const y = c2 * y1 - y2; y2 = y1; y1 = y; d[o + i] += env * y; env *= kd; }
    }
    for (let i = 0; i < 160; i++) d[o + i] += (Math.random() * 2 - 1) * 0.5 * (1 - i / 160);
  }
  let pk = 1e-6;
  for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(d[i]));
  for (let i = 0; i < n; i++) d[i] *= 0.9 / pk;
  return buf;
}

// Cheap algorithmic reverb (convolution costs ~10% of a core): damped feedback combs split over L/R.
export function combReverb(ctx, t60 = 1.6) {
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

function pulseWave(ctx, harmonics = 10) { // narrow positive pulse train (rotor "whop", piston exhaust)
  const re = new Float32Array(harmonics + 1), im = new Float32Array(harmonics + 1);
  for (let k = 1; k <= harmonics; k++) re[k] = Math.cos((k / (harmonics + 1)) * Math.PI * 0.5);
  return ctx.createPeriodicWave(re, im);
}

export class AudioEngine {
  constructor(ctxIn) { // ctxIn: optional (e.g. an OfflineAudioContext for benchmarking)
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = this.ctx = ctxIn || new AC({ latencyHint: "playback" });
    this.master = ctx.createGain(); this.master.gain.value = 0;
    // cheap safety limiter: linear below ~0.5, soft tanh knee above (instead of a DynamicsCompressor)
    this.clip = ctx.createWaveShaper();
    const N = 2048, curve = new Float32Array(N);
    for (let i = 0; i < N; i++) { const x = (i / (N - 1)) * 2 - 1, a = Math.abs(x); curve[i] = Math.sign(x) * (a < 0.5 ? a : 0.5 + 0.5 * Math.tanh((a - 0.5) / 0.5)); }
    this.clip.curve = curve;
    this.master.connect(this.clip).connect(ctx.destination);
    // world bus (everything heard through the air) -> muffle low-pass (inside cloud / snow) -> master;
    // UI blips and the radio skip it
    this.muffle = this.filter("lowpass", 20000, 0.3);
    this.world = this.gain(1);
    this.world.connect(this.muffle).connect(this.master);
    this.engineBus = this.gain(ENGINE_GAIN); this.engineBus.connect(this.world);
    this.ambBus = this.gain(AMB_GAIN); this.ambBus.connect(this.world);
    this.uiBus = this.gain(0.5); this.uiBus.connect(this.master);
    this.radioBus = this.gain(1); this.radioBus.connect(this.master);
    this.reverb = combReverb(ctx);
    this.reverbIn = this.gain(1);
    const wet = this.gain(0.55);
    wet.connect(this.world);
    // plugged in (input and output) only while something sends to it: unpulled nodes cost nothing
    this.reverbLink = new Link(this.reverbIn, this.reverb.input);
    this.reverbOutLink = new Link(this.reverb.out, wet);
    this.reverbUntil = 0;
    this.white = noiseBuffer(ctx, 3, "white");
    this.pink = noiseBuffer(ctx, 4, "pink");
    this.brown = noiseBuffer(ctx, 4, "brown");
    this.pulse = pulseWave(ctx);
    this._rain = null; this._clank = null;
    // the HRTF database loads on the first HRTF panner (tens of ms): pay that while the main thread is idle
    const idle = typeof requestIdleCallback === "function" ? requestIdleCallback : fn => setTimeout(fn, 300);
    idle(() => { try { const p = ctx.createPanner(); p.panningModel = "HRTF"; this._hrtfWarm = p; } catch { /* no HRTF */ } });
    this.radioFx = null;
  }
  get now() { return this.ctx.currentTime; }
  // rain drop bed: null until rendered (incrementally, see RainBuilder)
  rainStep(budgetMs) { if (!this._rainB) this._rainB = new RainBuilder(this.ctx); return this._rainB.step(budgetMs) ? this._rainB : null; }
  get clankBuf() { return this._clank || (this._clank = clankBuffer(this.ctx)); }
  noise(buf, rate = 1) {
    const s = this.ctx.createBufferSource();
    s.buffer = buf; s.loop = true; s.playbackRate.value = rate; kRate(s.playbackRate, s.detune);
    s.start(0, Math.random() * buf.duration);
    return s;
  }
  filter(type, f, q = 0.707) {
    const b = this.ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q;
    kRate(b.frequency, b.Q, b.detune, b.gain); return b;
  }
  // keep the reverb plugged while sends are active (+ its tail); unplug when unused (it costs CPU even on silence)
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
  stereo(pan = 0) { const p = this.ctx.createStereoPanner(); p.pan.value = pan; kRate(p.pan); return p; }
  setVolume(v, tc = 0.25) { setP(this.master.gain, v, this.now, tc); }
  // 0 = open air .. 1 = deep inside a cloud: everything heard through the air loses its highs
  setMuffle(k) { setP(this.muffle.frequency, 20000 * Math.pow(900 / 20000, clamp(k, 0, 1)), this.now, 0.6); }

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

  // Thunder from model.thunderParams(): optional crack (close strokes), a rolling peal (several random
  // peaks under a down-sweeping low-pass: the stroke's channel is km long, so its parts arrive spread
  // out in time) and a long low-frequency tail. when: context time the sound arrives; pan -1..1.
  thunder(p, when = 0, pan = 0) {
    const ctx = this.ctx, t = Math.max(this.now + 0.03, when), km = p.km;
    p = { ...p, level: p.level * 1.5 };
    const dur = 3.5 + Math.random() * 3 + Math.min(8, km * 0.6);
    const out = this.stereo(clamp(pan, -0.8, 0.8));
    out.connect(this.ambBus);
    // peal
    const src = this.noise(this.brown, 1);
    const lp = this.filter("lowpass", p.fc, 0.8);
    const g = this.gain(0);
    const N = 96, curve = new Float32Array(N);
    const atk = km < 2 ? 0.004 : 0.02 + Math.min(0.08, km * 0.006); // fraction of dur
    let peak = 1, next = 3;
    for (let i = 0; i < N; i++) {
      const x = i / (N - 1);
      if (i >= next) { peak = (0.35 + Math.random() * 0.65) * Math.pow(1 - x, 1.3); next = i + 2 + Math.floor(Math.random() * 9); }
      curve[i] = Math.max(0.0001, p.level * peak * (0.7 + 0.3 * Math.random()) * Math.min(1, x / atk));
    }
    curve[N - 1] = 0;
    g.gain.setValueCurveAtTime(curve, t, dur);
    lp.frequency.setValueAtTime(p.fc, t);
    lp.frequency.exponentialRampToValueAtTime(Math.max(70, p.fc * 0.18), t + dur);
    src.connect(lp).connect(g).connect(out);
    // low-frequency tail (felt more than heard): slow swell, long decay
    const tail = this.noise(this.brown, 0.6);
    const tlp = this.filter("lowpass", 80, 0.9);
    const tg = this.gain(0);
    const tl = p.level * 0.9, tdur = dur * 1.7;
    tg.gain.setValueAtTime(0, t);
    tg.gain.linearRampToValueAtTime(tl, t + 0.35 + km * 0.08);
    tg.gain.setTargetAtTime(0, t + dur * 0.45, tdur * 0.28);
    tail.connect(tlp).connect(tg).connect(out);
    const nodes = [src, lp, g, tail, tlp, tg, out];
    // crack: close strokes only (a sharp broadband snap before the roll)
    if (p.crack > 0) {
      const crack = this.noise(this.white, 1);
      const hp = this.filter("highpass", 700, 0.7);
      const cg = this.gain(0);
      const a = 0.55 * p.level * p.crack;
      cg.gain.setValueAtTime(0, t); cg.gain.linearRampToValueAtTime(a, t + 0.006);
      cg.gain.exponentialRampToValueAtTime(a * 0.25, t + 0.09); cg.gain.exponentialRampToValueAtTime(0.0003, t + 0.7);
      crack.connect(hp).connect(cg).connect(out); cg.connect(this.reverbIn);
      crack.stop(t + 0.8);
      nodes.push(crack, hp, cg);
    }
    g.connect(this.reverbIn);
    this.useReverb(this.now, (t - this.now) + dur + 2);
    const end = t + tdur + 1.5;
    src.stop(t + dur + 0.1); tail.stop(end);
    tail.onended = () => { for (const n of nodes) { try { n.disconnect(); } catch { /* gone */ } } };
    return { t, dur, end };
  }

  // Subtle tyre chirp at touchdown: two short squeals (left / right main gear, a few ms apart) — band-passed
  // noise + a falling tone. level ~0..0.3, fc air-absorption corner, pan -1..1, when = context time.
  chirp(level, fc, pan = 0, when = 0) {
    const ctx = this.ctx, t = Math.max(this.now + 0.01, when);
    const air = this.filter("lowpass", fc, 0.5), out = this.stereo(clamp(pan, -0.9, 0.9));
    air.connect(out).connect(this.engineBus);
    const nodes = [air, out];
    let last = null;
    for (let k = 0; k < 2; k++) {
      const t0 = t + k * (0.03 + Math.random() * 0.05), a = level * (k ? 0.55 + Math.random() * 0.3 : 1), dur = 0.13 + Math.random() * 0.1;
      const src = this.noise(this.white, 1), bp = this.filter("bandpass", 2300 + Math.random() * 900, 2.2), g = this.gain(0);
      g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(a, t0 + 0.008); g.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);
      const o = ctx.createOscillator(), og = this.gain(0);
      o.type = "sine"; o.frequency.setValueAtTime(1300 + Math.random() * 300, t0); o.frequency.exponentialRampToValueAtTime(760, t0 + dur);
      og.gain.setValueAtTime(0, t0); og.gain.linearRampToValueAtTime(a * 0.3, t0 + 0.006); og.gain.exponentialRampToValueAtTime(0.0005, t0 + dur * 0.9);
      src.connect(bp).connect(g).connect(air); o.connect(og).connect(air);
      o.start(t0); src.stop(t0 + dur + 0.05); o.stop(t0 + dur + 0.05);
      nodes.push(src, bp, g, o, og);
      last = o;
    }
    last.onended = () => { for (const n of nodes) { try { n.disconnect(); } catch { /* gone */ } } };
  }

  // Radio squelch: open = click + band-limited static bed under the speech; close = the "kssh" tail.
  squelch(open, level = 0.05) {
    const ctx = this.ctx, t = this.now + 0.005;
    if (!this.radioFx) {
      const src = this.noise(this.white, 1), bp = this.filter("bandpass", 1900, 0.8), hp = this.filter("highpass", 350, 0.7), g = this.gain(0);
      src.connect(bp).connect(hp).connect(g);
      this.radioFx = { g, link: new Link(g, this.radioBus), off: 0 };
    }
    const R = this.radioFx;
    clearTimeout(R.off);
    if (open) {
      R.link.set(true);
      R.g.gain.cancelScheduledValues(t); R.g.gain.setValueAtTime(level * 2.2, t); R.g.gain.setTargetAtTime(level * 0.35, t + 0.03, 0.05);
    } else {
      R.g.gain.cancelScheduledValues(t); R.g.gain.setValueAtTime(level * 0.35, t);
      R.g.gain.linearRampToValueAtTime(level * 1.8, t + 0.02); R.g.gain.setTargetAtTime(0, t + 0.12, 0.04);
      R.off = setTimeout(() => R.link.set(false), 800);
    }
    // the squelch "click": a 3 ms tick
    const o = ctx.createOscillator(), og = this.gain(0);
    o.type = "square"; o.frequency.value = open ? 1400 : 900;
    og.gain.setValueAtTime(0, t); og.gain.linearRampToValueAtTime(level * 0.8, t + 0.001); og.gain.exponentialRampToValueAtTime(0.0002, t + 0.02);
    o.connect(og).connect(this.radioBus); o.start(t); o.stop(t + 0.03);
    o.onended = () => { o.disconnect(); og.disconnect(); };
  }

  close() { try { this.ctx.close(); } catch { /* already closed */ } }
}

// Switchable connection. Web Audio only renders what the destination pulls, so a disconnected
// branch costs no CPU - idle generators / beds / spare voices are unplugged rather than just muted.
export class Link {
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
    else if (this.on) { if (!this.offSince) this.offSince = t; else if (t - this.offSince > hold) { this.set(false); } }
  }
}

// One reusable aircraft voice: all generators exist permanently; per-kind mixes are set via gains and links.
//   turbofan: fan tones of two engines (slow beat) + compressor whine + buzzsaw (forward), jet roar
//             growing with thrust (aft), low rumble; reversers = broad forward roar
//   turboprop: propeller blade-pass buzz (two props beating) + turbine whine + some roar
//   piston:   exhaust firing pulses (pulse-modulated noise) + propeller buzz + rumble
//   rotor:    blade "whop" + tail rotor + turbine whine
export class EngineVoice {
  constructor(eng) {
    this.eng = eng;
    const ctx = eng.ctx;
    this.id = null; this.releaseAt = 0; this.kind = ""; this.T = null; this.rev = 0; this.fresh = false;
    this.noise = eng.noise(eng.white);
    this.brown = eng.noise(eng.brown);
    this.roarLP = eng.filter("lowpass", 600, 0.6); this.roarG = eng.gain();
    this.rumbleLP = eng.filter("lowpass", 150, 0.7); this.rumbleG = eng.gain();
    this.thumpLP = eng.filter("lowpass", 380, 0.9); this.thumpG = eng.gain(0); this.thumpAmt = eng.gain(0);
    this.pulse = eng.osc("pulse", 18); this.pulseDepth = eng.gain(1); this.beatDepth = eng.gain(0);
    this.whine = eng.osc("sine", 3000); this.whineG = eng.gain();
    this.whine2 = eng.osc("sine", 3002); this.whine2G = eng.gain();
    this.hpc = eng.osc("sine", 8000); this.hpcG = eng.gain();
    this.buzz = eng.osc("sawtooth", 80); this.buzzLP = eng.filter("lowpass", 700, 1.2); this.buzzG = eng.gain();
    this.mix = eng.gain(1);
    this.air = eng.filter("lowpass", 8000, 0.5);
    this.out = eng.gain(0);
    this.send = eng.gain(0);
    const p = this.panner = ctx.createPanner();
    p.panningModel = "equalpower"; p.distanceModel = "linear"; // HRTF only when assigned as a near voice (its database loads lazily) p.rolloffFactor = 0; p.refDistance = 1; p.maxDistance = 1e4;
    kRate(p.positionX, p.positionY, p.positionZ, p.orientationX, p.orientationY, p.orientationZ);
    this.noise.connect(this.roarLP).connect(this.roarG).connect(this.mix);
    this.brown.connect(this.rumbleLP).connect(this.rumbleG);
    this.noise.connect(this.thumpLP).connect(this.thumpG).connect(this.thumpAmt);
    this.pulse.connect(this.pulseDepth);
    this.pulse.connect(this.beatDepth);
    this.whine.connect(this.whineG);
    this.whine2.connect(this.whine2G);
    this.hpc.connect(this.hpcG);
    this.buzz.connect(this.buzzLP).connect(this.buzzG);
    this.mix.connect(this.air).connect(this.out).connect(p);
    this.out.connect(this.send);
    this.L = {
      thump: new Link(this.thumpAmt, this.mix), pulseThump: new Link(this.pulseDepth, this.thumpG.gain), beat: new Link(this.beatDepth, this.buzzG.gain),
      whine: new Link(this.whineG, this.mix), whine2: new Link(this.whine2G, this.mix), hpc: new Link(this.hpcG, this.mix),
      buzz: new Link(this.buzzG, this.mix), rumble: new Link(this.rumbleG, this.mix),
      main: new Link(p, eng.engineBus), send: new Link(this.send, eng.reverbIn),
    };
    this.setPos(0, 0, -1, true);
  }
  // plug in only the generators this kind uses; hq = HRTF (else cheaper equal-power panning)
  configure(prof, hq) {
    const L = this.L, k = prof.kind;
    this.kind = k;
    L.thump.set(k === "rotor" || k === "piston"); L.pulseThump.set(k === "rotor" || k === "piston");
    L.beat.set(k === "prop");
    if (k === "prop") this.pulse.type = "sine"; else this.pulse.setPeriodicWave(this.eng.pulse);
    L.whine.set(prof.whine > 0); L.whine2.set(prof.whine > 0);
    L.hpc.set(k === "jet");
    L.buzz.set(k !== "jet");
    L.main.set(true); L.send.set(true);
    const pm = hq ? "HRTF" : "equalpower";
    if (this.panner.panningModel !== pm) this.panner.panningModel = pm;
  }
  unplug() { for (const l of Object.values(this.L)) l.set(false); }
  setPos(x, y, z, instant) {
    const p = this.panner, t = this.eng.now;
    if (p.positionX) {
      if (instant) { setNow(p.positionX, x, t); setNow(p.positionY, y, t); setNow(p.positionZ, z, t); }
      else { setP(p.positionX, x, t, 0.04, 0.006); setP(p.positionY, y, t, 0.04, 0.006); setP(p.positionZ, z, t, 0.04, 0.006); }
    } else p.setPosition(x, y, z);
  }
  // fresh assignment: jump pitches instantly (no audible glide from the previous aircraft), fade in
  assign(id, prof, hq) { this.id = id; this.fresh = true; this.releaseAt = 0; this.T = null; this.rev = 0; this.configure(prof, hq); }
  free() { this.id = null; this.releaseAt = 0; this.T = null; this.unplug(); }
  release(t) { this.releaseAt = t; setP(this.out.gain, 0, this.eng.now, 0.3); setP(this.send.gain, 0, this.eng.now, 0.3); }
  apply(v, spool) {
    const t = this.eng.now, f = this.fresh;
    const tcF = spool; // engine spool smoothing for pitch & filters
    const F = f ? (prm, val) => setNow(prm, val, t) : (prm, val, tc, tol = 0.002) => setP(prm, val, t, tc, tol);
    const G = 0.015; // gains / filter corners
    F(this.whine.frequency, Math.max(20, v.whineF), tcF);
    F(this.whine2.frequency, Math.max(20, v.whine2F || v.whineF), tcF);
    F(this.hpc.frequency, clamp(v.hpcF, 20, 20000), tcF);
    F(this.buzz.frequency, v.buzzF, tcF);
    F(this.pulse.frequency, this.kind === "prop" ? v.beatF : v.pulseF, tcF);
    F(this.roarLP.frequency, clamp(v.roarFc, 60, 16000), tcF, G);
    F(this.buzzLP.frequency, v.buzzFc, tcF, G);
    F(this.thumpLP.frequency, v.thumpFc, tcF, G);
    F(this.air.frequency, v.airFc, 0.2, G);
    const rate = clamp(v.dop ?? 1, 0.6, 1.6);
    F(this.noise.playbackRate, rate, 0.1); F(this.brown.playbackRate, rate, 0.1);
    setP(this.whineG.gain, v.whine, t, 0.3, G);
    setP(this.whine2G.gain, v.whine2, t, 0.3, G);
    setP(this.hpcG.gain, v.hpc, t, 0.3, G);
    setP(this.buzzG.gain, v.buzz, t, 0.3, G);
    setP(this.beatDepth.gain, v.beat, t, 0.3, G);
    if (this.kind === "jet") this.L.buzz.level(v.buzz, t, 2); // jets only use it at take-off thrust
    setP(this.roarG.gain, v.roar, t, 0.3, G);
    setP(this.rumbleG.gain, v.rumble, t, 0.4, G);
    this.L.rumble.level(v.rumble * v.level, t, 3);
    setP(this.thumpAmt.gain, v.thump, t, 0.3, G);
    setP(this.out.gain, v.level, t, f ? 0.35 : 0.1, 0.01);
    setP(this.send.gain, v.level * v.send, t, 0.2, 0.03);
    this.fresh = false;
  }
}

// APU at the gate: a high turbine whine (two tones), exhaust hiss and a low rumble, panned (cheap stereo).
export class ApuVoice {
  constructor(eng) {
    this.eng = eng; this.id = null; this.releaseAt = 0;
    this.tone = eng.osc("sine", 6400); this.toneG = eng.gain(0.05);
    this.tone2 = eng.osc("sine", 2600); this.tone2G = eng.gain(0.025);
    this.hiss = eng.noise(eng.white); this.hissBP = eng.filter("bandpass", 1300, 0.6); this.hissG = eng.gain(0.09);
    this.rum = eng.noise(eng.brown); this.rumLP = eng.filter("lowpass", 210, 0.7); this.rumG = eng.gain(0.22);
    this.mix = eng.gain(1); this.air = eng.filter("lowpass", 8000, 0.5); this.out = eng.gain(0); this.pan = eng.stereo(0);
    this.tone.connect(this.toneG).connect(this.mix); this.tone2.connect(this.tone2G).connect(this.mix);
    this.hiss.connect(this.hissBP).connect(this.hissG).connect(this.mix);
    this.rum.connect(this.rumLP).connect(this.rumG).connect(this.mix);
    this.mix.connect(this.air).connect(this.out).connect(this.pan);
    this.link = new Link(this.pan, eng.engineBus);
  }
  assign(id, f0) {
    const t = this.eng.now;
    this.id = id; this.releaseAt = 0; this.fresh = true;
    setNow(this.tone.frequency, f0, t); setNow(this.tone2.frequency, f0 * 0.407, t);
    this.link.set(true);
  }
  release(t) { this.releaseAt = t; setP(this.out.gain, 0, this.eng.now, 0.8); }
  free() { this.id = null; this.releaseAt = 0; this.link.set(false); }
  update(level, fc, pan) {
    const t = this.eng.now;
    setP(this.out.gain, level, t, this.fresh ? 1.2 : 0.2);
    setP(this.air.frequency, fc, t, 0.3);
    setP(this.pan.pan, clamp(pan, -1, 1), t, 0.1);
    this.fresh = false;
  }
}

// Ground operations at a busy stand (ground-ops add-on): GPU / tug diesel chug, belt-loader whirr,
// a hydraulic pump, intermittent reversing beepers and random clanks. One bed, panned to the busiest
// stand near the camera.
export class GroundOps {
  constructor(eng) {
    this.eng = eng;
    const bus = eng.ambBus;
    this.diesel = eng.osc("sawtooth", 29); this.dieselLP = eng.filter("lowpass", 240, 1); this.dieselG = eng.gain(0.65);
    this.chug = eng.osc("sine", 5.6); this.chugD = eng.gain(0.3); this.dieselAmt = eng.gain(0);
    this.diesel.connect(this.dieselLP).connect(this.dieselG).connect(this.dieselAmt);
    this.chug.connect(this.chugD).connect(this.dieselG.gain);
    this.whirrSrc = eng.noise(eng.white); this.whirrBP = eng.filter("bandpass", 700, 3); this.whirrG = eng.gain(0);
    this.whirrSrc.connect(this.whirrBP).connect(this.whirrG);
    this.hyd = eng.osc("triangle", 410); this.hydLP = eng.filter("lowpass", 900, 0.7); this.hydG = eng.gain(0);
    this.hyd.connect(this.hydLP).connect(this.hydG);
    this.beep = eng.osc("square", 1180); this.beepLP = eng.filter("lowpass", 2800, 0.7); this.beepG = eng.gain(0.5);
    this.beepLfo = eng.osc("square", 1.25); this.beepD = eng.gain(0.5); this.beepOut = eng.gain(0);
    this.beep.connect(this.beepLP).connect(this.beepG).connect(this.beepOut);
    this.beepLfo.connect(this.beepD).connect(this.beepG.gain);
    this.mix = eng.gain(1); this.air = eng.filter("lowpass", 9000, 0.5); this.out = eng.gain(0); this.pan = eng.stereo(0);
    this.mix.connect(this.air).connect(this.out).connect(this.pan);
    this.L = {
      main: new Link(this.pan, bus), diesel: new Link(this.dieselAmt, this.mix), whirr: new Link(this.whirrG, this.mix),
      hyd: new Link(this.hydG, this.mix), beep: new Link(this.beepOut, this.mix),
    };
    this.nextBeep = 0; this.beepUntil = 0; this.nextClank = 0;
    // the clank buffer (a few ms to render) is built when the main thread is idle
    const idle = typeof requestIdleCallback === "function" ? requestIdleCallback : fn => setTimeout(fn, 200);
    idle(() => { try { void eng.clankBuf; } catch { /* closed */ } });
  }
  // s: { level 0..1, fc, pan, gpu, belt, hyd, tug (bools / 0..1) }
  update(s, tSec) {
    const t = this.eng.now, L = this.L, on = s.level > 0.002;
    L.main.level(s.level, t, 4);
    setP(this.out.gain, s.level, t, 0.8);
    setP(this.air.frequency, s.fc, t, 0.3);
    setP(this.pan.pan, clamp(s.pan, -1, 1), t, 0.2);
    const dz = (s.gpu ? 0.5 : 0) + (s.tug ? 0.4 : 0);
    setP(this.dieselAmt.gain, dz * 0.5, t, 1.2); L.diesel.level(on ? dz : 0, t, 3);
    setP(this.whirrG.gain, s.belt ? 0.07 : 0, t, 1.5); L.whirr.level(on && s.belt ? 1 : 0, t, 3);
    setP(this.hydG.gain, s.hyd ? 0.035 : 0, t, 1.5); L.hyd.level(on && s.hyd ? 1 : 0, t, 3);
    if (on) setP(this.hyd.frequency, 395 + 30 * Math.sin(tSec * 0.17), t, 1);
    // reversing beepers: a few seconds at a time, every 10-30 s
    if (on && tSec > this.nextBeep) { this.beepUntil = tSec + 2.5 + Math.random() * 4; this.nextBeep = this.beepUntil + 10 + Math.random() * 20; }
    const beeping = on && tSec < this.beepUntil;
    setP(this.beepOut.gain, beeping ? 0.018 : 0, t, 0.05); L.beep.level(beeping ? 1 : 0, t, 1);
    // clanks / thuds now and then
    if (on && s.level > 0.01 && tSec > this.nextClank && this.eng._clank) {
      this.nextClank = tSec + 1.8 + Math.random() * 5.5;
      const src = this.eng.ctx.createBufferSource(), g = this.eng.gain(0.05 + Math.random() * 0.09), pn = this.eng.stereo((Math.random() - 0.5) * 0.5);
      src.buffer = this.eng.clankBuf; src.playbackRate.value = 0.85 + Math.random() * 0.3;
      src.connect(g).connect(pn).connect(this.mix);
      const k = Math.floor(Math.random() * 4), w = t + 0.02;
      src.start(w, k * 0.6, 0.58); src.onended = () => { src.disconnect(); g.disconnect(); pn.disconnect(); };
    }
  }
  off(t) { for (const l of Object.values(this.L)) l.level(0, t, 4); }
}

const setPa = (p, v, t, tc) => setP(p, v, t, tc, 0.02); // ambience: 2% steps are inaudible

// Ambient beds: wind (+ gusts), rain, airport, cockpit. Each is a few nodes; levels are driven from boot.js.
export class Ambience {
  constructor(eng) {
    this.eng = eng;
    const bus = eng.ambBus;
    // wind: pink noise, a drifting band-pass "whistle" + a low body
    this.windSrc = eng.noise(eng.pink);
    this.windBP = eng.filter("bandpass", 520, 0.9);
    this.windBody = eng.filter("lowpass", 240, 0.7);
    this.windG = eng.gain(); this.windBodyG = eng.gain(); this.windOut = eng.gain(1);
    this.windSrc.connect(this.windBP).connect(this.windG).connect(this.windOut);
    this.windSrc.connect(this.windBody).connect(this.windBodyG).connect(this.windOut);
    // rain: band-limited hiss + the procedural drop bed (stereo)
    this.rainSrc = eng.noise(eng.white);
    this.rainHP = eng.filter("highpass", 1400, 0.5);
    this.rainLP = eng.filter("lowpass", 9000, 0.5);
    this.rainG = eng.gain();
    this.rainOut = eng.gain(1);
    this.rainSrc.connect(this.rainHP).connect(this.rainLP).connect(this.rainG).connect(this.rainOut);
    this.drops = null; this.dropsG = eng.gain(0); this.dropsLP = eng.filter("lowpass", 7000, 0.5);
    this.dropsG.connect(this.dropsLP).connect(this.rainOut);
    // airport: distant rumble + slow-beating far-off engine hum, mostly via the reverb
    this.apSrc = eng.noise(eng.brown);
    this.apLP = eng.filter("lowpass", 260, 0.7);
    this.apG = eng.gain(0.16);
    this.apHum1 = eng.osc("sine", 176); this.apHum2 = eng.osc("sine", 178.7); this.apHum3 = eng.osc("triangle", 1170);
    this.apHumG = eng.gain(0.012); this.apHum3G = eng.gain(0.06);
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
    this.drift = 0; this.gustEnv = 0; this.gustTarget = 0; this.nextGust = 0; this.gustEnd = 0;
  }
  // s: { wind 0..1, gust 0..1, hi 0..1 (cruise heights: darker wind), rain 0..1, airport 0..1, cockpit 0..1, ckThrust, ckSpeed m/s }
  update(s, dt, tSec) {
    const t = this.eng.now, setP = setPa;
    // slow random drift + discrete gust "whooshes" (attack ~1.5 s, decay ~3 s) when the report has gusts
    this.drift = clamp(this.drift + (Math.random() - 0.5) * dt * 1.6 - this.drift * dt * 0.35, -0.5, 0.5);
    if (s.gust > 0.02 && tSec > this.nextGust) {
      this.gustTarget = (0.5 + 0.5 * Math.random()) * s.gust; this.gustEnd = tSec + 1.2 + Math.random() * 1.6;
      this.nextGust = tSec + 5 + Math.random() * 12 * (1.2 - s.gust);
    }
    if (tSec > this.gustEnd) this.gustTarget = 0;
    const k = 1 - Math.exp(-dt / (this.gustTarget > this.gustEnv ? 0.7 : 1.6));
    this.gustEnv += (this.gustTarget - this.gustEnv) * k;
    const g = 1 + this.drift * 0.6 + this.gustEnv * 1.6;
    const w = s.wind * (1 + this.gustEnv * 0.9);
    const hi = s.hi || 0;
    setP(this.windG.gain, 0.22 * w * g * (1 - 0.4 * hi), t, 0.5);
    setP(this.windBodyG.gain, 0.35 * w * (0.8 + 0.4 * g), t, 0.7);
    setP(this.windBP.frequency, (380 + 520 * Math.min(1.4, w * g)) * (1 - 0.35 * hi), t, 0.8);
    setP(this.windBody.frequency, 240 * (1 - 0.3 * hi) + 120 * this.gustEnv, t, 0.8);
    // rain
    if (s.rain > 0.001 && !this.drops) { // first rain: render the drop bed (a slice per tick)
      const rb = this.eng.rainStep(1.5);
      if (rb) {
        this.dropsK = rb.gain;
        this.drops = this.eng.ctx.createBufferSource(); this.drops.buffer = rb.buf; this.drops.loop = true;
        this.drops.start(0, Math.random() * 2.5); this.drops.connect(this.dropsG);
      }
    }
    setP(this.rainG.gain, 0.11 * Math.pow(s.rain, 1.3), t, 0.8);
    setP(this.rainLP.frequency, 6500 + 3000 * s.rain, t, 1);
    setP(this.dropsG.gain, 0.35 * (this.dropsK || 0) * Math.sqrt(s.rain), t, 0.8);
    setP(this.dropsLP.frequency, 4500 + 4000 * s.rain, t, 1);
    // airport
    setP(this.apOut.gain, 0.5 * s.airport, t, 1.2);
    setP(this.apHumG.gain, 0.012 * (0.7 + 0.3 * Math.sin(tSec * 0.21)), t, 1);
    const G = this.G;
    G.wind.level(s.wind, t); G.rain.level(s.rain, t); G.ap.level(s.airport, t); G.apRev.level(s.airport, t); G.ck.level(s.cockpit, t);
    if (this.gustEnv > 0.01) G.wind.set(true);
    const ck = s.cockpit, sp = clamp(s.ckSpeed / 250, 0, 1), th = s.ckThrust ?? 0;
    setP(this.ckOut.gain, 0.9 * ck, t, 0.4);
    if (ck > 0 || G.ck.on) {
      setP(this.ckRumbleG.gain, 0.25 + 0.45 * sp, t, 0.6);
      setP(this.ckAirG.gain, 0.03 + 0.16 * sp, t, 0.6);
      setP(this.ckAirBP.frequency, 900 + 1600 * sp, t, 0.8);
      setP(this.ckDroneG.gain, th > 0 ? 0.04 + 0.09 * th : 0, t, 1.2);
      setP(this.ckDrone.frequency, 62 + 46 * th, t, 1.5);
    }
  }
}
