// Selected-flight card: header, livery illustration (or FR24 photo), route with times & progress,
// live data, ATC transcript for this flight (from window.__atc), aircraft / airline facts, sim timeline.
// Built once per selection; update() runs at the HUD tick (≤4 Hz) and only touches changed fields.
import { AIRLINE_NAMES, AIRLINE_IATA, TYPE_NAMES, CATEGORY_INFO, liveryOf } from "../data/aircraftTypes.js";
import { aircraftIcon } from "../render/textures.js";
import { telephony } from "../atc/telephony.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad2 = n => String(n).padStart(2, "0");
const hhmm = ms => { const d = new Date(ms); return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`; };
const UNIT_NAMES = { DEL: "Delivery", GND: "Ground", TWR: "Tower", APP: "Approach", DEP: "Departure", ATIS: "ATIS" };
const SRC_NAMES = { fr24: "FlightRadar24", adsb: "ADS-B · adsb.lol" };

const ICON = {
  back: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>`,
  locate: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="2" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>`,
  plane: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M21 15.5v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V8.5l-8 5v2l8-2.5V18l-2 1.5V21l3.5-1 3.5 1v-1.5L13 18v-5z" transform="rotate(90 12 12)"/></svg>`,
  radio: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 12a7 7 0 0 1 14 0M8.5 12a3.5 3.5 0 0 1 7 0"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><path d="M12 13v8"/></svg>`,
};

// ------------------------------------------------------------------ naming helpers
const shortAirline = n => String(n || "").replace(/\s+(Air\s?Lines|Airlines|Airline)$/i, "").trim();

/** "United 1597" style title, plus the airline's display name. */
export function flightTitle(f) {
  const m = f.meta, d = f.details || {};
  const al = d.airlineIcao || m.al || "";
  const full = d.airline || AIRLINE_NAMES[al] || "";
  const name = d.airlineShort && d.airlineShort.length <= full.length ? shortAirline(d.airlineShort) : shortAirline(full);
  const fl = d.flight || m.fl || "";
  let num = fl ? fl.slice(2).replace(/^[^0-9]+/, "") : "";
  if (!num && m.cs) num = (m.cs.match(/^[A-Z]{3}(\d[0-9A-Z]*)$/) || [])[1] || "";
  const fallback = m.cs || fl || m.reg || f.id.toUpperCase();
  return { title: name && num ? `${name} ${num}` : fallback, airline: full, al };
}

// ------------------------------------------------------------------ livery illustration
// Prefer the livery engine's liveryThumb() when that module exists; otherwise tint our top-down icon.
const liveryMods = import.meta.glob("../render/livery*.js");
let thumbFnP = null;
function liveryThumbFn() {
  if (!thumbFnP) thumbFnP = (async () => {
    for (const load of Object.values(liveryMods)) {
      try { const mod = await load(); if (typeof mod.liveryThumb === "function") return mod.liveryThumb; } catch { /* optional module */ }
    }
    return null;
  })();
  return thumbFnP;
}
const css = c => `rgb(${c.map(v => Math.round(v * 255)).join(",")})`;
const artCache = new Map();
function fallbackArt(al, seed, category) {
  const key = `${al}|${al ? "" : seed}|${category}`;
  if (artCache.has(key)) return artCache.get(key);
  const p = new Promise(resolve => {
    const kind = CATEGORY_INFO[category]?.icon || "narrow";
    const img = new Image();
    img.onload = () => {
      try {
        const [c1, c2] = liveryOf(al, seed);
        const s = document.createElement("canvas"); s.width = s.height = 64;
        const g = s.getContext("2d");
        g.drawImage(img, 0, 0);
        g.globalCompositeOperation = "source-atop";
        const gr = g.createLinearGradient(0, 4, 0, 62);
        gr.addColorStop(0, "#f8fafc"); gr.addColorStop(0.55, "#dfe6ee"); gr.addColorStop(0.66, css(c1)); gr.addColorStop(1, css(c1));
        g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
        g.fillStyle = css(c2); g.globalAlpha = 0.85; g.fillRect(31, 10, 2, 40); // cheat line
        g.globalAlpha = 0.35; g.fillStyle = "#0a1220"; g.fillRect(30.4, 4.5, 3.2, 3.2); // cockpit glazing
        const W = 640, H = 280, c = document.createElement("canvas"); c.width = W; c.height = H;
        const x = c.getContext("2d");
        x.imageSmoothingEnabled = true; x.imageSmoothingQuality = "high";
        x.translate(W / 2, H / 2 - 6); x.rotate(Math.PI * 0.27); x.scale(3.1, 3.1);
        x.shadowColor = "rgba(0,0,0,0.55)"; x.shadowBlur = 22; x.shadowOffsetX = 18; x.shadowOffsetY = 30;
        x.drawImage(s, -32, -32);
        resolve(c.toDataURL("image/png"));
      } catch { resolve(""); }
    };
    img.onerror = () => resolve("");
    img.src = aircraftIcon(kind);
  });
  artCache.set(key, p);
  return p;
}
// 3D livery viewer (three.js, lazy): the aircraft's real model with its baked livery
const viewerMods = import.meta.glob("../render/liveryViewer.js");
function loadViewer() {
  const load = Object.values(viewerMods)[0];
  return load ? load().catch(() => null) : Promise.resolve(null);
}
async function liveryArt(al, seed, category) {
  const fn = await liveryThumbFn();
  if (fn) { try { const u = await fn(al, category); if (u) return u; } catch { /* fall back */ } }
  return fallbackArt(al, seed, category);
}

