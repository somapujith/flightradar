// "Near me" panel (dark-glass HUD): onboarding / locating / error / manual-pick views, and the
// live "Nearby flights" list. Rows are keyed DOM nodes updated in place once a second; the order
// is frozen while the pointer is over the list so a click never lands on a row that just moved.
import { fmtDist, fmtAlt, fmtDur, OVERHEAD_M } from "./nearby.js";
import { fmtCoord } from "./location.js";

const svg = (body, w = 18) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
export const ICON = {
  loc: svg(`<circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none"/><path d="M12 2.5v3.2M12 18.3v3.2M2.5 12h3.2M18.3 12h3.2"/>`, 20),
  gps: svg(`<path d="M20 4 3.5 10.6l7 2.4 2.4 7z"/>`, 16),
  pin: svg(`<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>`, 16),
  fly: svg(`<path d="M3 17.5 9.5 11l3.5 3.5L21 6.5"/><path d="M15 6.5h6v6"/>`, 16),
  sky: svg(`<path d="M2.5 19.5h19"/><path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" stroke-dasharray="2 2.4"/><path d="m12 4.5 1.2 3.3 3.3.4-3.3.6L12 12l-1.2-3.2-3.3-.6 3.3-.4z"/>`, 16),
  close: svg(`<path d="M6 6l12 12M18 6 6 18"/>`, 15),
  bell: svg(`<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>`, 14),
  rings: svg(`<circle cx="12" cy="12" r="2"/><circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="9" stroke-dasharray="2.5 2.5"/>`, 14),
  plane: svg(`<path d="M12 3c.8 0 1.3.9 1.3 2v4.6l7.2 4.2v1.8l-7.2-2.2v4.1l2.2 1.7v1.4L12 19.8l-3.5.8v-1.4l2.2-1.7v-4.1l-7.2 2.2v-1.8l7.2-4.2V5c0-1.1.5-2 1.3-2z"/>`, 14),
  search: svg(`<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>`, 14),
  arrow: `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 3.5 17 17l-5-2.6L7 17z" fill="currentColor"/></svg>`,
};
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const VS_UP = 1.5, VS_DN = -1.5; // m/s (~300 fpm)

export class NearPanel {
  /** h: action handler (name, arg) */
  constructor(h) {
    this.h = h;
    this.rows = new Map();
    this.hover = false;
    this.view = null;
    const el = document.createElement("section");
    el.id = "nm-panel"; el.className = "nm"; el.hidden = true;
    el.setAttribute("aria-label", "Flights near me");
    el.innerHTML = `
      <header class="nm-head">
        <span class="nm-logo">${ICON.loc}</span>
        <div class="nm-title"><b>Near me</b><small id="nm-sub">Flights around your location</small></div>
        <button class="nm-ic" data-act="fly" data-tip="Fly to my area" aria-label="Fly the camera to my area">${ICON.fly}</button>
        <button class="nm-ic" data-act="sky" data-tip="Sky view: look up from here" aria-label="Sky view: look up from my location">${ICON.sky}</button>
        <button class="nm-ic" data-act="close" data-tip="Close (H)" aria-label="Close">${ICON.close}</button>
      </header>
      <div class="nm-body"></div>`;
    this.el = el;
    this.$body = el.querySelector(".nm-body");
    this.$sub = el.querySelector("#nm-sub");
    el.addEventListener("click", e => {
      const row = e.target.closest(".nm-row");
      if (row) { this.h("select", row.dataset.id); return; }
      const b = e.target.closest("[data-act]");
      if (!b || b.disabled) return;
      this.h(b.dataset.act, b.dataset.arg);
    });
    el.addEventListener("input", e => { if (e.target.id === "nm-q") this.renderSearch(e.target.value); });
    el.addEventListener("keydown", e => {
      if (e.target.id !== "nm-q") return;
      if (e.key === "Enter") { const first = this.$body.querySelector(".nm-res[data-arg]"); if (first) this.h("pickAirport", first.dataset.arg); }
      if (e.key === "Escape") { e.stopPropagation(); e.target.blur(); this.h("cancelPick"); }
    });
  }

