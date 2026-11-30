// Web Speech API wrapper: distinct controller / pilot / ATIS voices, a short bounded queue
// (stale lines are dropped rather than read late), sentence-chunking for long ATIS broadcasts.
const synth = typeof window !== "undefined" ? window.speechSynthesis : null;

export class Speaker {
  constructor() {
    this.ok = !!synth && typeof SpeechSynthesisUtterance !== "undefined";
    this.queue = [];
    this.busy = false;
    this.voices = { atc: null, pilot: null, atis: null };
    this.onstate = null;
    this.mode = null; // "atis" while the ATIS broadcast is playing
    this.volume = 0.95; // utterance volume (the sound add-on's drone radio speaks quieter)
    this.onspeak = null; // optional (item, speaking) hook: radio squelch / static around each line
    if (!this.ok) return;
    this.pickVoices();
    try { synth.addEventListener?.("voiceschanged", () => this.pickVoices()); } catch { /* old API */ }
  }

  pickVoices(us) {
    if (!this.ok) return;
    let all = [];
    try { all = synth.getVoices() || []; } catch { all = []; }
    const en = all.filter(v => /^en([-_]|$)/i.test(v.lang));
    if (!en.length) { this.voices = { atc: null, pilot: null, atis: null }; return; }
    const pref = us ? /en[-_]US/i : /en[-_](GB|IE|AU)/i;
    const score = v => (pref.test(v.lang) ? 4 : 0) + (/natural|neural|online/i.test(v.name) ? 3 : 0) + (/google|microsoft/i.test(v.name) ? 1 : 0) - (v.localService === false ? 0 : 0);
    const sorted = [...en].sort((a, b) => score(b) - score(a));
    const male = sorted.filter(v => /male|guy|david|george|ryan|daniel|mark|james|thomas|brian|christopher|eric|guy/i.test(v.name) && !/female/i.test(v.name));
    const atc = sorted[0];
    const pilot = (male.find(v => v !== atc) || sorted.find(v => v !== atc && v.lang !== atc.lang) || sorted.find(v => v !== atc) || atc);
    const atis = sorted.find(v => v !== atc && v !== pilot) || atc;
    this.voices = { atc, pilot, atis };
    this.us = us;
  }

  get speaking() { return this.busy || this.queue.length > 0; }

  /** role: "atc" | "pilot" — drops the line if more than `maxQueue` are already waiting */
  say(text, role = "atc", maxQueue = 2) {
    if (!this.ok || !text) return;
    if (this.mode === "atis") return;
    if (this.queue.length >= maxQueue) this.queue.splice(0, this.queue.length - maxQueue + 1);
    this.queue.push({ text, role, t: Date.now() });
    this.pump();
  }

  /** read the ATIS (interrupts radio playback); resolves when finished or stopped */
  playAtis(text) {
    if (!this.ok) return;
    this.stop();
    this.mode = "atis";
    const parts = text.split(/(?<=\.)\s+/).filter(Boolean);
    for (const p of parts) this.queue.push({ text: p, role: "atis", t: Date.now(), atis: true });
    this.onstate?.();
    this.pump();
  }

  stop() {
    this.queue = [];
    this.mode = null;
    this.busy = false;
    try { synth?.cancel(); } catch { /* ignore */ }
    this.onstate?.();
  }

  pump() {
    if (!this.ok || this.busy) return;
    let item = this.queue.shift();
    while (item && !item.atis && Date.now() - item.t > 12000) item = this.queue.shift(); // too old to be useful
    if (!item) { if (this.mode === "atis") { this.mode = null; this.onstate?.(); } return; }
    const u = new SpeechSynthesisUtterance(item.text);
    const v = this.voices[item.role] || this.voices.atc;
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = this.us ? "en-US" : "en-GB";
    u.rate = item.role === "pilot" ? 1.18 : item.role === "atis" ? 1.04 : 1.12;
    u.pitch = item.role === "pilot" ? (v === this.voices.atc ? 0.78 : 0.95) : item.role === "atis" ? 1.0 : 1.06;
    u.volume = this.volume;
    this.busy = true;
    let done = false;
    const next = () => { if (done) return; done = true; this.busy = false; clearTimeout(guard); try { this.onspeak?.(item, false); } catch { /* hook */ } setTimeout(() => this.pump(), item.atis ? 120 : 380); };
    // some engines never fire onend (or have no audio device): don't wedge the queue
    const guard = setTimeout(next, 2500 + item.text.length * 110);
    u.onend = next; u.onerror = next;
    u.onstart = () => { try { this.onspeak?.(item, true); } catch { /* hook */ } };
    try { synth.speak(u); } catch { next(); }
  }
}
