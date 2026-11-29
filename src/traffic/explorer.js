// Traffic explorer: slide-out drawer with a virtualised live flight list (sort / filter / scope)
// and a statistics dashboard. Self-contained add-on: reads ctx.layer.entries, talks to the app
// only through window.__radar.api (with graceful fallbacks). Toggle with B.
import { AIRLINE_NAMES } from "../data/aircraftTypes.js";
import { CATS, CAT_SHORT, CAT_COLOR, EMERG, KT, catIcon, catName, esc, fmtAlt, fmtN, phaseClass, rampCss, shortPhase } from "./util.js";
import { computeStats, renderStats } from "./stats.js";

const ROW = 30; // px per list row
const NO_META = Object.freeze({});
const OVERSCAN = 6;
const STORE = "aeroscope.traffic.v1";
const BANDS = [
  { k: "b0", lo: 0, hi: 10000, label: "< 10k", mid: 5000 },
  { k: "b1", lo: 10000, hi: 20000, label: "10–20k", mid: 15000 },
  { k: "b2", lo: 20000, hi: 30000, label: "20–30k", mid: 25000 },
  { k: "b3", lo: 30000, hi: 1e9, label: "30k +", mid: 37000 },
];
const COLS = [
  { k: "cs", label: "Flight", c: "f" },
  { k: "al", label: "Airline", c: "a" },
  { k: "type", label: "Type", c: "t" },
  { k: "route", label: "Route", c: "rt" },
  { k: "alt", label: "Alt ft", c: "al", desc: true },
  { k: "spd", label: "Kt", c: "s", desc: true },
  { k: "phase", label: "Phase", c: "p" },
];
const SORT_GET = {
  dist: r => r.d2,
  cs: r => r.cs || null,
  al: r => r.alName || null,
  type: r => r.type || null,
  route: r => r.route || null,
  alt: r => (r.gnd ? -1 : r.altFt),
  spd: r => r.kt,
  phase: r => r.phase || null,
};
const DEFAULTS = {
  open: false, collapsed: false, tab: "list", scope: "view", sort: "dist", dir: 1,
  air: "all", bands: [], cats: [], emerg: false, airline: "", q: "",
};

