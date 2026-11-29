// ATC radio UI: bottom-centre "radio strip" (station, ATIS letter, last transmission, voice toggle)
// expanding into a drawer with Transcript / ATIS / Info tabs. Dock toggle in #addon-dock.
import { freqText } from "./phrase.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hhmmss = ts => new Date(ts).toISOString().slice(11, 19);
const hhmm = ts => new Date(ts).toISOString().slice(11, 16);
const UNITS = ["DEL", "GND", "TWR", "APP", "DEP", "ATIS"];
const PREF = "aeroscope.atc.ui";
const prefs = {
  get() { try { return JSON.parse(localStorage.getItem(PREF) || "{}"); } catch { return {}; } },
  set(v) { try { localStorage.setItem(PREF, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

const ICON = {
  tower: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8M10 21l1-9h2l1 9M7 8h10l-1.5 4h-7z"/><path d="M12 8V5M9.5 3.5a3.5 3.5 0 0 1 5 0"/></svg>`,
  voiceOn: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>`,
  voiceOff: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l5 6M22 9l-5 6"/></svg>`,
  play: `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M7 5v14l12-7z"/></svg>`,
  stop: `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>`,
  chev: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>`,
};

export class AtcUI {
  constructor(engine, speaker, api) {
    this.E = engine; this.S = speaker; this.api = api;
    const p = prefs.get();
    this.open = !!p.open; this.tab = p.tab || "log"; this.voice = false; // radio voice always starts muted
    // Hidden by default (user request): the radio only shows when opened via its dock button or A.
    // `v2` resets earlier saved "visible" preferences once.
    this.hidden = p.v2 ? !!p.hidden : true;
    this.filter = new Set(Array.isArray(p.filter) && p.filter.length ? p.filter : UNITS);
    this.unread = 0;
    this.stick = true;
    this.build();
    engine.on(ev => this.onEngine(ev));
    speaker.onstate = () => this.paintAtisBtn();
    this.infoTimer = setInterval(() => { if (this.open && this.tab === "info" && !document.hidden) this.renderInfo(); }, 1000);
  }

  save() { prefs.set({ v2: true, open: this.open, tab: this.tab, filter: [...this.filter], hidden: this.hidden }); }

  build() {
    const root = document.createElement("div");
    root.id = "atc-root";
    root.innerHTML = `
      <section class="atc-drawer" aria-label="Airport radio">
        <header class="atc-head">
          <nav class="atc-tabs"><button data-tab="log">Transcript</button><button data-tab="atis">ATIS</button><button data-tab="info">Live info</button></nav>
          <div class="atc-chips">${UNITS.map(u => `<button data-u="${u}" class="u-${u}">${u}</button>`).join("")}</div>
        </header>
        <div class="atc-body">
          <div class="atc-log" data-pane="log"><div class="atc-empty">Listening… transmissions appear here as aircraft push, taxi, take off and land.</div></div>
          <div class="atc-atisp" data-pane="atis"></div>
          <div class="atc-info" data-pane="info"></div>
          <button class="atc-newer" hidden>New transmissions ↓</button>
        </div>
      </section>
      <div class="atc-strip">
        <span class="atc-led" title="Receiving"></span>
        <div class="atc-id"><b></b><small></small></div>
        <button class="atc-letter" title="ATIS — click to play / stop"><small>ATIS</small><b>–</b></button>
        <div class="atc-now"><span class="atc-nu"></span><span class="atc-nt">Tuning…</span></div>
        <button class="atc-voice" title="Radio voice (spoken transmissions)">${ICON.voiceOff}</button>
        <button class="atc-exp" title="Transcript, ATIS & info (A)">${ICON.chev}<i class="atc-badge" hidden></i></button>
      </div>`;
    document.body.appendChild(root);
    this.root = root;
    const $ = s => root.querySelector(s);
    this.el = {
      drawer: $(".atc-drawer"), log: $(".atc-log"), atis: $(".atc-atisp"), info: $(".atc-info"), newer: $(".atc-newer"),
      id: $(".atc-id b"), idSub: $(".atc-id small"), letter: $(".atc-letter b"), letterBtn: $(".atc-letter"),
      nu: $(".atc-nu"), nt: $(".atc-nt"), led: $(".atc-led"), voice: $(".atc-voice"), exp: $(".atc-exp"), badge: $(".atc-badge"), chips: $(".atc-chips"),
    };
    root.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => this.setTab(b.dataset.tab)));
    this.el.chips.addEventListener("click", e => {
      const b = e.target.closest("[data-u]");
      if (!b) return;
      const u = b.dataset.u;
      // click: solo that unit; click the soloed unit again (or shift-click): back to all
      if (e.shiftKey) { if (this.filter.has(u)) this.filter.delete(u); else this.filter.add(u); if (!this.filter.size) UNITS.forEach(x => this.filter.add(x)); }
      else if (this.filter.size === 1 && this.filter.has(u)) UNITS.forEach(x => this.filter.add(x));
      else { this.filter.clear(); this.filter.add(u); }
      this.save(); this.paintChips(); this.renderLog();
    });
    this.el.exp.addEventListener("click", () => this.setOpen(!this.open));
    this.el.voice.addEventListener("click", () => this.setVoice(!this.voice));
    this.el.letterBtn.addEventListener("click", () => this.toggleAtis());
    root.addEventListener("click", e => {
      const cs = e.target.closest("[data-ac]");
      if (cs) { e.preventDefault(); this.api?.select?.(cs.dataset.ac, e.shiftKey || e.detail > 1); }
      if (e.target.closest(".atc-play")) this.toggleAtis();
    });
    this.el.log.addEventListener("scroll", () => {
      const l = this.el.log;
      this.stick = l.scrollHeight - l.scrollTop - l.clientHeight < 30;
      if (this.stick) this.el.newer.hidden = true;
    }, { passive: true });
    this.el.newer.addEventListener("click", () => { this.stick = true; this.scrollEnd(); this.el.newer.hidden = true; });
    this.mountDock();
    this.paintChips();
    this.setTab(this.tab, true);
    this.setOpen(this.open, true);
    this.applyVisible();
    if (!this.S.ok) { this.el.voice.disabled = true; this.el.voice.title = "Speech synthesis not available in this browser"; }
  }

  mountDock() {
    const dock = document.getElementById("addon-dock");
    const b = document.createElement("button");
    b.className = "atc-dockbtn";
    b.title = "Airport radio: ATIS, tower & ground transcript (A)";
    b.innerHTML = ICON.tower;
    b.addEventListener("click", () => { this.hidden = !this.hidden; if (!this.hidden) this.setOpen(true); this.applyVisible(); this.save(); });
    if (dock) dock.appendChild(b);
    else { b.classList.add("atc-dockfix"); document.body.appendChild(b); }
    this.dockBtn = b;
  }

  applyVisible() {
    const has = !!this.E.ap;
    this.root.classList.toggle("off", this.hidden || !has);
    this.dockBtn?.classList.toggle("on", !this.hidden && has);
  }

  /** A shortcut: show + toggle the drawer */
  toggle() {
    // show the radio with its drawer open, or hide it completely (no leftover strip)
    this.hidden = !this.hidden;
    if (!this.hidden) this.setOpen(true);
    this.applyVisible(); this.save();
  }

  setOpen(v, initial) {
    this.open = v;
    this.root.classList.toggle("open", v);
    this.el.exp.title = v ? "Collapse (A)" : "Transcript, ATIS & info (A)";
    if (v) { this.unread = 0; this.paintBadge(); this.renderTab(); }
    if (!initial) this.save();
  }

  setTab(t, initial) {
    this.tab = t;
    this.root.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("on", b.dataset.tab === t));
    this.root.querySelectorAll("[data-pane]").forEach(p => (p.hidden = p.dataset.pane !== t));
    this.el.chips.hidden = t !== "log";
    this.el.newer.hidden = true;
    if (!initial) this.save();
    this.renderTab();
  }

  renderTab() {
    if (!this.open) return;
    if (this.tab === "log") this.renderLog();
    else if (this.tab === "atis") this.renderAtis();
    else this.renderInfo();
  }

  setVoice(v) {
    this.voice = v && this.S.ok;
    this.el.voice.innerHTML = this.voice ? ICON.voiceOn : ICON.voiceOff;
    this.el.voice.classList.toggle("on", this.voice);
    this.el.voice.title = this.voice ? "Radio voice on — click to mute" : "Radio voice (spoken transmissions)";
    if (!this.voice && this.S.mode !== "atis") this.S.stop();
    if (this.voice) this.S.pickVoices(this.E.C?.us);
  }

  toggleAtis() {
    if (!this.S.ok) { this.api?.toast?.("Speech synthesis is not available in this browser", 2500); return; }
    if (this.S.mode === "atis") { this.S.stop(); return; }
    const a = this.E.atis;
    if (!a) return;
    this.S.pickVoices(this.E.C?.us);
    this.S.playAtis(a.s);
  }

  paintAtisBtn() {
    const on = this.S.mode === "atis";
    this.el.letterBtn.classList.toggle("playing", on);
    this.root.querySelectorAll(".atc-play").forEach(b => { b.innerHTML = `${on ? ICON.stop : ICON.play}<span>${on ? "Stop" : "Play ATIS"}</span>`; b.classList.toggle("playing", on); });
  }

  paintChips() { this.el.chips.querySelectorAll("[data-u]").forEach(b => b.classList.toggle("on", this.filter.has(b.dataset.u) && this.filter.size < UNITS.length)); }
  paintBadge() { this.el.badge.hidden = !this.unread || this.open; this.el.badge.textContent = this.unread > 99 ? "99+" : String(this.unread); }

  // ---------------------------------------------------------------- engine events
  onEngine(ev) {
    if (ev.type === "reset") {
      this.S.stop();
      const ap = ev.ap;
      this.applyVisible();
      if (!ap) return;
      this.el.id.textContent = ap.icao;
      this.el.idSub.textContent = this.E.freqs ? `TWR ${freqText(this.E.freqs.twr)}` : "";
      this.el.nu.textContent = "";
      this.el.nu.className = "atc-nu";
      this.el.nt.textContent = `Tuned to ${ap.name || ap.icao}`;
      this.el.letter.textContent = "–";
      this.unread = 0; this.paintBadge();
      this.el.log.innerHTML = `<div class="atc-empty">Listening on ${esc(ap.icao)} frequencies… transmissions appear here as aircraft push back, taxi, take off and land.</div>`;
      this.renderTab();
    } else if (ev.type === "atis") {
      this.el.letter.textContent = ev.atis.letter;
      this.el.letterBtn.title = `ATIS information ${ev.atis.letter} — click to play`;
      if (this.open && this.tab === "atis") this.renderAtis();
    } else if (ev.type === "line") {
      const l = ev.line;
      this.el.nu.textContent = `${l.unit}${l.freq ? " " + freqText(l.freq) : ""}`;
      this.el.nu.className = `atc-nu u-${l.unit}`;
      this.el.nt.innerHTML = `<b class="${l.who}">${esc(l.who === "atc" ? l.station : l.cs || "")}</b> ${esc(l.who === "pilot" && l.cs ? stripCs(l.t, l.cs) : l.t)}`;
      this.el.nt.title = l.t;
      if (!l.backfill) { this.el.led.classList.remove("rx"); void this.el.led.offsetWidth; this.el.led.classList.add("rx", l.who); }
      if (this.filter.has(l.unit)) {
        if (this.open && this.tab === "log") this.appendLine(l);
        else if (!l.backfill) { this.unread++; this.paintBadge(); }
        if (this.voice && !l.backfill) this.S.say(l.s, l.who === "pilot" ? "pilot" : "atc");
      }
    }
  }

  // ---------------------------------------------------------------- transcript
  lineHtml(l) {
    const who = l.who === "atc" ? esc(l.station) : l.acId ? `<button class="atc-cs" data-ac="${esc(l.acId)}">${esc(l.cs || "")}</button>` : esc(l.cs || "");
    let body = esc(l.who === "pilot" && l.cs ? stripCs(l.t, l.cs) : l.t);
    if (l.who === "atc" && l.cs && l.acId) body = body.replace(esc(l.cs), `<button class="atc-cs" data-ac="${esc(l.acId)}" title="Select aircraft">${esc(l.cs)}</button>`);
    return `<div class="atc-l ${l.who} u-${l.unit}${l.ga ? " ga" : ""}${l.backfill ? " old" : ""}"><time>${hhmmss(l.ts)}</time><span class="atc-u">${l.unit}</span><div class="atc-m"><span class="atc-w">${who}</span><span class="atc-t">${body}</span></div></div>`;
  }

  renderLog() {
    if (!this.open || this.tab !== "log") return;
    const rows = this.E.lines.filter(l => this.filter.has(l.unit)).slice(-160);
    this.el.log.innerHTML = rows.length ? rows.map(l => this.lineHtml(l)).join("") : `<div class="atc-empty">${this.E.ap ? `Listening on ${esc(this.E.ap.icao)}${this.filter.size < UNITS.length ? ` (${[...this.filter].join(", ")})` : ""}… transmissions appear here as aircraft push back, taxi, take off and land.` : "Fly to an airport to tune its frequencies."}</div>`;
    this.stick = true;
    this.scrollEnd();
  }

  appendLine(l) {
    const log = this.el.log;
    log.querySelector(".atc-empty")?.remove();
    log.insertAdjacentHTML("beforeend", this.lineHtml(l));
    while (log.childElementCount > 180) log.firstElementChild.remove();
    if (this.stick) this.scrollEnd(); else this.el.newer.hidden = false;
  }

  scrollEnd() { const l = this.el.log; l.scrollTop = l.scrollHeight; }

  // ---------------------------------------------------------------- ATIS
  renderAtis() {
    const a = this.E.atis, ap = this.E.ap;
    if (!a || !ap) { this.el.atis.innerHTML = `<div class="atc-empty">No ATIS — not tuned to an airport.</div>`; return; }
    const on = this.S.mode === "atis";
    const cat = (a.cat || "").toUpperCase();
    this.el.atis.innerHTML = `
      <div class="atc-atis-top">
        <div class="atc-bigletter"><small>INFO</small><b>${esc(a.letter)}</b></div>
        <div class="atc-atis-meta">
          <div class="atc-atis-name">${esc(this.E.C ? `${ap.icao} · ${ap.name}` : ap.icao)}</div>
          <div class="dim">${esc(a.time)}Z · ${esc(a.src)} · ATIS ${freqText(this.E.freqs.atis)}${cat ? ` · <span class="atc-cat c-${esc(cat)}">${esc(cat)}</span>` : ""}</div>
        </div>
        <button class="atc-play${on ? " playing" : ""}" ${this.S.ok ? "" : "disabled title=\"Speech synthesis unavailable\""}>${on ? ICON.stop : ICON.play}<span>${on ? "Stop" : "Play ATIS"}</span></button>
      </div>
      <div class="atc-atis-grid">${a.lines.filter(x => x.k !== "Time").map(x => `<div><label>${esc(x.k)}</label><b>${esc(x.v)}</b></div>`).join("")}</div>
      <p class="atc-atis-text">${esc(a.s)}</p>
      ${this.E.metar?.raw ? `<div class="atc-raw"><label>METAR</label>${esc(this.E.metar.raw)}</div>` : ""}`;
  }

  // ---------------------------------------------------------------- live info card
  renderInfo() {
    const d = this.E.info();
    if (!d) { this.el.info.innerHTML = `<div class="atc-empty">Fly to an airport to tune its frequencies.</div>`; return; }
    const f = d.freqs, a = d.atis;
    const fr = [["ATIS", f.atis], [d.names.short + (this.E.C?.us ? " Clearance" : " Delivery"), f.del], [d.names.short + " Ground", f.gnd], [d.names.short + " Tower", f.twr], [d.names.app + " Approach", f.app], [d.names.app + " Departure", f.dep]];
    const cat = (a?.cat || d.metar?.cat || "").toUpperCase();
    const row = (r, arr) => `<tr${r.id ? ` data-ac="${esc(r.id)}" class="click"` : ""}><td class="t">${r.t ? `${r.est ? "~" : ""}${hhmm(r.t)}` : "—"}</td><td><b>${esc(r.cs || r.fl || "")}</b></td><td class="o">${esc(r.other || "")}</td><td class="r">${esc(r.rwy || "")}</td><td class="s">${esc(r.status || "")}</td></tr>`;
    const list = (rows, arr) => rows.length ? `<table>${rows.map(r => row(r, arr)).join("")}</table>` : `<div class="dim small">${arr ? "No inbound traffic" : "No departures queued"}</div>`;
    const span = d.exact || d.since >= 60 ? "last hour" : `last ${Math.max(1, d.since)} min (since tuned)`;
    this.el.info.innerHTML = `
      <div class="atc-info-grid">
        <section><h4>Frequencies</h4><div class="atc-freqs">${fr.map(([n, v]) => `<div><span>${esc(n)}</span><b>${freqText(v)}</b></div>`).join("")}</div></section>
        <section><h4>Runways &amp; weather</h4>
          <div class="atc-kv"><span>ATIS</span><b class="atc-l1">${esc(a?.letter || "–")}</b></div>
          <div class="atc-kv"><span>Landing</span><b>${esc(a?.arr?.join(" · ") || "—")}</b></div>
          <div class="atc-kv"><span>Departing</span><b>${esc(a?.dep?.join(" · ") || "—")}</b></div>
          <div class="atc-kv"><span>Wind</span><b>${esc(a?.lines.find(x => x.k === "Wind")?.v || "—")}</b></div>
          <div class="atc-kv"><span>Category</span><b>${cat ? `<span class="atc-cat c-${esc(cat)}">${esc(cat)}</span>` : "—"}</b></div>
          <div class="atc-kv"><span>Movements</span><b><i class="up">▲</i>${d.deps1h} <i class="dn">▼</i>${d.arrs1h}</b></div>
          <div class="atc-kv dim small"><span></span><span>${esc(span)}</span></div>
        </section>
      </div>
      <div class="atc-next">
        <section><h4>Next departures</h4>${list(d.nextDep, false)}</section>
        <section><h4>${d.exact ? "Next arrivals" : "Inbound"}</h4>${list(d.nextArr, true)}</section>
      </div>
      <div class="atc-foot dim">Frequencies are indicative · transmissions are generated from ${d.exact ? "simulated flight timelines" : "observed traffic (positions & phase changes)"} — not a live audio feed.</div>`;
  }
}

/** pilot lines end with their callsign: keep the transcript compact by showing it once in the speaker column */
function stripCs(t, cs) {
  const s = t.endsWith(`, ${cs}`) ? t.slice(0, -cs.length - 2) : t.startsWith(`${cs}, `) ? t.slice(cs.length + 2) : t;
  return s.charAt(0).toUpperCase() + s.slice(1);
}