  mount() {
    const col = document.getElementById("right-col");
    if (col) { if (this.el.parentElement !== col) col.insertBefore(this.el, col.firstChild); this.el.classList.remove("nm-float"); }
    else if (!this.el.isConnected) { this.el.classList.add("nm-float"); (document.getElementById("hud") || document.body).appendChild(this.el); }
  }

  show(v) { this.el.hidden = !v; if (v) this.mount(); }
  get open() { return !this.el.hidden; }

  setHeader(loc, label, skyOn) {
    if (!loc) { this.$sub.textContent = "Flights around your location"; }
    else {
      const src = loc.src === "gps" ? `GPS${loc.acc ? ` ±${fmtDist(loc.acc)}` : ""}` : loc.src === "airport" ? "picked from search" : "set on the map";
      this.$sub.textContent = `${label} · ${src}`;
      this.$sub.title = fmtCoord(loc.lat, loc.lon);
    }
    for (const a of ["fly", "sky"]) this.el.querySelector(`[data-act="${a}"]`).disabled = !loc;
    this.el.querySelector('[data-act="sky"]').classList.toggle("on", !!skyOn);
  }

  // ---------------------------------------------------------------- views
  /** v: "intro" | "locating" | "error" | "pick" | "list" */
  setView(v, opt = {}) {
    const key = `${v}|${opt.message || ""}`;
    if (this.viewKey === key) return;
    this.view = v; this.viewKey = key;
    this.rows.clear();
    const B = this.$body;
    const privacy = `<p class="nm-priv">${ICON.pin}<span>Your location stays in this browser. It is never sent to a third-party service; nothing is looked up by IP address.</span></p>`;
    if (v === "intro") {
      B.innerHTML = `<div class="nm-hero">
          <div class="nm-radar" aria-hidden="true"><i></i><i></i><i></i><b></b></div>
          <h3>What's flying over you?</h3>
          <p>See the aircraft around your location — distance, direction, altitude and when they'll pass closest. Get a heads-up when one is about to fly overhead.</p>
          <div class="nm-cta"><button class="nm-primary" data-act="locate">${ICON.gps}Use my location</button><button class="nm-ghost" data-act="manual">Set manually</button></div>
        </div>${privacy}`;
    } else if (v === "locating") {
      B.innerHTML = `<div class="nm-hero"><div class="nm-spin" aria-hidden="true"></div><h3>Finding your location…</h3>
          <p>Your browser may ask for permission first.</p>
          <div class="nm-cta"><button class="nm-ghost" data-act="manual">Set manually instead</button></div></div>${privacy}`;
    } else if (v === "error") {
      B.innerHTML = `<div class="nm-hero"><div class="nm-warn" aria-hidden="true">!</div><h3>We couldn't get your location</h3>
          <p>${esc(opt.message || "Location is unavailable.")}</p>
          <div class="nm-cta"><button class="nm-primary" data-act="manual">${ICON.pin}Set location manually</button>${opt.kind === "insecure" || opt.kind === "unsupported" ? "" : `<button class="nm-ghost" data-act="locate">Try again</button>`}</div></div>${privacy}`;
    } else if (v === "pick") {
      B.innerHTML = `<div class="nm-pick">
          <div class="nm-pick-tip"><span class="nm-pulse"></span><div><b>Click anywhere on the globe</b><small>to place your location — drag / zoom the map first if you like</small></div></div>
          <div class="nm-or"><span>or search an airport / city</span></div>
          <label class="nm-search">${ICON.search}<input id="nm-q" type="search" placeholder="e.g. London, Dubai, LHR, KJFK" autocomplete="off" spellcheck="false" aria-label="Search airport or city"></label>
          <div class="nm-results" role="listbox"></div>
          <div class="nm-cta end">${opt.canCancel ? `<button class="nm-ghost" data-act="cancelPick">Cancel</button>` : ""}<button class="nm-ghost" data-act="locate">${ICON.gps}Use GPS instead</button></div>
        </div>${privacy}`;
      setTimeout(() => B.querySelector("#nm-q")?.focus({ preventScroll: true }), 30);
    } else if (v === "list") {
      B.innerHTML = `
        <div class="nm-ctrl">
          <div class="nm-seg" role="group" aria-label="Search radius">${[10, 25, 50, 100].map(k => `<button data-act="radius" data-arg="${k}">${k}</button>`).join("")}<span>km</span></div>
          <button class="nm-chip" data-act="airborne" aria-pressed="false" data-tip="Hide aircraft on the ground">${ICON.plane}Airborne</button>
          <button class="nm-chip" data-act="rings" aria-pressed="false" data-tip="Range rings 5 / 10 / 25 / 50 km">${ICON.rings}Rings</button>
          <button class="nm-chip" data-act="alerts" aria-pressed="false" data-tip="Toast when a low aircraft is about to pass overhead">${ICON.bell}Alerts</button>
        </div>
        <div class="nm-away" hidden><span>The camera is away from your area, so live traffic there may be incomplete.</span><button class="nm-ghost sm" data-act="fly">Fly back</button></div>
        <div class="nm-sum"><b id="nm-count">0</b><span id="nm-count-l">flights</span><span class="nm-live" id="nm-src"></span></div>
        <div class="nm-list" role="list"></div>
        <div class="nm-empty" hidden></div>
        <footer class="nm-foot">
          <button data-act="locate">${ICON.gps}Re-locate</button>
          <button data-act="manual">${ICON.pin}Change</button>
          <button data-act="forget" class="danger">Forget my location</button>
        </footer>`;
      this.$list = B.querySelector(".nm-list");
      this.$list.addEventListener("pointerenter", () => (this.hover = true));
      this.$list.addEventListener("pointerleave", () => (this.hover = false));
      this.hover = false;
    }
  }