// ------------------------------------------------------------------ time helpers
const tzLabel = off => { if (!Number.isFinite(off)) return ""; const m = Math.round(off / 60), s = m < 0 ? "−" : "+", a = Math.abs(m); return `UTC${s}${Math.floor(a / 60)}${a % 60 ? ":" + pad2(a % 60) : ""}`; };
function timeBlock(side, label, main, sched, tz, tzOffset, approx) {
  if (!main) return `<div class="fc-time${side}"><label>${esc(label)}</label><b class="dim">—</b></div>`;
  const local = Number.isFinite(tzOffset) ? `${hhmm((main + tzOffset) * 1000)} local · ${esc(tz || tzLabel(tzOffset))}` : "";
  let delay = "";
  if (sched && main !== sched) {
    const dm = Math.round((main - sched) / 60);
    delay = dm >= 15 ? `<i class="late">+${dm}m</i>` : dm <= -5 ? `<i class="early">${-dm}m early</i>` : `<i class="ok">on time</i>`;
  }
  return `<div class="fc-time${side}"><label>${esc(label)}</label><b>${approx ? "≈" : ""}${hhmm(main * 1000)}<small>Z</small></b>
    ${local ? `<small>${local}</small>` : ""}${sched && sched !== main ? `<small>Sched ${hhmm(sched * 1000)}Z ${delay}</small>` : ""}</div>`;
}
const fmtDur = s => { s = Math.max(0, Math.round(s / 60)); const h = Math.floor(s / 60); return h ? `${h}h ${pad2(s % 60)}m` : `${s}m`; };
function ageText(years) { const y = Math.floor(years); return y < 1 ? "< 1 year" : `≈${y} year${y === 1 ? "" : "s"}`; }
/** FR24 `aircraft.age` may be a number of years, a year, a date string or { date / years } — or null. */
function ageOf(age) {
  if (age == null || age === "") return "";
  const now = new Date();
  if (typeof age === "object") return ageOf(age.years ?? age.date ?? age.firstFlight ?? null);
  if (typeof age === "number" || /^\d+(\.\d+)?$/.test(String(age))) {
    const n = +age;
    if (n > 1900 && n <= now.getUTCFullYear()) return `${ageText(now.getUTCFullYear() - n)} (${n})`;
    if (n >= 0 && n < 80) return `${ageText(n)} (${now.getUTCFullYear() - Math.round(n)})`;
    return "";
  }
  const d = new Date(age);
  if (!isNaN(d)) return `${ageText((now - d) / 3.15576e10)} (${d.getUTCFullYear()})`;
  return "";
}

// ------------------------------------------------------------------ the card
export class FlightCard {
  /** f: card model from main.js flightCard(); h: HUD handlers (deselect, camera, locate) */
  constructor(root, f, h, camMode) {
    this.root = root; this.f = f; this.h = h;
    this.c = {};            // last written values per element id
    this.atcIds = [];       // ATC line ids currently rendered
    this.atcKey = "";
    this.tlKey = "";
    const prevTab = root.dataset.heroTab && root.dataset.flight === f.id ? root.dataset.heroTab : "art";
    root.dataset.flight = f.id;
    this.render(camMode, prevTab);
  }