const ICON = {
  list: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 4.5 6 6 4.5 7.5M4.5 10.5 6 12l-1.5 1.5M4.5 16.5 6 18l-1.5 1.5"/></svg>`,
  radar: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5" opacity=".6"/><path d="M12 12 19 6" stroke-linecap="round"/><circle cx="16.5" cy="9" r="1.3" fill="currentColor" stroke="none"/></svg>`,
  search: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5" stroke-linecap="round"/></svg>`,
  chev: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
  x: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>`,
};

export class TrafficExplorer {
  constructor(radar) {
    this.r = radar;
    this.ctx = radar.ctx;
    this.C = radar.Cesium;
    this.viewer = radar.viewer;
    this.s = this.load();
    this.rows = new Map(); // id -> row (reused objects)
    this.scoped = []; // rows in the current scope
    this.list = []; // filtered + sorted rows
    this.pool = [];
    this.gen = 0;
    this.renderGen = 0;
    this.hoverId = null;
    this.hovering = false;
    this.selId = this.api?.selected || radar.state?.selected || null;
    this.timer = 0;
    this.layoutTimer = 0;
    this.lastCost = 0;
    this.build();
    this.mountToggle();
    this.bindGlobal();
    if (this.s.open) this.open(false);
  }

  get api() { return this.r.api || window.__radar?.api || null; }

  // ------------------------------------------------------------------ persistence
  load() {
    try {
      const v = JSON.parse(localStorage.getItem(STORE) || "{}");
      return { ...DEFAULTS, ...v, bands: Array.isArray(v.bands) ? v.bands : [], cats: Array.isArray(v.cats) ? v.cats : [] };
    } catch { return { ...DEFAULTS }; }
  }
  save() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify(this.s)); } catch { /* storage unavailable */ } }, 250);
  }

  // ------------------------------------------------------------------ DOM
  build() {
    const el = (this.el = document.createElement("aside"));
    el.id = "trx";
    el.className = "trx";
    el.setAttribute("aria-label", "Traffic explorer");
    el.hidden = true;
    el.innerHTML = `
      <div class="trx-head">
        <div class="trx-title"><span class="trx-logo">${ICON.radar}</span><div><b>Traffic</b><small data-ref="sum">—</small></div></div>
        <div class="trx-seg" data-ref="scope" role="tablist" aria-label="Scope">
          <button data-scope="view" title="Aircraft visible on screen">In view</button><button data-scope="world" title="Every aircraft on the radar">Worldwide</button>
        </div>
        <button class="trx-ic" data-act="collapse" title="Collapse">${ICON.chev}</button>
        <button class="trx-ic" data-act="close" title="Close (B)">${ICON.x}</button>
      </div>
      <div class="trx-main">
        <nav class="trx-tabs">
          <button data-tab="list">Flights <em data-ref="ntab">0</em></button><button data-tab="stats">Statistics</button>
          <span class="trx-live" data-ref="live"><i></i>LIVE</span>
        </nav>
        <section class="trx-pane trx-listpane">
          <div class="trx-filters">
            <label class="trx-search">${ICON.search}<input data-ref="q" type="text" placeholder="Callsign, airline, type, route, reg, squawk…" autocomplete="off" spellcheck="false"><button class="trx-clr" data-act="clearq" title="Clear">${ICON.x}</button></label>
            <div class="trx-chips">
              <div class="trx-seg sm" data-ref="air"><button data-air="all">All</button><button data-air="air">Airborne</button><button data-air="gnd">Ground</button></div>
              ${BANDS.map(b => `<button class="trx-chip band" data-band="${b.k}" title="${fmtN(b.lo)}${b.hi < 1e8 ? `–${fmtN(b.hi)}` : "+"} ft"><i style="background:${rampCss(b.mid)}"></i>${b.label}</button>`).join("")}
              <button class="trx-chip emerg" data-act="emerg" title="Squawk 7500 / 7600 / 7700"><i></i>7x00 <b data-ref="nemerg">0</b></button>
              <div class="trx-dd" data-ref="dd"><button class="trx-chip" data-act="airline"><span data-ref="alname">Airline</span>${ICON.chev}</button><div class="trx-pop" data-ref="pop" hidden></div></div>
            </div>
            <div class="trx-cats" data-ref="cats">${CATS.map(c => `<button class="trx-cat" data-cat="${c}" title="${esc(catName(c))}" style="--c:${CAT_COLOR[c]}">
              <i class="ico" style="-webkit-mask-image:url(${catIcon(c)});mask-image:url(${catIcon(c)})"></i><span>${CAT_SHORT[c]}</span><b>0</b></button>`).join("")}</div>
          </div>
          <div class="trx-thead" data-ref="thead"><span class="b"></span>${COLS.map(c => `<button class="${c.c}" data-sort="${c.k}">${c.label}<i></i></button>`).join("")}</div>
          <div class="trx-scroll" data-ref="scroll" tabindex="0"><div class="trx-spacer" data-ref="spacer"></div>
            <div class="trx-empty" data-ref="empty" hidden><b>No aircraft match</b><span data-ref="emptyhint"></span><button data-act="reset">Reset filters</button></div>
          </div>
          <div class="trx-foot"><span data-ref="foot"></span><button data-act="nearest" data-ref="sortnote" hidden>Sorted by distance</button></div>
        </section>
        <section class="trx-pane trx-statspane" data-ref="stats"></section>
      </div>`;
    this.$ = {};
    el.querySelectorAll("[data-ref]").forEach(n => (this.$[n.dataset.ref] = n));
    (document.getElementById("hud")?.parentNode || document.body).appendChild(el);
    this.bindPanel();
    this.syncControls();
  }

  mountToggle() {
    const b = (this.btn = document.createElement("button"));
    b.className = "trx-toggle";
    b.title = "Traffic explorer (B)";
    b.setAttribute("aria-label", "Traffic explorer");
    b.innerHTML = ICON.list;
    b.addEventListener("click", () => this.toggle());
    const place = () => {
      const dock = document.getElementById("addon-dock");
      if (dock) { if (b.parentNode !== dock) dock.appendChild(b); b.classList.remove("trx-float"); return true; }
      if (!b.parentNode) { b.classList.add("trx-float"); document.body.appendChild(b); }
      return false;
    };
    // the dock is created by the HUD; re-home our button if it shows up later
    if (!place()) { let n = 0; const t = setInterval(() => { if (place() || ++n > 30) clearInterval(t); }, 1000); }
  }

  bindGlobal() {
    document.addEventListener("keydown", e => {
      const t = e.target;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "b" || e.key === "B") { e.preventDefault(); this.toggle(); }
    });
    window.addEventListener("resize", () => this.s.open && this.layout());
    const api = this.api;
    if (api?.on) {
      api.on("select", id => { this.selId = id; this.paintRows(true); });
      api.on("mode", () => { this.rows.clear(); if (this.s.open) this.tick(); });
    }
  }

  bindPanel() {
    const { el, $ } = this;
    el.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b || !el.contains(b)) return;
      const d = b.dataset;
      if (d.scope) { this.s.scope = d.scope; this.changed(true); }
      else if (d.tab) { this.s.tab = d.tab; if (this.s.collapsed) this.s.collapsed = false; this.changed(true); }
      else if (d.air) { this.s.air = d.air; this.changed(); }
      else if (d.band) { this.toggleIn("bands", d.band); this.changed(); }
      else if (d.sort) this.sortBy(d.sort);
      else if (d.alpick !== undefined) { this.s.airline = d.alpick; $.pop.hidden = true; this.changed(); }
      else if (d.cat && b.closest(".trx-statspane")) { this.s.cats = [d.cat]; this.s.tab = "list"; this.changed(true); }
      else if (d.cat) { this.toggleIn("cats", d.cat); this.changed(); }
      else if (d.al) { this.s.airline = d.al; this.s.tab = "list"; this.changed(true); }
      else if (d.type) { this.s.q = d.type; $.q.value = d.type; this.s.tab = "list"; this.changed(true); }
      else if (d.ap) this.flyToAirport(d.ap);
      else if (d.id) this.select(d.id, true);
      else if (d.act) this.action(d.act, b);
    });
    $.q.addEventListener("input", () => { this.s.q = $.q.value; this.changed(); });
    $.q.addEventListener("keydown", e => {
      if (e.key === "Enter" && this.list[0]) this.select(this.list[0].id, true);
      else if (e.key === "Escape") { if ($.q.value) { $.q.value = ""; this.s.q = ""; this.changed(); } else $.q.blur(); }
      e.stopPropagation();
    });
    document.addEventListener("pointerdown", e => { if (!$.pop.hidden && !e.target.closest(".trx-dd")) $.pop.hidden = true; });

    // list: virtual scroll, hover highlight, click to select
    const sc = $.scroll;
    if (window.ResizeObserver) new ResizeObserver(() => { this._h = sc.clientHeight; this.paintRows(); }).observe(sc);
    sc.addEventListener("scroll", () => {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.paintRows(); });
    }, { passive: true });
    sc.addEventListener("pointerover", e => {
      const row = e.target.closest(".trx-r");
      this.hovering = true;
      this.setHover(row ? row.dataset.id : null);
    });
    sc.addEventListener("pointerleave", () => { this.hovering = false; this.setHover(null); this.paintFoot(); });
    sc.addEventListener("click", e => {
      const row = e.target.closest(".trx-r");
      if (row?.dataset.id) this.select(row.dataset.id, !e.shiftKey);
    });
    sc.addEventListener("keydown", e => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      const i = Math.max(-1, this.list.findIndex(r => r.id === this.selId));
      if (e.key === "Enter") { if (this.list[i]) this.select(this.list[i].id, true); return; }
      const j = Math.min(this.list.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)));
      if (this.list[j]) { this.select(this.list[j].id, false); this.scrollTo(j); }
    });
  }

  toggleIn(key, v) {
    const a = this.s[key], i = a.indexOf(v);
    if (i >= 0) a.splice(i, 1); else a.push(v);
  }

  action(act, b) {
    const { $ } = this;
    if (act === "close") this.close();
    else if (act === "collapse") { this.s.collapsed = !this.s.collapsed; this.changed(true); }
    else if (act === "clearq") { $.q.value = ""; this.s.q = ""; this.changed(); $.q.focus(); }
    else if (act === "emerg") { this.s.emerg = !this.s.emerg; if (b.closest(".trx-statspane")) this.s.tab = "list"; this.changed(true); }
    else if (act === "airline") { $.pop.hidden = !$.pop.hidden; if (!$.pop.hidden) this.paintAirlinePop(); }
    else if (act === "reset") {
      Object.assign(this.s, { air: "all", bands: [], cats: [], emerg: false, airline: "", q: "" });
      $.q.value = "";
      this.changed();
    } else if (act === "nearest") { this.s.sort = "dist"; this.s.dir = 1; this.changed(); }
  }

  sortBy(k) {
    const col = COLS.find(c => c.k === k);
    const first = col?.desc ? -1 : 1;
    if (this.s.sort !== k) { this.s.sort = k; this.s.dir = first; }
    else if (this.s.dir === first) this.s.dir = -first;
    else { this.s.sort = "dist"; this.s.dir = 1; } // third click: back to nearest-first
    this.changed();
  }

  /** a control changed: persist, update chrome, re-filter cached rows (no re-collect). */
  changed(structural) {
    this.save();
    this.syncControls();
    if (structural) this.layout();
    if (!this.s.open) return;
    if (structural) this.tick();
    else { this.applyFilter(); if (this.s.tab === "stats") this.paintStats(); }
  }

  syncControls() {
    const { el, s, $ } = this;
    el.dataset.tab = s.tab;
    el.classList.toggle("collapsed", !!s.collapsed);
    el.querySelectorAll("[data-scope]").forEach(b => b.classList.toggle("on", b.dataset.scope === s.scope));
    el.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("on", b.dataset.tab === s.tab));
    el.querySelectorAll("[data-air]").forEach(b => b.classList.toggle("on", b.dataset.air === s.air));
    el.querySelectorAll("[data-band]").forEach(b => b.classList.toggle("on", s.bands.includes(b.dataset.band)));
    el.querySelectorAll(".trx-cats [data-cat]").forEach(b => b.classList.toggle("on", s.cats.includes(b.dataset.cat)));
    el.querySelector(".trx-chip.emerg").classList.toggle("on", !!s.emerg);
    $.alname.textContent = s.airline ? AIRLINE_NAMES[s.airline] || s.airline : "Airline";
    $.alname.parentNode.classList.toggle("on", !!s.airline);
    el.querySelector('[data-act="collapse"]').title = s.collapsed ? "Expand" : "Collapse";
    if ($.q.value !== s.q) $.q.value = s.q;
    $.q.parentNode.classList.toggle("has", !!s.q);
    $.thead.querySelectorAll("[data-sort]").forEach(b => {
      const on = b.dataset.sort === s.sort;
      b.classList.toggle("on", on);
      b.querySelector("i").textContent = on ? (s.dir > 0 ? "▲" : "▼") : "";
    });
    $.sortnote.hidden = s.sort === "dist";
    $.sortnote.textContent = "Nearest first";
    $.sortnote.title = "Reset sorting to distance from camera";
    if (this.btn) this.btn.classList.toggle("on", !!s.open);
  }

  // ------------------------------------------------------------------ open / close / layout
  toggle() { this.s.open ? this.close() : this.open(true); }
  open(animate) {
    this.s.open = true;
    this.save();
    this.el.hidden = false;
    this.layout();
    if (animate) {
      this.el.classList.add("enter");
      requestAnimationFrame(() => requestAnimationFrame(() => this.el.classList.remove("enter")));
    }
    this.syncControls();
    this.tick();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 1000);
    this.watchLayout(true);
  }

  /** Re-layout when the panels we dock between change size / appear (ResizeObserver + childList
   *  MutationObserver, coalesced to one rAF) instead of polling getBoundingClientRect, which forced a
   *  synchronous layout every 400 ms. A slow 2 s pass picks up elements the HUD creates later. */
  watchLayout(on) {
    clearInterval(this.layoutTimer);
    this._ro?.disconnect();
    this._mo?.disconnect();
    this._watched = null; this._moCol = null;
    if (!on) return;
    if (!window.ResizeObserver || !window.MutationObserver) { this.layoutTimer = setInterval(() => this.layout(), 400); return; }
    this._ro ||= new ResizeObserver(() => this.queueLayout());
    this._mo ||= new MutationObserver(() => { this.observeLayoutTargets(); this.queueLayout(); });
    this._watched = new WeakSet();
    this.observeLayoutTargets();
    this.layoutTimer = setInterval(() => { this.observeLayoutTargets(); this.queueLayout(); }, 2000);
  }
  observeLayoutTargets() {
    const ro = this._ro, seen = this._watched;
    if (!ro || !seen) return;
    const col = document.getElementById("right-col");
    const els = ["addon-dock", "airport", "flight", "cam-mode"].map(id => document.getElementById(id));
    if (col) els.push(col, ...col.children);
    if (col && this._moCol !== col) { this._moCol = col; this._mo.observe(col, { childList: true }); }
    for (const el of els) if (el && !seen.has(el)) { seen.add(el); ro.observe(el); }
  }
  queueLayout() {
    if (this._lq || !this.s.open) return;
    this._lq = requestAnimationFrame(() => { this._lq = 0; this.layout(); });
  }
  close() {
    this.s.open = false;
    this.save();
    clearInterval(this.timer);
    this.watchLayout(false);
    this.setHover(null);
    this.$.pop.hidden = true;
    this.el.classList.add("leave");
    clearTimeout(this._leaveT);
    this._leaveT = setTimeout(() => { this.el.classList.remove("leave"); if (!this.s.open) this.el.hidden = true; }, 220);
    this.syncControls();
  }

  /** Dock between the left flight card and the right column (airport / weather) without overlapping. */
  layout() {
    if (this.el.hidden) return;
    const W = window.innerWidth;
    const rect = el => {
      if (!el || el.hidden) return null;
      const b = el.getBoundingClientRect();
      return b.width > 0 && b.height > 0 ? b : null;
    };
    let base = 12;
    const dock = rect(document.getElementById("addon-dock"));
    if (dock && dock.left > W - 120) base = Math.max(base, W - dock.left + 10);
    let right = base;
    const col = document.getElementById("right-col");
    if (col) for (const ch of col.children) { const b = rect(ch); if (b) right = Math.max(right, W - b.left + 12); }
    else { const b = rect(document.getElementById("airport")); if (b) right = Math.max(right, W - b.left + 12); }
    let left = 12;
    const fl = rect(document.getElementById("flight"));
    if (fl && fl.right < W / 2 + 100) left = fl.right + 12;
    let width = Math.min(560, W - right - left);
    if (width < 400) { right = base; width = Math.min(560, W - right - left); } // no room: overlap the right column
    if (width < 340) { left = 12; width = Math.min(560, W - right - left); } // phone-ish: overlap everything
    width = Math.max(280, width);
    const st = this.el.style;
    const px = v => `${Math.round(v)}px`;
    if (st.right !== px(right)) st.right = px(right);
    if (st.width !== px(width)) st.width = px(width);
    // keep the camera-mode pill (top centre) readable
    let top = 76;
    const pill = rect(document.getElementById("cam-mode"));
    if (pill && pill.right > W - right - width && pill.left < W - right) top = Math.max(top, pill.bottom + 8);
    if (st.top !== px(top)) st.top = px(top);
    this.el.classList.toggle("narrow", width < 470);
  }

  // ------------------------------------------------------------------ data
  tick() {
    if (!this.s.open) return;
    const t0 = performance.now();
    try {
      this.collect();
      if (!this.hovering || this.s.tab !== "list") this.applyFilter();
      else { this.paintCounts(); this.paintRows(true); } // keep the order stable while the pointer is over the list
      if (this.s.tab === "stats" && !this.s.collapsed) this.paintStats();
    } catch (e) { console.error("[traffic]", e); }
    this.lastCost = performance.now() - t0;
    this.paintFoot();
    // LIVE pulse via the Web Animations API (restarting a CSS animation needed a forced reflow)
    const dot = this.$.live.firstElementChild;
    if (dot?.animate) dot.animate([{ opacity: 1, transform: "scale(1.5)" }, { opacity: 0.45, transform: "scale(1)" }], { duration: 900, easing: "ease-out" });
  }

  collect() {
    const layer = this.ctx.layer, C = this.C;
    if (!layer?.entries) return;
    let cv = null, occ = null;
    try {
      const cam = this.viewer.scene.camera;
      cv = cam.frustum.computeCullingVolume(cam.positionWC, cam.directionWC, cam.upWC);
      occ = new C.EllipsoidalOccluder(C.Ellipsoid.WGS84, cam.positionWC);
      if (!this._sph) this._sph = new C.BoundingSphere(new C.Cartesian3(), 40);
    } catch { cv = null; }
    const sph = this._sph, OUT = C.Intersect.OUTSIDE;
    // in-view flags only matter for the "In view" scope (switching scope re-collects)
    const wantView = this.s.scope === "view";
    const gen = ++this.gen;
    for (const [id, e] of layer.entries) {
      const ac = e.ac;
      if (!ac || e.lat == null) continue;
      let r = this.rows.get(id);
      if (!r) { r = { id: String(id), _m: null }; this.rows.set(id, r); }
      const m = ac.meta || NO_META;
      r.gen = gen; r.e = e; r.kind = ac.kind; r.cat = ac.category || "narrow";
      // text fields (and the search haystack) only when the flight's metadata changed
      if (r._m !== m || r._cs !== m.cs || r._fl !== m.fl || r._reg !== m.reg || r._type !== m.type || r._al !== m.al || r._from !== m.from || r._to !== m.to || r._sq !== m.sq) {
        r._m = m; r._cs = m.cs; r._fl = m.fl; r._reg = m.reg; r._type = m.type; r._al = m.al; r._from = m.from; r._to = m.to; r._sq = m.sq;
        r.cs = m.cs || m.fl || m.reg || r.id.toUpperCase();
        r.fl = m.fl && m.fl !== r.cs ? m.fl : "";
        r.reg = m.reg || "";
        let al = m.al || "";
        if (!al && m.cs && /^[A-Z]{3}\d/.test(m.cs)) al = m.cs.slice(0, 3);
        r.al = al;
        r.alName = AIRLINE_NAMES[al] || al;
        r.type = m.type || "";
        r.from = m.from || ""; r.to = m.to || "";
        r.route = r.from || r.to ? `${r.from || "···"} → ${r.to || "···"}` : "";
        r.sq = m.sq || "";
        r.emerg = EMERG[r.sq] ? r.sq : "";
        r.hay = `${r.cs} ${m.fl || ""} ${r.reg} ${r.reg.replace(/-/g, "")} ${r.type} ${al} ${r.alName} ${r.from} ${r.to} ${r.sq} ${r.id}`.toUpperCase();
      }
      r.gnd = !!e.gnd; r.altFt = e.altFt || 0; r.kt = (e.gs || 0) * KT; r.vs = e.vs || 0; r.hdg = e.hdg || 0;
      r.phase = e.phase_ || ""; r.d2 = e.d2;
      if (!wantView) r.inView = true;
      else if (cv) { sph.center = e.pos; r.inView = cv.computeVisibility(sph) !== OUT && occ.isPointVisible(e.pos); }
      else r.inView = true;
    }
    for (const [id, r] of this.rows) if (r.gen !== gen) this.rows.delete(id);
  }

  applyFilter() {
    const s = this.s;
    const view = s.scope === "view";
    const scoped = (this.scoped = []);
    const catN = Object.fromEntries(CATS.map(c => [c, 0]));
    let emergN = 0;
    for (const r of this.rows.values()) {
      if (view && !r.inView) continue;
      scoped.push(r);
      if (catN[r.cat] !== undefined) catN[r.cat]++;
      if (r.emerg) emergN++;
    }
    const toks = s.q.trim().toUpperCase().split(/\s+/).filter(Boolean);
    const bands = s.bands.length ? BANDS.filter(b => s.bands.includes(b.k)) : null;
    const cats = s.cats.length ? new Set(s.cats) : null;
    const out = (this.list = []);
    outer: for (const r of scoped) {
      if (s.air === "air" ? r.gnd : s.air === "gnd" ? !r.gnd : false) continue;
      if (bands) {
        if (r.gnd) continue;
        let ok = false;
        for (const b of bands) if (r.altFt >= b.lo && r.altFt < b.hi) { ok = true; break; }
        if (!ok) continue;
      }
      if (cats && !cats.has(r.cat)) continue;
      if (s.emerg && !r.emerg) continue;
      if (s.airline && r.al !== s.airline) continue;
      for (const t of toks) if (!r.hay.includes(t)) continue outer;
      out.push(r);
    }
    const get = SORT_GET[s.sort] || SORT_GET.dist, dir = s.dir || 1;
    for (const r of out) r._k = get(r);
    out.sort((a, b) => {
      const x = a._k, y = b._k;
      if (x === y) return a.id < b.id ? -1 : 1;
      if (x == null) return 1;
      if (y == null) return -1;
      return x < y ? -dir : dir;
    });
    this.catN = catN;
    this.emergN = emergN;
    this.$.spacer.style.height = `${out.length * ROW}px`;
    this.paintCounts();
    this.paintRows(true);
    if (!this.$.pop.hidden) this.paintAirlinePop();
  }

  // ------------------------------------------------------------------ painting
  paintCounts() {
    const { $, s } = this;
    const total = this.rows.size;
    $.sum.textContent = `${fmtN(this.list.length)} shown · ${fmtN(this.scoped.length)} ${s.scope === "view" ? "in view" : "worldwide"}${s.scope === "view" ? ` · ${fmtN(total)} total` : ""}`;
    $.ntab.textContent = fmtN(this.list.length);
    $.nemerg.textContent = this.emergN || 0;
    $.nemerg.parentNode.classList.toggle("hot", (this.emergN || 0) > 0);
    const catN = this.catN || {};
    $.cats.querySelectorAll("[data-cat]").forEach(b => {
      const n = catN[b.dataset.cat] || 0;
      const t = fmtN(n);
      const lab = b.querySelector("b");
      if (lab.textContent !== t) lab.textContent = t;
      b.classList.toggle("zero", n === 0);
    });
    const empty = this.list.length === 0;
    $.empty.hidden = !empty;
    if (empty) {
      const filtered = s.q || s.bands.length || s.cats.length || s.emerg || s.airline || s.air !== "all";
      $.emptyhint.textContent = !this.rows.size ? "Waiting for traffic…"
        : filtered ? "Try loosening the filters." : s.scope === "view" ? "Nothing visible on screen — zoom out or switch to Worldwide." : "";
      $.empty.querySelector("button").hidden = !filtered;
    }
  }

  paintFoot() {
    const paused = this.hovering && this.s.tab === "list";
    this.$.foot.innerHTML = paused
      ? `<i class="pz"></i>Order paused while hovering · click to follow · shift-click to select`
      : `Click a row to follow · <kbd>B</kbd> toggle · <kbd>↑</kbd><kbd>↓</kbd> step${this.lastCost > 30 ? ` · ${Math.round(this.lastCost)} ms` : ""}`;
  }

  paintRows(force) {
    const sc = this.$.scroll, list = this.list;
    const h = this._h || sc.clientHeight || 400;
    const top = sc.scrollTop;
    const first = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
    const last = Math.min(list.length, Math.ceil((top + h) / ROW) + OVERSCAN);
    const need = last - first;
    while (this.pool.length < need) this.pool.push(this.makeRow());
    if (force) this.renderGen++;
    for (let k = 0; k < this.pool.length; k++) {
      const row = this.pool[k];
      if (k >= need) { if (!row.hidden) row.hidden = true; continue; }
      const i = first + k, r = list[i];
      if (row.hidden) row.hidden = false;
      if (row._i !== i) { row._i = i; row.style.transform = `translateY(${i * ROW}px)`; }
      if (row._r !== r || row._g !== this.renderGen) this.fillRow(row, r, i);
    }
  }

  makeRow() {
    const row = document.createElement("div");
    row.className = "trx-r";
    row.innerHTML = `<span class="b"></span><span class="f"><b></b><small></small></span><span class="a"></span><span class="t"></span><span class="rt"></span><span class="al"><i></i><b></b></span><span class="s"></span><span class="p"><em></em></span>`;
    const c = row.children;
    row._c = { bar: c[0], cs: c[1].children[0], sub: c[1].children[1], al: c[2], type: c[3], rt: c[4], vsI: c[5].children[0], alt: c[5].children[1], spd: c[6], ph: c[7].children[0] };
    this.$.scroll.appendChild(row);
    return row;
  }

  fillRow(row, r, i) {
    row._r = r; row._g = this.renderGen;
    const c = row._c;
    const set = (n, v) => { if (n.textContent !== v) n.textContent = v; };
    if (row.dataset.id !== r.id) row.dataset.id = r.id;
    c.bar.style.background = rampCss(r.altFt, r.gnd);
    set(c.cs, r.cs);
    set(c.sub, r.fl || r.reg || "");
    set(c.al, r.alName || (r.cat === "light" || r.cat === "heli" ? "General aviation" : "—"));
    c.al.title = r.alName ? `${r.alName}${r.al && r.al !== r.alName ? ` (${r.al})` : ""}` : "";
    set(c.type, r.type || "—");
    c.type.title = catName(r.cat);
    set(c.rt, r.route || "—");
    set(c.alt, fmtAlt(r.altFt, r.gnd));
    const vsCls = r.gnd ? "" : r.vs > 2.5 ? "up" : r.vs < -2.5 ? "dn" : "";
    if (c.vsI.className !== vsCls) c.vsI.className = vsCls;
    set(c.spd, r.gnd && r.kt < 1 ? "0" : fmtN(r.kt));
    set(c.ph, shortPhase(r.phase));
    c.ph.title = r.phase || "";
    const pc = phaseClass(r.phase, r.gnd);
    if (c.ph.className !== pc) c.ph.className = pc;
    row.classList.toggle("odd", i % 2 === 1);
    row.classList.toggle("sel", r.id === this.selId);
    row.classList.toggle("hov", r.id === this.hoverId);
    row.classList.toggle("em", !!r.emerg);
    row.classList.toggle("stale", r.gen !== this.gen);
    row.title = r.emerg ? `Squawk ${r.sq}: ${EMERG[r.sq]}` : "";
  }

  scrollTo(i) {
    const sc = this.$.scroll, y = i * ROW;
    if (y < sc.scrollTop) sc.scrollTop = y;
    else if (y + ROW > sc.scrollTop + sc.clientHeight) sc.scrollTop = y + ROW - sc.clientHeight;
  }

  paintAirlinePop() {
    const m = new Map();
    for (const r of this.scoped) if (r.al) m.set(r.al, (m.get(r.al) || 0) + 1);
    const top = [...m].sort((a, b) => b[1] - a[1]).slice(0, 60);
    const cur = this.s.airline;
    this.$.pop.innerHTML = `<button data-alpick="" class="${cur ? "" : "on"}"><span>All airlines</span><b>${fmtN(this.scoped.length)}</b></button>` +
      (cur && !m.has(cur) ? `<button data-alpick="${esc(cur)}" class="on"><span>${esc(AIRLINE_NAMES[cur] || cur)}<em>${esc(cur)}</em></span><b>0</b></button>` : "") +
      top.map(([k, n]) => `<button data-alpick="${esc(k)}" class="${k === cur ? "on" : ""}"><span>${esc(AIRLINE_NAMES[k] || k)}<em>${esc(k)}</em></span><b>${fmtN(n)}</b></button>`).join("") +
      (top.length ? "" : `<div class="trx-none">No airline codes in scope</div>`);
  }

  paintStats() {
    const st = computeStats(this.scoped, this.ctx.airports);
    const label = this.s.scope === "view" ? `In view: ${fmtN(st.total)} aircraft on screen` : `Worldwide: ${fmtN(st.total)} aircraft`;
    const pane = this.$.stats, y = pane.scrollTop;
    renderStats(pane, st, label);
    pane.scrollTop = y;
  }

  // ------------------------------------------------------------------ app bridge
  setHover(id) {
    if (id === this.hoverId) return;
    this.hoverId = id;
    const layer = this.ctx.layer;
    if (layer) layer.hoverId = id;
    for (const row of this.pool) if (!row.hidden) row.classList.toggle("hov", row.dataset.id === id);
  }

  select(id, follow) {
    const api = this.api;
    if (api?.select) api.select(id, follow);
    else {
      // fallback: highlight + follow camera directly
      const { layer, camCtl } = this.ctx;
      if (layer) layer.selectedId = id;
      if (follow && camCtl?.setMode) camCtl.setMode("follow", { targetId: id });
    }
    this.selId = id;
    this.paintRows(true);
  }

  flyToAirport(code) {
    const api = this.api;
    if (api?.flyToAirport) { api.flyToAirport(code); return; }
    const ap = this.ctx.airports?.get(code);
    if (ap && this.ctx.camCtl?.flyToAirport) this.ctx.camCtl.flyToAirport(ap);
  }
}