  setSearchSource(fn) { this.search = fn; }
  renderSearch(q) {
    const box = this.$body.querySelector(".nm-results");
    if (!box) return;
    const res = q.trim().length >= 2 ? this.search?.(q) || [] : [];
    box.innerHTML = res.length ? res.map(ap => `<button class="nm-res" data-act="pickAirport" data-arg="${esc(ap.icao)}" role="option">
        <span class="nm-res-code">${esc(ap.iata || ap.icao)}</span><span class="nm-res-t"><b>${esc(ap.city || ap.name)}</b><small>${esc(ap.name)}${ap.country ? ` · ${esc(ap.country)}` : ""}</small></span></button>`).join("")
      : q.trim().length >= 2 ? `<div class="nm-res none">No airport or city matches “${esc(q)}”</div>` : "";
  }

  setControls(s) {
    if (this.view !== "list") return;
    this.$body.querySelectorAll('[data-act="radius"]').forEach(b => b.classList.toggle("on", +b.dataset.arg === s.radiusKm));
    for (const k of ["airborne", "rings", "alerts"]) {
      const b = this.$body.querySelector(`[data-act="${k}"]`);
      b.setAttribute("aria-pressed", String(!!s[k]));
    }
  }

  // ---------------------------------------------------------------- list update (1 Hz)
  update(rows, info) {
    if (this.view !== "list") return;
    const B = this.$body;
    B.querySelector("#nm-count").textContent = rows.length >= 60 ? "60+" : String(rows.length);
    B.querySelector("#nm-count-l").textContent = `${rows.length === 1 ? "flight" : "flights"} within ${info.radiusKm} km`;
    B.querySelector("#nm-src").textContent = info.mode === "sim" ? "SIM" : "LIVE";
    B.querySelector("#nm-src").classList.toggle("sim", info.mode === "sim");
    B.querySelector(".nm-away").hidden = !info.away;
    const empty = B.querySelector(".nm-empty");
    empty.hidden = rows.length > 0;
    if (!rows.length) {
      empty.innerHTML = `<b>No aircraft within ${info.radiusKm} km right now.</b><span>${info.mode === "live"
        ? info.away ? "Fly the camera back to your area so live traffic there loads." : "Live traffic around the view is still loading — or the sky is quiet. Try a larger radius."
        : "Simulated traffic flies between airports — try a larger radius."}</span>`;
    }
    const seen = new Set();
    let i = 0;
    for (const r of rows) {
      seen.add(r.id);
      let o = this.rows.get(r.id);
      if (!o) { o = this.makeRow(r.id); this.rows.set(r.id, o); }
      this.fillRow(o, r, info);
      if (!this.hover) {
        const at = this.$list.children[i];
        if (at !== o.el) this.$list.insertBefore(o.el, at || null);
      } else if (!o.el.isConnected) this.$list.appendChild(o.el);
      i++;
    }
    for (const [id, o] of this.rows) if (!seen.has(id)) { o.el.remove(); this.rows.delete(id); }
  }