  render(camMode, tab) {
    const f = this.f, m = f.meta, d = f.details || {};
    const { title, airline, al } = flightTitle(f);
    const type = d.modelCode || m.type || "";
    const model = d.model || TYPE_NAMES[type] || "";
    const reg = d.reg || m.reg || "";
    const cs = m.cs || d.callsign || "";
    const [c1, c2] = liveryOf(al, reg || f.id);
    const img = d.image;
    const o = f.route.from || {}, t = f.route.to || {};
    const sub = [cs && cs !== title ? cs : "", reg, type].filter(Boolean).map(esc).join('<i class="sep">·</i>');
    const tel = telephony(cs, reg, type);
    const iata = d.airlineIata || AIRLINE_IATA[al] || "";
    const age = ageOf(d.age);
    const sim = f.kind === "sim";
    const row = (k, v, cls = "") => (v ? `<div class="fc-row ${cls}"><dt>${esc(k)}</dt><dd>${v}</dd></div>` : "");
    const apName = (x, r) => `<div class="fc-apn${r ? " r" : ""}"><span title="${esc(x.name)}">${esc(x.name || x.city || "—")}</span><small>${esc([x.city && x.city !== x.name ? x.city : "", x.country].filter(Boolean).join(", "))}</small></div>`;
    const hasRoute = o.code || t.code;

    this.root.innerHTML = `
      <header class="fc-head">
        <button class="fc-ib" data-act="close" aria-label="Close flight card" data-tip="Close (Esc)">${ICON.back}</button>
        <div class="fc-title">
          <h2>${esc(title)}</h2>
          <div class="fc-sub">${sim ? `<span class="fc-badge sim">SIM</span>` : `<span class="fc-badge live">LIVE</span>`}${sub}</div>
        </div>
        <button class="fc-ib${camMode === "follow" ? " on" : ""}" data-act="locate" aria-label="Locate and follow this aircraft" data-tip="Locate &amp; follow (F)">${ICON.locate}</button>
      </header>
      <div class="fc-scroll">
      <div class="fc-hero" style="--c1:${css(c1)};--c2:${css(c2)}">
        <div class="fc-art"${tab === "photo" && img ? " hidden" : ""}><img id="fc-art" alt="${esc(`${airline || "Aircraft"} ${model || type} illustration`)}" hidden></div>
        ${img ? `<div class="fc-photo"${tab === "photo" ? "" : " hidden"} role="img" aria-label="Photo of ${esc(reg || "the aircraft")}" style="background-image:url('${esc(img)}')"><span>${esc(d.imageCredit ? `© ${d.imageCredit}` : "")}</span></div>
          <div class="fc-seg" role="tablist" aria-label="Aircraft image"><button role="tab" data-tab="art" aria-selected="${tab !== "photo"}">Livery</button><button role="tab" data-tab="photo" aria-selected="${tab === "photo"}">Photo</button></div>` : ""}
        <div class="fc-hero-tag">${esc(model || CATEGORY_INFO[f.category]?.name || "")}</div>
      </div>

      ${hasRoute ? `<section class="fc-route" aria-label="Route">
        <div class="fc-codes"><b>${esc(o.code || "—")}</b><div class="fc-arc"><i></i>${ICON.plane}<i></i></div><b class="r">${esc(t.code || "—")}</b></div>
        <div class="fc-names">${apName(o)}${apName(t, true)}</div>
        <div class="fc-times">
          ${timeBlock("", o.actual ? (sim ? "Took off" : "Departed") : sim ? "Takeoff" : o.est ? "Est. departure" : "Sched. departure", o.actual || o.est || o.sched, o.sched, o.tz, o.tzOffset, false)}
          <div id="f-arr-t">${timeBlock(" r", t.actual ? "Landed" : t.est ? (sim ? "Landing" : "Est. arrival") : "Sched. arrival", t.actual || t.est || t.sched, t.sched, t.tz, t.tzOffset, false)}</div>
        </div>
        ${o.extra || t.extra ? `<div class="fc-gates"><span>${esc(o.extra || "")}</span><span class="r">${esc(t.extra || "")}</span></div>` : ""}
        <div class="fc-prog"><div class="fc-bar"><i id="f-prog"></i><em id="f-plane">${ICON.plane}</em></div>
          <div class="fc-prog-l"><span id="f-pct"></span><span id="f-dist"></span></div></div>
      </section>` : `<div class="fc-noroute">Route not broadcast by this aircraft</div>`}

      <section class="fc-live" aria-label="Live data">
        <div><label>Altitude</label><span id="f-alt">—</span></div>
        <div><label>Ground speed</label><span id="f-gs">—</span></div>
        <div><label>Vertical</label><span id="f-vs">—</span></div>
        <div><label>Track</label><span id="f-hdg">—</span></div>
        <div><label>Squawk</label><span id="f-sq">—</span></div>
        <div class="ph"><label>Phase</label><span id="f-phase">—</span></div>
      </section>

      <section class="fc-sec fc-atc">
        <h3>${ICON.radio}ATC transcript<small id="f-atc-st"></small></h3>
        <div class="fc-log" id="f-atc" role="log" aria-live="polite" aria-label="Radio transcript for ${esc(title)}" tabindex="0"></div>
      </section>

      ${sim ? `<section class="fc-sec"><h3>Flight timeline</h3><ol class="fc-tl" id="f-tl"></ol></section>` : ""}

      <section class="fc-sec">
        <h3>Aircraft</h3>
        <dl>
          ${row("Model", esc(model || "Unknown"), "up")}
          ${row("ICAO type", esc(type ? `${type}${CATEGORY_INFO[f.category] ? ` · ${CATEGORY_INFO[f.category].name}` : ""}` : CATEGORY_INFO[f.category]?.name || ""))}
          ${row("Tail number", esc(reg || "—"))}
          ${row("Age", esc(age))}
          ${row("Serial (MSN)", esc(d.msn || ""))}
          ${f.extra ? f.extra.map(([k, v]) => row(k, esc(v))).join("") : ""}
        </dl>
      </section>

      <section class="fc-sec">
        <h3>Airline</h3>
        <dl>
          ${row("Operator", esc(airline || (sim ? "Simulated operator" : "Unknown")))}
          ${row("ICAO / IATA", esc([al, iata].filter(Boolean).join(" · ")))}
          ${row("Flight", esc([d.flight || m.fl, cs].filter((v, i, a) => v && a.indexOf(v) === i).join(" · ")))}
          ${row("Radio callsign", tel.ok ? `<span title="Spoken: ${esc(tel.s)}">${esc(tel.t)}</span>` : "")}
        </dl>
      </section>

      <div class="fc-cams" role="group" aria-label="Camera">
        ${["follow", "chase", "cockpit", "tower"].map(c => `<button data-cam="${c}" class="${camMode === c ? "on" : ""}" aria-pressed="${camMode === c}">${{ follow: "Follow", chase: "Chase", cockpit: "Cockpit", tower: "Tower" }[c]}<kbd>${{ follow: "F", chase: "C", cockpit: "V", tower: "T" }[c]}</kbd></button>`).join("")}
      </div>
      </div>
      <footer class="fc-foot"><span id="f-upd">${sim ? "Simulated position · live" : "Location updated —"}</span><span>${esc(sim ? "Simulation" : SRC_NAMES[m.src] || m.src || "Live")}</span></footer>`;

    const q = s => this.root.querySelector(s);
    this.el = {
      alt: q("#f-alt"), gs: q("#f-gs"), vs: q("#f-vs"), hdg: q("#f-hdg"), sq: q("#f-sq"), phase: q("#f-phase"),
      prog: q("#f-prog"), plane: q("#f-plane"), pct: q("#f-pct"), dist: q("#f-dist"), arr: q("#f-arr-t"),
      upd: q("#f-upd"), atc: q("#f-atc"), atcSt: q("#f-atc-st"), tl: q("#f-tl"), art: q("#fc-art"),
    };
    this.arrBase = { label: t.est ? "Est. arrival" : "Sched. arrival", has: !!(t.actual || t.est), sched: t.sched, tz: t.tz, tzOffset: t.tzOffset };
    this.root.addEventListener("click", this.onClick = e => {
      const b = e.target.closest("button");
      if (!b || !this.root.contains(b)) return;
      if (b.dataset.act === "close") this.h.deselect();
      else if (b.dataset.act === "locate") this.h.locate ? this.h.locate() : this.h.camera("follow");
      else if (b.dataset.cam) this.h.camera(b.dataset.cam);
      else if (b.dataset.tab) this.setTab(b.dataset.tab);
    });
    // illustration: 2D livery art right away, replaced by the live 3D model once it has loaded
    // (async; ignore if the card was rebuilt meanwhile)
    const artEl = this.el.art;
    const box = artEl.parentElement;
    const vkey = `${al || ""}|${m.type || type || ""}|${f.category || ""}`;
    if (this.viewer && this.viewer.key === vkey) { box.appendChild(this.viewer.canvas); artEl.hidden = true; }
    else {
      this.viewer?.dispose(); this.viewer = null;
      liveryArt(al, reg || f.id, f.category).then(url => { if (url && artEl.isConnected && !this.viewer) { artEl.src = url; artEl.hidden = false; } });
      const token = (this.artToken = (this.artToken || 0) + 1);
      loadViewer()
        .then(mod => (mod?.mountLiveryViewer ? mod.mountLiveryViewer(box, { al, type: m.type || type, category: f.category }) : null))
        .then(v => {
          if (!v) return;
          if (token !== this.artToken || !box.isConnected) { v.dispose(); return; }
          this.viewer = v; artEl.hidden = true;
        })
        .catch(e => console.warn("3D livery viewer unavailable", e));
    }
    this.renderAtc(true);
  }

