// Spotter's Logbook UI: dock toggle, slide-in drawer with tabs, achievement / collection toasts,
// and the DOM side of the easter eggs (bursts, bubbles, biplane, 747 rain, paper planes).
import { AIRLINE_NAMES, TYPE_NAMES, CATEGORY_INFO, liveryOf, SIM_AIRLINES } from "../data/aircraftTypes.js";
import { ACHIEVEMENTS, EGGS, CONTINENTS, catIcon, tailSvg, levelOf } from "./catalog.js";

const TABS = [
  ["overview", "Overview"], ["liveries", "Liveries"], ["aircraft", "Aircraft"], ["airports", "Airports"],
  ["regs", "Registrations"], ["ach", "Achievements"], ["secrets", "Secrets"],
];
const CATS = ["heavy", "wide", "narrow", "regional", "turboprop", "bizjet", "light", "heli"];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const n = o => Object.keys(o).length;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const HOME = {};
for (const [cc, list] of Object.entries(SIM_AIRLINES)) for (const al of list) (HOME[al] ||= []).push(cc);

function ago(ts) {
  if (!ts) return "";
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
const bar = (a, b, cls = "") => `<div class="cl-bar ${cls}"><i style="width:${Math.min(100, pct(a, b))}%"></i></div>`;
const isNew = (ts, since) => ts && since != null && ts > since;
const NEW = `<span class="cl-new">NEW</span>`;

export class LogbookUI {
  constructor(R, book) {
    this.R = R; this.book = book;
    this.tab = "overview";
    this.open = false;
    this.filter = { liveries: "all", q: "", rq: "" };
    this.renderedV = -1;
    this.toastQ = []; this.bigBusy = false;
    this.pending = []; this.pendT = 0;
    this.root = document.createElement("div");
    this.root.id = "cl-root";
    this.root.innerHTML = `<div class="cl-toasts"><div class="cl-bigs"></div><div class="cl-pills"></div></div><div class="cl-fx"></div>
      <aside class="cl-drawer" role="dialog" aria-label="Spotter's Logbook" aria-hidden="true">
        <header class="cl-head"></header>
        <nav class="cl-tabs" role="tablist"></nav>
        <div class="cl-body"></div>
        <footer class="cl-foot">
          <button data-act="export" title="Download your logbook as JSON">Export</button>
          <button data-act="import" title="Merge a logbook JSON file">Import</button>
          <button data-act="reset" class="danger" title="Erase the logbook">Reset</button>
          <span class="dim">Saved on this device · <kbd>I</kbd> to toggle</span>
          <input type="file" accept="application/json,.json" hidden>
        </footer>
      </aside>`;
    document.body.appendChild(this.root);
    this.$ = sel => this.root.querySelector(sel);
    this.drawer = this.$(".cl-drawer");
    this.body = this.$(".cl-body");
    this.mountToggle();
    this.wire();
    book.on((type, data) => this.onEvent(type, data));
    setInterval(() => this.refresh(), 1000);
  }

  // ------------------------------------------------------------------ toggle button
  mountToggle() {
    const b = document.createElement("button");
    b.className = "cl-toggle";
    b.title = "Spotter's Logbook — collection & achievements (I)";
    b.setAttribute("aria-label", b.title);
    b.innerHTML = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4.5h11.5a2 2 0 0 1 2 2V20H7a2 2 0 0 1-2-2z"/><path d="M5 17.5a2 2 0 0 1 2-2h11.5"/><path d="M12 7.2l.9 1.9 2 .3-1.5 1.4.4 2-1.8-1-1.8 1 .4-2-1.5-1.4 2-.3z" fill="currentColor" stroke="none"/></svg><i class="cl-dot" hidden></i>`;
    b.addEventListener("click", e => { e.stopPropagation(); this.toggle(); });
    this.btn = b;
    const place = () => {
      const dock = document.getElementById("addon-dock");
      if (dock) { if (b.parentElement !== dock) { dock.appendChild(b); b.classList.remove("cl-fixed"); } }
      else if (!b.isConnected) { b.classList.add("cl-fixed"); document.body.appendChild(b); }
    };
    place();
    let k = 0; const t = setInterval(() => { place(); if (++k > 12) clearInterval(t); }, 1500);
  }

  wire() {
    document.addEventListener("keydown", e => {
      const t = e.target;
      if (e.ctrlKey || e.metaKey || e.altKey || (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable))) return;
      if (e.key === "i" || e.key === "I") { e.preventDefault(); this.toggle(); }
      else if (e.key === "Escape" && this.open) { if (this.sheet) this.closeSheet(); else this.toggle(false); }
    });
    this.$(".cl-tabs").addEventListener("click", e => { const b = e.target.closest("[data-tab]"); if (b) this.setTab(b.dataset.tab); });
    this.$(".cl-head").addEventListener("click", e => { if (e.target.closest(".cl-x")) this.toggle(false); });
    const file = this.$(".cl-foot input[type=file]");
    this.$(".cl-foot").addEventListener("click", e => {
      const a = e.target.closest("[data-act]")?.dataset.act;
      if (a === "export") this.doExport();
      else if (a === "import") file.click();
      else if (a === "reset") {
        const btn = e.target.closest("button");
        if (btn.dataset.armed) { this.book.reset(); btn.textContent = "Reset"; delete btn.dataset.armed; this.toast({ icon: "🧹", title: "Logbook reset", sub: "A fresh notebook. Happy spotting!" }); }
        else { btn.dataset.armed = "1"; btn.textContent = "Click again to erase"; setTimeout(() => { delete btn.dataset.armed; btn.textContent = "Reset"; }, 3500); }
      }
    });
    file.addEventListener("change", async () => {
      const f = file.files?.[0]; file.value = "";
      if (!f) return;
      try { this.book.importJson(await f.text()); this.toast({ icon: "📥", title: "Logbook imported", sub: `${f.name} merged into your collection` }); }
      catch (err) { this.toast({ icon: "⚠️", title: "Import failed", sub: String(err.message || err) }); }
    });
    this.body.addEventListener("click", e => this.onBodyClick(e));
    this.body.addEventListener("input", e => {
      const i = e.target;
      if (i.matches("[data-q]")) { this.filter[i.dataset.q] = i.value; this.renderBody(true); }
    });
  }

  toggle(v = !this.open) {
    this.open = v;
    this.drawer.classList.toggle("on", v);
    this.drawer.setAttribute("aria-hidden", String(!v));
    this.btn.classList.toggle("on", v);
    if (v) { this.layout(); this.setTab(this.tab); }
    else { this.closeSheet(); this.markViewed(); }
  }

  /** Fit the drawer into the free space between visible HUD panels (flight / airport / dock). */
  layout() {
    const W = innerWidth;
    let L = 12, Rr = W - 12;
    const vis = el => { if (!el || el.hidden) return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? r : null; };
    for (const el of document.querySelectorAll("#left-col > *:not(.spacer)")) { const r = vis(el); if (r) L = Math.max(L, r.right + 12); }
    for (const el of document.querySelectorAll("#right-col > *")) { const r = vis(el); if (r) Rr = Math.min(Rr, r.left - 12); }
    const dock = vis(document.getElementById("addon-dock"));
    if (dock) Rr = Math.min(Rr, dock.left - 10);
    if (Rr - L < 460) { L = 12; Rr = (dock ? dock.left - 10 : W - 12); } // too tight: overlay instead
    const w = Math.min(780, Rr - L);
    const left = Math.round(L + (Rr - L - w) / 2);
    this.drawer.style.left = left + "px";
    this.drawer.style.width = w + "px";
    this.drawer.classList.toggle("narrow", w < 660);
  }

  setTab(tab) {
    if (this.tab !== tab) this.markViewed();
    this.tab = tab;
    this.since = this.book.book.viewed[tab] ?? 0;
    this.book.book.viewed[tab] = Date.now();
    this.book.touch();
    this.closeSheet();
    this.renderAll();
    this.body.scrollTop = 0;
    this.body.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
  markViewed() { if (this.open || this.tab) { this.book.book.viewed[this.tab] = Date.now(); this.book.touch(); } }

  refresh() {
    this.updateDot();
    if (!this.open) return;
    this.layout();
    if (this.book.version !== this.renderedV && !this.sheet && performance.now() - (this.renderT || 0) > 2500) this.renderAll(true);
  }

  newCounts() {
    const B = this.book.book, v = B.viewed;
    const cnt = (o, tab, f = r => r.first) => { const s = v[tab] ?? 0; let c = 0; for (const r of Object.values(o)) if ((typeof r === "number" ? r : f(r)) > s) c++; return c; };
    return { liveries: cnt(B.airlines, "liveries"), aircraft: cnt(B.types, "aircraft"), airports: cnt(B.airports, "airports"), regs: cnt(B.regs, "regs"), ach: cnt(B.ach, "ach"), secrets: cnt(B.eggs, "secrets") };
  }
  updateDot() {
    const c = this.newCounts();
    const any = c.liveries + c.aircraft + c.ach + c.secrets + c.airports > 0;
    const dot = this.btn.querySelector(".cl-dot");
    if (dot.hidden === any) dot.hidden = !any;
  }

  // ------------------------------------------------------------------ rendering
  renderAll(keepScroll) {
    this.renderedV = this.book.version;
    this.renderT = performance.now();
    const B = this.book.book, L = levelOf(B.xp);
    const C = 2 * Math.PI * 21;
    this.$(".cl-head").innerHTML = `
      <div class="cl-lvl" title="Level ${L.lvl}"><svg viewBox="0 0 50 50"><circle cx="25" cy="25" r="21" class="trk"/><circle cx="25" cy="25" r="21" class="val" style="stroke-dasharray:${(C * L.frac).toFixed(1)} ${C.toFixed(1)}"/></svg><b>${L.lvl}</b></div>
      <div class="cl-ttl"><div class="cl-kicker">Spotter's Logbook</div><div class="cl-name">${esc(L.title)}</div>
        <div class="cl-xp">${bar(B.xp - L.lo, L.hi - L.lo, "xp")}<span>${B.xp.toLocaleString()} XP · ${(L.hi - B.xp).toLocaleString()} to level ${L.lvl + 1}</span></div></div>
      <button class="cl-x" title="Close (Esc)" aria-label="Close">×</button>`;
    const nc = this.newCounts();
    this.$(".cl-tabs").innerHTML = TABS.map(([id, label]) => {
      const c = id === this.tab ? 0 : nc[id] || 0;
      return `<button role="tab" data-tab="${id}" class="${id === this.tab ? "on" : ""}" aria-selected="${id === this.tab}">${label}${c ? `<i>${c > 99 ? "99+" : c}</i>` : ""}</button>`;
    }).join("");
    this.renderBody(keepScroll);
  }

  renderBody(keepScroll) {
    const st = this.body.scrollTop;
    const act = document.activeElement, q = act?.dataset?.q, caret = q ? act.selectionStart : 0;
    const fn = { overview: "vOverview", liveries: "vLiveries", aircraft: "vAircraft", airports: "vAirports", regs: "vRegs", ach: "vAch", secrets: "vSecrets" }[this.tab];
    this.body.innerHTML = this[fn]();
    if (keepScroll) this.body.scrollTop = st;
    if (q) { const i = this.body.querySelector(`[data-q="${q}"]`); if (i) { i.focus(); i.setSelectionRange(caret, caret); } }
  }

  airlineUniverse() {
    const B = this.book.book;
    return [...new Set([...Object.keys(AIRLINE_NAMES), ...Object.keys(B.airlines)])];
  }

  vOverview() {
    const B = this.book.book;
    const nA = n(B.airlines), uni = this.airlineUniverse().length;
    const nT = n(B.types), nAp = n(B.airports), nR = n(B.regs), nAch = n(B.ach), nE = n(B.eggs);
    const typeGoal = Math.max(Object.keys(TYPE_NAMES).length, nT);
    const overall = Math.round((pct(nA, uni) + pct(n(B.cats), 8) + pct(nAch, ACHIEVEMENTS.length) + pct(Math.min(nT, typeGoal), typeGoal) + pct(nE, EGGS.length)) / 5);
    const tile = (ico, val, label, a, b) => `<div class="cl-tile"><div class="ico">${ico}</div><div class="val">${val}</div><div class="lbl">${label}</div>${b ? bar(a, b) : ""}</div>`;
    const log = B.log.slice(-10).reverse();
    const icons = { airline: "🎨", type: "🧩", airport: "🛬", ach: "🏅", egg: "🥚", level: "⭐", flag: "📌" };
    return `
      <section class="cl-hero">
        <div class="cl-ring" style="--p:${overall}"><b>${overall}%</b><small>collection</small></div>
        <div class="cl-hero-txt"><h3>Your spotting season</h3>
          <p>Aircraft are logged automatically when they come within 3 km of your camera or appear as 3D models. Select one to log its registration and photo. Visit airports worldwide to fill your atlas.</p>
          <p class="dim">Since ${new Date(B.created).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })} · ${Math.floor(B.stats.sec / 60)} min at the fence</p></div>
      </section>
      <div class="cl-tiles">
        ${tile("✈️", B.stats.spots.toLocaleString(), "Aircraft spotted")}
        ${tile("🎨", `${nA}<small>/${uni}</small>`, "Liveries", nA, uni)}
        ${tile("🧩", nT, "Aircraft types", Math.min(nT, typeGoal), typeGoal)}
        ${tile("🛬", nAp, "Airports visited", Math.min(nAp, 10), 10)}
        ${tile("🔖", nR.toLocaleString(), "Registrations")}
        ${tile("🏅", `${nAch}<small>/${ACHIEVEMENTS.length}</small>`, "Achievements", nAch, ACHIEVEMENTS.length)}
      </div>
      ${B.special.length ? `<h4 class="cl-h">Special liveries <span class="dim">${B.special.length}</span></h4><div class="cl-specials">${B.special.slice(-6).reverse().map(s => `<div class="cl-special">${tailSvg([[0.86, 0.66, 0.18], [1, 0.93, 0.62]], { gold: true })}<div><b>${esc(s.cs || s.reg || "Mystery")}</b><span>${esc(AIRLINE_NAMES[s.al] || s.al || "")} ${esc(TYPE_NAMES[s.t] || s.t || "")}</span><span class="dim">${ago(s.ts)}</span></div></div>`).join("")}</div>` : ""}
      <h4 class="cl-h">Recent activity</h4>
      <ul class="cl-feed">${log.length ? log.map(l => `<li><span class="i">${icons[l.k] || "•"}</span><span>${esc(l.txt)}</span><time>${ago(l.ts)}</time></li>`).join("") : `<li class="dim">Nothing yet — fly close to an airport (search EGLL, KJFK, RJTT…) and watch the traffic.</li>`}</ul>`;
  }

  vLiveries() {
    const B = this.book.book, f = this.filter.liveries, q = this.filter.q.trim().toLowerCase();
    let list = this.airlineUniverse().map(code => ({ code, name: B.airlines[code]?.name || AIRLINE_NAMES[code] || code, r: B.airlines[code] }));
    const seen = list.filter(x => x.r).length, uni = list.length;
    if (f === "seen") list = list.filter(x => x.r); else if (f === "missing") list = list.filter(x => !x.r);
    if (q) list = list.filter(x => x.code.toLowerCase().includes(q) || x.name.toLowerCase().includes(q));
    list.sort((a, b) => (!!b.r - !!a.r) || (a.r && b.r ? b.r.first - a.r.first : a.name.localeCompare(b.name)));
    const chip = (id, label) => `<button class="cl-chip ${f === id ? "on" : ""}" data-lf="${id}">${label}</button>`;
    return `
      <div class="cl-progress"><div><b>${seen}</b> of ${uni} airline liveries · ${pct(seen, uni)}%</div>${bar(seen, uni)}</div>
      <div class="cl-toolbar">${chip("all", "All")}${chip("seen", "Collected")}${chip("missing", "Missing")}<input class="cl-search" data-q="q" placeholder="Filter airlines…" value="${esc(this.filter.q)}"></div>
      <div class="cl-grid">${list.map(x => {
        const nw = x.r && isNew(x.r.first, this.since);
        return `<button class="cl-card ${x.r ? "" : "locked"}" data-airline="${x.code}" style="--glow:${x.r ? cssRgb(liveryOf(x.code)[0]) : "transparent"}">
          ${nw ? NEW : ""}${tailSvg(x.r ? liveryOf(x.code) : null)}
          <b>${esc(x.name)}</b><span class="code">${x.code}</span>
          <span class="meta">${x.r ? `×${x.r.n}` : "not spotted"}</span></button>`;
      }).join("") || `<p class="dim">No airline matches.</p>`}</div>`;
  }

  vAircraft() {
    const B = this.book.book;
    const cats = CATS.map(c => {
      const r = B.cats[c];
      return `<div class="cl-cat ${r ? "" : "locked"}" title="${esc(CATEGORY_INFO[c]?.name || c)}">${catIcon(c)}<b>${esc(CATEGORY_INFO[c]?.name || c)}</b><span>${r ? `×${r.n}` : "—"}</span></div>`;
    }).join("");
    const groups = CATS.map(c => {
      const types = Object.entries(B.types).filter(([, r]) => (r.cat || "narrow") === c).sort((a, b) => b[1].n - a[1].n);
      if (!types.length) return "";
      return `<h4 class="cl-h">${catIcon(c, "sm")} ${esc(CATEGORY_INFO[c]?.name || c)} <span class="dim">${types.length}</span></h4>
        <div class="cl-rows">${types.map(([t, r]) => `<div class="cl-row">${isNew(r.first, this.since) ? NEW : ""}<span class="code">${esc(t)}</span><span class="name">${esc(TYPE_NAMES[t] || t)}</span><span class="dim">${esc(r.ap || "")} · ${ago(r.first)}</span><span class="cnt">×${r.n}</span></div>`).join("")}</div>`;
    }).join("");
    const missing = Object.keys(TYPE_NAMES).filter(t => !B.types[t]);
    const nT = Object.keys(TYPE_NAMES).length;
    return `
      <div class="cl-progress"><div><b>${nT - missing.length}</b> of ${nT} common types · ${n(B.types)} types in total · ${n(B.cats)}/8 categories</div>${bar(nT - missing.length, nT)}</div>
      <div class="cl-cats">${cats}</div>
      ${groups || `<p class="dim cl-empty">No aircraft types logged yet.</p>`}
      ${missing.length ? `<h4 class="cl-h">Still to find <span class="dim">${missing.length}</span></h4><div class="cl-missing">${missing.map(t => `<span title="${esc(TYPE_NAMES[t])}">${t}</span>`).join("")}</div>` : ""}`;
  }

  vAirports() {
    const B = this.book.book;
    const list = Object.entries(B.airports).sort((a, b) => (b[1].last || b[1].first) - (a[1].last || a[1].first));
    const byCont = {};
    for (const [, a] of list) if (a.cont) byCont[a.cont] = (byCont[a.cont] || 0) + 1;
    const conts = Object.entries(CONTINENTS).map(([c, name]) => `<div class="cl-cont ${byCont[c] ? "on" : ""}"><b>${c}</b><span>${esc(name)}</span><em>${byCont[c] || 0}</em></div>`).join("");
    const nc = Object.keys(byCont).length;
    return `
      <div class="cl-progress"><div><b>${list.length}</b> airports · <b>${nc}</b> continents · Globetrotter needs 10 airports on 4 continents</div>${bar(Math.min(list.length, 10) + Math.min(nc, 4), 14)}</div>
      <div class="cl-conts">${conts}</div>
      <div class="cl-rows">${list.map(([code, a]) => `<button class="cl-row link" data-airport="${code}">${isNew(a.first, this.since) ? NEW : ""}<span class="code">${esc(code)}</span><span class="name">${esc(a.name || "")}<small>${esc([a.city, a.cc].filter(Boolean).join(", "))}</small></span><span class="dim">${ago(a.first)}</span><span class="cnt">${a.n} visit${a.n > 1 ? "s" : ""}</span></button>`).join("") || `<p class="dim cl-empty">Open an airport (search or click it on the globe) to stamp your passport.</p>`}</div>`;
  }

  vRegs() {
    const B = this.book.book, q = this.filter.rq.trim().toUpperCase();
    let list = Object.entries(B.regs);
    const total = list.length;
    if (q) list = list.filter(([r, x]) => r.includes(q) || (x.t || "").includes(q) || (x.al || "").includes(q) || (x.cs || "").toUpperCase().includes(q));
    list.sort((a, b) => (b[1].last || 0) - (a[1].last || 0));
    const shown = list.slice(0, 300);
    return `
      <div class="cl-progress"><div><b>${total.toLocaleString()}</b> registrations logged${q ? ` · ${list.length} match` : ""}</div></div>
      <div class="cl-toolbar"><input class="cl-search wide" data-q="rq" placeholder="Search registration, type, airline or callsign…" value="${esc(this.filter.rq)}"></div>
      <div class="cl-rows">${shown.map(([reg, r]) => `<button class="cl-row link" data-reg="${esc(reg)}">${isNew(r.first, this.since) ? NEW : ""}${tailSvg(r.al ? liveryOf(r.al) : liveryOf("", reg))}<span class="code">${esc(reg)}</span><span class="name">${esc(TYPE_NAMES[r.t] || r.model || r.t || "Unknown type")}<small>${esc(AIRLINE_NAMES[r.al] || r.al || "")}${r.cs ? " · " + esc(r.cs) : ""}</small></span><span class="dim">${esc(r.ap || "")} · ${ago(r.first)}</span><span class="cnt">×${r.n}${r.img ? " 📷" : ""}</span></button>`).join("") || `<p class="dim cl-empty">${q ? "No match." : "Registrations appear as aircraft come close."}</p>`}
      ${list.length > shown.length ? `<p class="dim cl-empty">+ ${list.length - shown.length} more — refine the search</p>` : ""}</div>`;
  }

  vAch() {
    const B = this.book.book;
    const got = n(B.ach);
    return `
      <div class="cl-progress"><div><b>${got}</b> of ${ACHIEVEMENTS.length} achievements · ${pct(got, ACHIEVEMENTS.length)}%</div>${bar(got, ACHIEVEMENTS.length)}</div>
      <div class="cl-achs">${ACHIEVEMENTS.map(a => {
        const ts = B.ach[a.id];
        const hide = a.hidden && !ts;
        let p = null;
        try { p = !ts && a.p ? a.p(B, EGGS.length) : null; } catch { p = null; }
        return `<div class="cl-ach ${ts ? "on" : ""} ${hide ? "secret" : ""}">${isNew(ts, this.since) ? NEW : ""}
          <div class="medal">${hide ? "?" : a.icon}</div>
          <div class="txt"><b>${hide ? "Hidden achievement" : esc(a.name)}</b><span>${hide ? "Keep exploring to reveal it." : esc(ts && a.reveal ? a.reveal : a.desc)}</span>
          ${ts ? `<em>Unlocked ${ago(ts)} · +${a.xp} XP</em>` : p ? `${bar(p[0], p[1])}<em>${p[0]} / ${p[1]}</em>` : `<em>+${a.xp} XP</em>`}</div></div>`;
      }).join("")}</div>`;
  }

  vSecrets() {
    const B = this.book.book, got = n(B.eggs);
    return `
      <div class="cl-progress"><div><b>${got}</b> of ${EGGS.length} secrets found</div>${bar(got, EGGS.length, "egg")}</div>
      <div class="cl-eggs">${EGGS.map(g => {
        const ts = B.eggs[g.id];
        return `<div class="cl-egg ${ts ? "on" : ""}">${isNew(ts, this.since) ? NEW : ""}<div class="medal">${ts ? g.icon : "🥚"}</div>
          <div class="txt"><b>${ts ? esc(g.name) : "???"}</b><span>${ts ? esc(g.how) : esc(g.hint)}</span>${ts ? `<em>Found ${ago(ts)}</em>` : ""}</div></div>`;
      }).join("")}</div>`;
  }

  // ------------------------------------------------------------------ interactions / detail sheets
  onBodyClick(e) {
    const t = e.target;
    const lf = t.closest("[data-lf]");
    if (lf) { this.filter.liveries = lf.dataset.lf; this.renderBody(); return; }
    const al = t.closest("[data-airline]");
    if (al) { this.sheetAirline(al.dataset.airline); return; }
    const ap = t.closest("[data-airport]");
    if (ap) {
      const code = ap.dataset.airport;
      const api = this.R.api;
      if (api?.flyToAirport) api.flyToAirport(code);
      else { const a = this.R.ctx.airports?.get(code); if (a) this.R.ctx.camCtl.flyToAirport(a); }
      return;
    }
    const rg = t.closest("[data-reg]");
    if (rg) { this.sheetReg(rg.dataset.reg); return; }
    if (t.closest(".cl-sheet-x")) this.closeSheet();
  }

  showSheet(html) {
    this.closeSheet();
    const s = document.createElement("div");
    s.className = "cl-sheet";
    s.innerHTML = `<button class="cl-sheet-x" aria-label="Back">← Back</button>${html}`;
    this.drawer.appendChild(s);
    s.addEventListener("click", e => { if (e.target.closest(".cl-sheet-x")) this.closeSheet(); });
    s.animate([{ transform: "translateX(24px)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 240, easing: "cubic-bezier(.2,.8,.2,1)" });
    this.sheet = s;
  }
  closeSheet() { if (this.sheet) { this.sheet.remove(); this.sheet = null; } }

  sheetAirline(code) {
    const B = this.book.book, r = B.airlines[code];
    const name = r?.name || AIRLINE_NAMES[code] || code;
    const regs = Object.entries(B.regs).filter(([, x]) => x.al === code).sort((a, b) => b[1].last - a[1].last).slice(0, 40);
    const home = HOME[code];
    this.showSheet(`<div class="cl-sheet-hero" style="--glow:${r ? cssRgb(liveryOf(code)[0]) : "transparent"}">${tailSvg(r ? liveryOf(code) : null)}
      <div><div class="cl-kicker">${code}</div><h3>${esc(name)}</h3>
      ${r ? `<p>Spotted <b>${r.n}</b>× · first ${ago(r.first)}${r.ap ? ` near <b>${esc(r.ap)}</b>` : ""}</p>` : `<p class="dim">Not spotted yet.${home ? ` Try airports in ${home.join(", ")}.` : " Keep watching the skies."}</p>`}</div></div>
      ${regs.length ? `<h4 class="cl-h">Registrations <span class="dim">${regs.length}</span></h4><div class="cl-rows">${regs.map(([reg, x]) => `<div class="cl-row"><span class="code">${esc(reg)}</span><span class="name">${esc(TYPE_NAMES[x.t] || x.t || "")}</span><span class="dim">${esc(x.ap || "")} · ${ago(x.first)}</span><span class="cnt">×${x.n}</span></div>`).join("")}</div>` : ""}`);
  }

  sheetReg(reg) {
    const r = this.book.book.regs[reg];
    if (!r) return;
    this.showSheet(`<div class="cl-sheet-hero">${tailSvg(r.al ? liveryOf(r.al) : liveryOf("", reg))}
      <div><div class="cl-kicker">${esc(r.t || "")}</div><h3>${esc(reg)}</h3><p>${esc(r.model || TYPE_NAMES[r.t] || r.t || "")}${r.al ? ` · ${esc(AIRLINE_NAMES[r.al] || r.al)}` : ""}</p>
      <p class="dim">Seen ${r.n}× · first ${ago(r.first)}${r.ap ? ` near ${esc(r.ap)}` : ""}${r.cs ? ` as ${esc(r.cs)}` : ""}</p></div></div>
      ${r.img ? `<figure class="cl-photo"><img src="${esc(r.img)}" alt="${esc(reg)}" loading="lazy" referrerpolicy="no-referrer"><figcaption>${esc(r.credit || "")}</figcaption></figure>` : `<p class="dim">Select this aircraft while it is live to save a photo.</p>`}`);
  }

  doExport() {
    const blob = new Blob([this.book.exportJson()], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `aeroscope-logbook-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  // ------------------------------------------------------------------ toasts
  onEvent(type, data) {
    if (type === "achievement") { if (!data.silent) this.big({ kind: "ach", icon: data.icon, kicker: "Achievement unlocked", title: data.name, sub: data.reveal || data.desc, xp: data.xp }); }
    else if (type === "egg") this.big({ kind: "egg", icon: data.icon, kicker: "Secret found", title: data.name, sub: data.how, xp: 150 });
    else if (type === "level") this.big({ kind: "lvl", icon: `<b>${data.lvl}</b>`, kicker: "Level up", title: data.title, sub: `You reached level ${data.lvl}`, xp: 0 });
    else if (type === "golden") {
      const m = data.meta;
      this.big({ kind: "gold", icon: "✨", kicker: "Special livery!", title: `${m.cs || m.fl || "A mystery jet"} in gold`, sub: `${AIRLINE_NAMES[m.al] || m.al || ""} ${TYPE_NAMES[m.type] || m.type || ""} — a one-in-a-hundred paint job`.trim(), xp: 120 });
    }
    else if (type === "new") this.queuePills(data);
    else if (type === "reset") { this.renderedV = -1; if (this.open) this.renderAll(); }
    if (this.open && (type === "achievement" || type === "egg" || type === "new")) this.renderedV = -1;
  }

  big(t) { this.toastQ.push(t); this.pumpBig(); }
  pumpBig() {
    if (this.bigBusy || !this.toastQ.length) return;
    this.bigBusy = true;
    const t = this.toastQ.shift();
    const el = document.createElement("div");
    el.className = `cl-big ${t.kind}`;
    el.innerHTML = `<div class="medal">${t.icon}</div><div class="txt"><div class="cl-kicker">${esc(t.kicker)}</div><b>${esc(t.title)}</b><span>${esc(t.sub || "")}</span></div>${t.xp ? `<em>+${t.xp} XP</em>` : ""}<i class="shine"></i>`;
    this.$(".cl-bigs").appendChild(el);
    el.animate([{ transform: "translateY(-18px) scale(.96)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 420, easing: "cubic-bezier(.2,1.3,.4,1)" });
    el.querySelector(".medal").animate([{ transform: "rotate(-25deg) scale(.4)" }, { transform: "rotate(8deg) scale(1.15)" }, { transform: "none" }], { duration: 650, easing: "ease-out" });
    const life = this.toastQ.length > 2 ? 2600 : 4400;
    setTimeout(() => {
      el.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(-10px)" }], { duration: 320, fill: "forwards" }).onfinish = () => { el.remove(); this.bigBusy = false; this.pumpBig(); };
    }, life);
  }

  toast({ icon, title, sub }) { this.big({ kind: "info", icon, kicker: "", title, sub, xp: 0 }); }

  queuePills(items) {
    this.pending.push(...items);
    clearTimeout(this.pendT);
    this.pendT = setTimeout(() => this.flushPills(), 700);
  }
  flushPills() {
    const items = this.pending.splice(0);
    const box = this.$(".cl-pills");
    const add = html => {
      const el = document.createElement("div");
      el.className = "cl-pill";
      el.innerHTML = html;
      box.appendChild(el);
      while (box.children.length > 4) box.firstChild.remove();
      el.animate([{ transform: "translateX(30px)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 300, easing: "cubic-bezier(.2,.8,.2,1)" });
      setTimeout(() => el.animate([{ opacity: 1 }, { opacity: 0, transform: "translateX(20px)" }], { duration: 300, fill: "forwards" }).onfinish = () => el.remove(), 3600);
    };
    const label = { airline: "New livery", type: "New type", cat: "New category", airport: "Passport stamp" };
    if (items.length > 3) {
      const c = k => items.filter(i => i.k === k).length;
      const parts = [[c("airline"), "liveries"], [c("type"), "types"], [c("cat"), "categories"], [c("airport"), "airports"]].filter(p => p[0]).map(p => `${p[0]} ${p[1]}`);
      add(`<span class="pi">📒</span><span><b>Logbook updated</b><small>+ ${parts.join(" · ")}</small></span>`);
      return;
    }
    for (const it of items) {
      const ico = it.k === "airline" ? tailSvg(liveryOf(it.code)) : it.k === "type" || it.k === "cat" ? catIcon(this.book.book.types[it.code]?.cat || it.code) : `<span class="pi">🛬</span>`;
      add(`${ico}<span><b>${esc(it.name)}</b><small>${label[it.k]} · ${esc(it.code)}</small></span>`);
    }
  }

  // ------------------------------------------------------------------ easter-egg DOM effects
  fx(html, cls, x, y) {
    const el = document.createElement("div");
    el.className = cls;
    el.innerHTML = html;
    if (x != null) { el.style.left = x + "px"; el.style.top = y + "px"; }
    this.$(".cl-fx").appendChild(el);
    return el;
  }
  burst(x, y, glyphs) {
    for (let i = 0; i < 14; i++) {
      const el = this.fx(glyphs[i % glyphs.length], "cl-spark", x, y);
      const a = Math.random() * Math.PI * 2, d = 50 + Math.random() * 90;
      el.animate([{ transform: "translate(-50%,-50%) scale(.4)", opacity: 1 }, { transform: `translate(calc(-50% + ${Math.cos(a) * d}px), calc(-50% + ${Math.sin(a) * d}px)) scale(1)`, opacity: 0 }], { duration: 900 + Math.random() * 500, easing: "cubic-bezier(.1,.7,.3,1)" }).onfinish = () => el.remove();
    }
  }
  ripple(x, y) {
    const el = this.fx("", "cl-ripple", x, y);
    el.animate([{ transform: "translate(-50%,-50%) scale(.2)", opacity: 0.9 }, { transform: "translate(-50%,-50%) scale(1.6)", opacity: 0 }], { duration: 600, easing: "ease-out" }).onfinish = () => el.remove();
  }
  bubble(x, y, text, who) {
    const el = this.fx(`<small>${esc(who)}</small>${esc(text)}`, "cl-bubble", x, y);
    el.animate([{ transform: "translate(-50%,-100%) scale(.6)", opacity: 0 }, { transform: "translate(-50%,-100%) scale(1)", opacity: 1 }], { duration: 300, easing: "cubic-bezier(.2,1.4,.4,1)", fill: "forwards" });
    setTimeout(() => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, fill: "forwards" }).onfinish = () => el.remove(), 4200);
  }
  flash(color) {
    const el = this.fx("", "cl-flash");
    el.style.background = `radial-gradient(circle at 50% 50%, ${color}, transparent 70%)`;
    el.animate([{ opacity: 0 }, { opacity: 1 }, { opacity: 0 }], { duration: 1400 }).onfinish = () => el.remove();
  }
  biplane() {
    const el = this.fx(`<svg viewBox="0 0 120 50" width="120" height="50"><g fill="none" stroke="#e8dcc0" stroke-width="2" stroke-linecap="round"><path d="M10 14h96M14 34h88"/><path d="M30 14v20M58 14v20M86 14v20M30 14l28 20M58 14l28 20"/><path d="M58 24h-40l-8-4M104 24l10-6v14z"/></g><circle cx="58" cy="24" r="3" fill="#ffd166"/><text x="60" y="48" font-size="7" fill="#e8dcc0" text-anchor="middle" font-family="serif">1903</text></svg>`, "cl-biplane");
    el.animate([{ transform: "translate(-160px, 0) rotate(2deg)" }, { transform: `translate(${innerWidth * 0.5}px, -14px) rotate(-3deg)` }, { transform: `translate(${innerWidth + 40}px, 6px) rotate(2deg)` }], { duration: 7000, easing: "linear" }).onfinish = () => el.remove();
  }
  rain() {
    const icon = catIcon("heavy");
    for (let i = 0; i < 26; i++) {
      const el = this.fx(icon, "cl-rain");
      el.style.left = Math.random() * 100 + "vw";
      const s = 0.6 + Math.random() * 1.2, dur = 2600 + Math.random() * 2200;
      el.animate([{ transform: `translateY(-60px) rotate(180deg) scale(${s})`, opacity: 0 }, { opacity: 1, offset: 0.1 }, { transform: `translateY(${innerHeight + 60}px) rotate(${170 + Math.random() * 20}deg) scale(${s})`, opacity: 0.9 }], { duration: dur, delay: Math.random() * 1400, easing: "cubic-bezier(.4,.1,.7,1)", fill: "backwards" }).onfinish = () => el.remove();
    }
  }
  paperPlane(x, y, ang) {
    const el = this.fx(`<svg viewBox="0 0 24 24" width="18" height="18"><path d="M2 12 22 3 15 21 11.5 13.5z" fill="#e8eef7"/><path d="M22 3 11.5 13.5 13 19z" fill="#9fb4cc"/></svg>`, "cl-paper", x, y);
    const deg = ang * 180 / Math.PI + 45;
    el.animate([{ transform: `translate(-50%,-50%) rotate(${deg}deg) scale(1)`, opacity: 0.95 }, { transform: `translate(calc(-50% + ${Math.cos(ang) * 30}px), calc(-50% + ${Math.sin(ang) * 30 + 26}px)) rotate(${deg + 30}deg) scale(.5)`, opacity: 0 }], { duration: 1300, easing: "ease-out" }).onfinish = () => el.remove();
  }
}

function cssRgb(c) { return `rgb(${c.map(v => Math.round(v * 255)).join(",")})`; }
