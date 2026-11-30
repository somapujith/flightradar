// Drone-cam radio: quiet, squelched radio calls for the aircraft the drone camera follows, sitting under
// the engine sound. Reuses the ATC add-on wherever it can:
//  - its transcript: window.__atc.engine "line" events for this aircraft (real phraseology generated from
//    the movements at the focused airport: clearances, taxi, take-off, approach, landing, ...);
//  - its Speaker (Web Speech voices for controller / pilot) at a low utterance volume, with a squelch
//    click + static bed from Web Audio around each transmission;
//  - its phraseology toolkit for a small en-route generator (climb / descend / hand-off / check-in) when
//    the aircraft is away from the ATC airport and the frequency would otherwise stay silent.
// Speech synthesis output cannot be routed through Web Audio, so "ducking" = a low utterance volume
// (scaled with the sound volume). Nothing is spoken while the ATC add-on's own voice is on (it already
// reads every line) or while it plays the ATIS.
import { Speaker } from "../atc/speech.js";
import { L, CS, FL, FREQ, HDG, ALT, finish } from "../atc/phrase.js";

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const SILENT_MS = 60000; // en-route call when the ATC add-on said nothing for this aircraft for this long
const GAP_MS = [55000, 115000]; // between generated exchanges

export class DroneRadio {
  constructor(eng) {
    this.eng = eng;
    this.sp = null; this.id = null; this.unsub = null; this.enabled = false; this.speaking = false;
    this.lastAtc = 0; this.nextGen = 0; this.vol = 0.3; this.n = 0;
    this.log = [];
  }
  speaker() {
    if (!this.sp) {
      this.sp = new Speaker();
      this.sp.volume = this.vol;
      this.sp.onspeak = (item, on) => {
        this.speaking = on;
        try { if (this.eng.ctx.state === "running") this.eng.squelch(on, 0.04); } catch { /* audio closed */ }
      };
    }
    return this.sp;
  }
  setVolume(v) { this.vol = clamp(0.42 * v, 0.03, 0.4); if (this.sp) this.sp.volume = this.vol; }
  // subscribe to the ATC transcript once that add-on is up (it installs independently)
  attach() {
    if (this.unsub) return;
    const eng = window.__atc?.engine;
    if (typeof eng?.on === "function") this.unsub = eng.on(ev => { try { this.onAtc(ev); } catch (e) { console.warn("[audio] radio", e); } });
  }
  atcBusy() { const a = window.__atc; return !!(a?.ui?.voice || a?.speaker?.mode === "atis" || a?.speaker?.speaking); }
  onAtc(ev) {
    if (!this.enabled || ev?.type !== "line" || this.id == null) return;
    const l = ev.line;
    if (!l || l.backfill || l.acId == null || String(l.acId) !== String(this.id)) return;
    this.lastAtc = Date.now();
    this.say(l.s || l.t, l.who === "pilot" ? "pilot" : "atc", "atc");
  }
  say(text, role, src) {
    if (!text || this.atcBusy()) return;
    const sp = this.speaker();
    this.n++;
    this.log.push({ t: Date.now(), role, src, text, spoken: sp.ok });
    if (this.log.length > 24) this.log.splice(0, this.log.length - 24);
    if (sp.ok) sp.say(text, role, 3);
  }
  // per control tick. id: followed aircraft (drone cam) or null; e: its layer entry; on: sound running
  tick(id, e, on, nowMs) {
    this.attach();
    if (!on || id == null) { if (this.enabled) this.stop(); this.enabled = false; this.id = null; return; }
    if (id !== this.id) { this.stop(); this.id = id; this.nextGen = nowMs + 6000 + Math.random() * 6000; }
    this.enabled = true;
    if (e && nowMs > this.nextGen && nowMs - this.lastAtc > SILENT_MS && !this.atcBusy() && !this.sp?.speaking) {
      const ex = enrouteExchange(e, nowMs);
      this.nextGen = nowMs + (ex ? GAP_MS[0] + Math.random() * (GAP_MS[1] - GAP_MS[0]) : 8000); // nothing to say yet: look again soon
      if (ex) for (const l of ex) this.say(l.s, l.who, "enroute");
    }
  }
  stop() {
    const a = window.__atc;
    // speechSynthesis.cancel() is global: never cut the ATC add-on's own voice / ATIS
    if (this.sp?.speaking && !a?.ui?.voice && a?.speaker?.mode !== "atis") this.sp.stop();
    else if (this.sp) this.sp.queue = [];
    if (this.speaking) { this.speaking = false; try { this.eng.squelch(false, 0.04); } catch { /* closed */ } }
  }
}

// One short en-route exchange for an airborne aircraft (controller instruction + pilot read-back, or a
// check-in), from its current state. Ground movements are the ATC add-on's job.
export function enrouteExchange(e, nowMs = Date.now()) {
  const m = e.ac?.meta || {};
  if (e.gnd) return null;
  const c = CS(m.cs, m.reg, m.type, false);
  if (!c.t) return null;
  const ft = e.altFt || 0, vs = e.vs || 0, lat = e.lat || 0, lon = e.lon || 0;
  const r = hash(`${e.ac?.id}|${Math.floor(nowMs / 60000)}`);
  const unit = lon < -30 && lat > 5 ? "Center" : "Control";
  const fl = Math.round(ft / 1000) * 10;
  const freq = 118 + ((r % 720) * 0.025); // 118.000 .. 135.975, 25 kHz channels
  const ex = [];
  const atc = l => ex.push({ ...finish(l), who: "atc" }), pilot = l => ex.push({ ...finish(l), who: "pilot" });
  if (vs > 3 && ft > 3000) {
    const tgt = Math.min(410, Math.max(fl + 30, Math.ceil((fl + 40) / 20) * 20));
    atc(L`${c}, climb ${FL(tgt)}`); pilot(L`Climb ${FL(tgt)}, ${c}`);
  } else if (vs < -3 && ft > 7000) {
    if (ft > 12000) { const tgt = Math.max(80, Math.floor((fl - 50) / 10) * 10); atc(L`${c}, descend ${FL(tgt)}`); pilot(L`Descend ${FL(tgt)}, ${c}`); }
    else { const a = Math.max(3000, Math.floor((ft - 2500) / 1000) * 1000); atc(L`${c}, descend altitude ${ALT(a)}`); pilot(L`Descend altitude ${ALT(a)}, ${c}`); }
  } else if (ft > 12000) {
    if (r % 2) { atc(L`${c}, contact ${unit} ${FREQ(freq)}`); pilot(L`${FREQ(freq)}, ${c}`); }
    else { pilot(L`${unit}, ${c}, ${FL(fl)}`); atc(L`${c}, ${unit}, identified`); }
  } else if (ft > 2500 && (r % 3 || Math.abs(vs) < 3)) {
    const h = ((Math.round(((e.hdg || 0) + (r % 2 ? 20 : -20)) / 10) * 10) % 360 + 360) % 360 || 360;
    const dir = r % 2 ? "right" : "left";
    atc(L`${c}, turn ${dir} heading ${HDG(h)}`); pilot(L`${cap(dir)} heading ${HDG(h)}, ${c}`);
  } else if (ft > 400) { // low: hand-off to the tower (arriving) or to departure (climbing out)
    const f2 = 118 + ((r >>> 4) % 120) * 0.025, unit2 = vs < 0 ? "Tower" : "Departure";
    atc(L`${c}, contact ${unit2} ${FREQ(f2)}`); pilot(L`${unit2} ${FREQ(f2)}, ${c}`);
  } else return null;
  return ex;
}

const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