  destroy() {
    if (this.onClick) this.root.removeEventListener("click", this.onClick);
    this.onClick = null;
    this.artToken = (this.artToken || 0) + 1;
    this.viewer?.dispose(); this.viewer = null;
  }

  setTab(tab) {
    this.root.dataset.heroTab = tab;
    const art = this.root.querySelector(".fc-art"), ph = this.root.querySelector(".fc-photo");
    if (!ph) return;
    art.hidden = tab === "photo"; ph.hidden = tab !== "photo";
    this.root.querySelectorAll(".fc-seg [data-tab]").forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
  }

  setCameraMode(mode) {
    this.root.querySelectorAll("[data-cam]").forEach(b => { const on = b.dataset.cam === mode; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
    this.root.querySelector('[data-act="locate"]')?.classList.toggle("on", mode === "follow");
  }

  set(key, el, v, html) {
    if (!el || this.c[key] === v) return;
    this.c[key] = v;
    if (html) el.innerHTML = v; else el.textContent = v;
  }

  /** s: { altFt, gs (m/s), vs (m/s), hdg, gnd, phase, progress, remainKm, remainS, eta, sq, posAgeMs, now } */
  update(s) {
    const el = this.el;
    this.set("alt", el.alt, s.gnd ? "On ground" : `${Math.round(s.altFt).toLocaleString()} ft`);
    this.set("gs", el.gs, `${Math.round(s.gs / 0.514444)} kt`);
    const fpm = Math.round(s.vs / 0.00508 / 50) * 50;
    this.set("vs", el.vs, s.gnd || !fpm ? "Level" : `${fpm > 0 ? "▲" : "▼"} ${Math.abs(fpm).toLocaleString()} fpm`);
    this.set("hdg", el.hdg, `${String(Math.round(s.hdg) % 360).padStart(3, "0")}°`);
    const sq = s.sq || "";
    if (this.c.sq !== sq) {
      this.set("sq", el.sq, sq || "—");
      el.sq.classList.toggle("emerg", /^(7500|7600|7700)$/.test(sq));
    }
    this.set("phase", el.phase, s.phase || (s.gnd ? "On ground" : "Airborne"));
    if (el.prog) {
      const p = s.progress != null ? Math.round(s.progress * 1000) / 10 : null;
      if (this.c.p !== p) {
        this.c.p = p;
        el.prog.style.width = `${p ?? 0}%`;
        el.plane.style.left = `${p ?? 0}%`;
        el.plane.hidden = p == null;
      }
      this.set("pct", el.pct, p == null ? "" : p === 0 && s.gnd ? "Not yet departed" : p >= 100 && s.gnd ? "Arrived" : `${Math.round(p)}% flown`);
      const left = s.remainS != null ? s.remainS : s.remainKm != null && !s.gnd && s.gs > 40 ? (s.remainKm * 1000) / s.gs : null;
      const parts = [];
      if (s.remainKm != null) parts.push(`${Math.round(s.remainKm).toLocaleString()} km`);
      if (left != null && left > 30) parts.push(`${fmtDur(left)} left`);
      this.set("dist", el.dist, parts.join(" · "));
      if (!this.arrBase.has && s.eta) {
        const b = this.arrBase;
        const key = Math.round(s.eta / 60);
        if (this.c.eta !== key) { this.c.eta = key; el.arr.innerHTML = timeBlock(" r", "Est. arrival", key * 60, b.sched, b.tz, b.tzOffset, true); }
      }
    }
    if (s.posAgeMs != null) {
      const a = Math.max(0, Math.round(s.posAgeMs / 1000));
      this.set("upd", el.upd, a < 2 ? "Location updated just now" : a < 120 ? `Location updated ${a}s ago` : `Location updated ${Math.round(a / 60)} min ago`);
    }
    if (this.f.sim && el.tl) this.renderTimeline(s.now);
    this.renderAtc(false);
  }

  // ---------------------------------------------------------------- sim timeline
  renderTimeline(now) {
    const items = this.f.sim.timeline(now);
    const t = now / 1000;
    let cur = -1;
    items.forEach((it, i) => { if (it.t != null && it.t <= t) cur = i; });
    const key = `${cur}|${items.map(i => `${i.label}${Math.round(i.t || 0)}${i.approx ? "~" : ""}${i.sub}`).join("|")}`;
    if (key === this.tlKey) return;
    this.tlKey = key;
    this.el.tl.innerHTML = items.map((it, i) => `<li class="${i < cur ? "done" : i === cur ? "now" : ""}"><i aria-hidden="true"></i><span>${esc(it.label)}<small>${esc(it.sub || "")}</small></span><time>${it.t != null ? `${it.approx ? "≈" : ""}${hhmm(it.t * 1000)}Z` : "—"}</time></li>`).join("");
  }

  // ---------------------------------------------------------------- ATC transcript
  renderAtc(force) {
    const log = this.el.atc;
    if (!log) return;
    const E = window.__atc?.engine;
    const ap = E?.ap || null;
    const seq = E ? E.seq : -1;
    const key = `${seq}|${ap?.icao || ""}|${E?.lines?.length || 0}`;
    if (!force && key === this.atcKey) return;
    this.atcKey = key;
    const f = this.f, m = f.meta;
    const tel = telephony(m.cs, m.reg).t;
    const mine = E ? E.lines.filter(l => l.unit !== "ATIS" && (l.acId === f.id || (!l.acId && tel && l.cs === tel))) : [];
    this.set("atcSt", this.el.atcSt, !E ? "" : ap ? `${ap.icao} · ${mine.length ? `${mine.length} call${mine.length === 1 ? "" : "s"}` : "listening"}` : "not tuned");
    if (!mine.length) {
      this.atcIds = [];
      const msg = !E ? "ATC radio is still starting…" : ap
        ? `No radio calls yet. Transmissions appear here when this flight talks to ${esc(ap.iata || ap.icao)} Ground, Tower or Approach.`
        : "No radio calls yet. Open an airport to tune its frequencies — this flight's calls appear here.";
      this.set("atcHtml", log, `<div class="fc-empty">${msg}</div>`, true);
      return;
    }
    const ids = mine.map(l => l.id);
    const prefix = this.atcIds.length && this.atcIds.length <= ids.length && this.atcIds.every((id, i) => ids[i] === id);
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    if (prefix) {
      const add = mine.slice(this.atcIds.length);
      if (!add.length) return;
      log.insertAdjacentHTML("beforeend", this.atcHtml(add, mine[this.atcIds.length - 1]));
    } else {
      log.innerHTML = this.atcHtml(mine, null);
    }
    this.c.atcHtml = null;
    this.atcIds = ids;
    if (near || !prefix) log.scrollTop = log.scrollHeight;
  }

  atcHtml(lines, prev) {
    const m = this.f.meta;
    let out = "", last = prev?.unit || "";
    for (const l of lines) {
      if (l.unit !== last) {
        const fq = Number.isFinite(+l.freq) && l.freq ? Number(l.freq).toFixed(3).replace(/(\.\d)0+$/, "$1") : "";
        out += `<div class="fc-hand" role="separator"><span>${last ? `${esc(last)} → ${esc(l.unit)}` : esc(UNIT_NAMES[l.unit] || l.unit)}${fq ? `<small>${fq}</small>` : ""}</span></div>`;
        last = l.unit;
      }
      const pilot = l.who === "pilot";
      const who = pilot ? m.cs || l.cs || "" : l.station || UNIT_NAMES[l.unit] || l.unit;
      const text = pilot && l.cs ? stripCs(l.t, l.cs) : l.t;
      out += `<div class="fc-msg ${pilot ? "pilot" : "atc"}${l.backfill ? " old" : ""}"><div class="fc-msg-h"><b>${esc(who)}</b> at ${hhmm(l.ts)}Z</div><p>${esc(text)}</p></div>`;
    }
    return out;
  }
}

/** pilot readbacks end with ", <callsign>": the speaker header already shows it */
function stripCs(t, cs) {
  const s = String(t || "");
  const i = s.lastIndexOf(`, ${cs}`);
  return i > 0 && i + cs.length + 2 >= s.length - 1 ? s.slice(0, i) + s.slice(i + cs.length + 2) : s;
}