  makeRow(id) {
    const el = document.createElement("button");
    el.className = "nm-row"; el.dataset.id = id; el.setAttribute("role", "listitem");
    el.innerHTML = `<span class="nm-brg">${ICON.arrow}</span>
      <span class="nm-main"><span class="l1"><b class="cs"></b><span class="ty"></span></span><span class="l2"></span></span>
      <span class="nm-side"><span class="l1"></span><span class="l2"><i class="vs"></i><span class="alt"></span></span></span>
      <span class="nm-badge" hidden></span>`;
    const q = s => el.querySelector(s);
    return { el, brg: q(".nm-brg svg"), cs: q(".cs"), ty: q(".ty"), l2: q(".nm-main .l2"), dist: q(".nm-side .l1"), vs: q(".vs"), alt: q(".alt"), badge: q(".nm-badge"), k: {} };
  }

  fillRow(o, r, info) {
    const set = (key, el, v, html) => { if (o.k[key] !== v) { o.k[key] = v; if (html) el.innerHTML = v; else el.textContent = v; } };
    const brg = Math.round(r.brg);
    if (o.k.brg !== brg) { o.k.brg = brg; o.brg.style.transform = `rotate(${brg}deg)`; }
    set("cs", o.cs, r.cs);
    set("ty", o.ty, r.type);
    o.ty.title = r.typeName;
    set("l2", o.l2, [r.al, r.route].filter(Boolean).join(" · ") || (r.call && r.call !== r.cs ? r.call : "—"));
    set("dist", o.dist, `${fmtDist(r.d)} ${r.dir}`);
    set("alt", o.alt, r.gnd ? "GND" : `${fmtAlt(r)} · ${Math.round(r.kt)} kt`);
    const vs = r.gnd ? "gnd" : r.vs > VS_UP ? "up" : r.vs < VS_DN ? "dn" : "lvl";
    if (o.k.vsc !== vs) {
      o.k.vsc = vs; o.vs.className = `vs ${vs}`;
      o.vs.innerHTML = vs === "up" ? "▲" : vs === "dn" ? "▼" : vs === "lvl" ? "–" : "";
    }
    o.vs.title = vs === "gnd" ? "" : `${r.vs >= 0 ? "+" : ""}${Math.round(r.vs / 0.00508 / 50) * 50} ft/min`;
    let badge = "", cls = "";
    if (r.overhead) { badge = "OVERHEAD NOW"; cls = "hot"; }
    else if (!r.gnd && r.tCpa > 0 && r.cpa < Math.max(8000, info.radiusKm * 300)) {
      badge = r.cpa <= OVERHEAD_M ? `Overhead in ${fmtDur(r.tCpa)}` : `Closest ${fmtDist(r.cpa)} ${r.cpaDir || ""} in ${fmtDur(r.tCpa)}`;
      cls = r.cpa <= OVERHEAD_M ? "soon" : "";
    }
    if (o.k.badge !== badge || o.k.bcls !== cls) {
      o.k.badge = badge; o.k.bcls = cls;
      o.badge.hidden = !badge; o.badge.textContent = badge; o.badge.className = `nm-badge ${cls}`;
    }
    o.el.classList.toggle("sel", info.selected === r.id);
    o.el.classList.toggle("hot", r.overhead);
    o.el.setAttribute("aria-label", `${r.cs} ${r.type}, ${fmtDist(r.d)} ${r.dir}, ${fmtAlt(r)}${badge ? `, ${badge}` : ""}`);
  }
}
