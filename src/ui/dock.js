// Compact right-side dock: keeps My location / Sound / Weather + a "More" (⋯) button in #addon-dock
// and re-parents every other add-on button into a labelled popover. The add-ons stay untouched:
// a MutationObserver adopts their buttons as they mount (and again whenever an add-on's re-mount
// loop puts one back into the dock); a row click calls the original button's click().
// Auto modes: Diorama, Ground ops and City life switch on when the camera arrives near a loaded
// airport and off when it leaves (hysteresis, sampled at 2 Hz). A manual toggle (More menu or
// the add-on's own key) overrides auto until the camera arrives at a different airport.
import { Cartesian3 } from "cesium";

const KEEP = [
  { sel: "#nm-dock-btn", order: 1 },          // my location / flights near me
  { sel: ".aud-wrap", order: 2 },             // sound (wrapper holds the volume pop-out)
  { sel: ".aud-btn", order: 2 },
  { sel: ".wx-dock", order: 3 },              // weather: always live, the button only opens details
];

// rows of the More popover, in display order. `auto`: driven by the airport proximity engine;
// `action`: one-shot (no on/off state); `stay`: keep the popover open after activating.
const ITEMS = [
  { id: "dio", sel: ".dio-btn", name: "Diorama", key: "D", group: "auto", stay: true },
  { id: "gfx", sel: ".gfx-btn", name: "Ground ops", key: "G", group: "auto", stay: true },
  { id: "city", sel: "#citylife-toggle", name: "City life", group: "auto", stay: true },
  { id: "ill", sel: ".ill-btn", name: "Illustrated", key: "Y", group: "view", stay: true },
  { id: "rsc", sel: ".rsc-dockbtn", name: "Radar scope", group: "tools" },
  { id: "trx", sel: ".trx-toggle", name: "Traffic explorer", key: "B", group: "tools" },
  { id: "atc", sel: ".atc-dockbtn", name: "ATC radio", key: "A", group: "tools" },
  { id: "cl", sel: ".cl-toggle", name: "Spotter logbook", key: "I", group: "tools" },
  { id: "tour", sel: '[data-tour="tour"]', name: "Cinematic tour", key: "K", group: "tools" },
  { id: "spot", sel: '[data-tour="spot"]', name: "Spotter mode", key: "J", group: "tools" },
  { id: "shot", sel: '[data-tour="shot"]', name: "Screenshot", key: "P", group: "tools", action: true },
];
const GROUPS = [
  { id: "auto", title: "Auto at airports" },
  { id: "view", title: "View" },
  { id: "tools", title: "Tools" },
];

// proximity thresholds (m). Diorama frames the airport from a high tabletop camera, so while it
// is on the "near" envelope is taller.
const ENTER_H = 12000, ENTER_D = 15000, EXIT_H = 18000, EXIT_D = 22000;
const DIO_H = 45000, DIO_EXIT_D = 30000;
const TICK_MS = 500; // 2 Hz

const MORE_ICON = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="5.5" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="18.5" cy="12" r="1.7" fill="currentColor"/></svg>`;

const D2R = Math.PI / 180;
const dist = (la1, lo1, la2, lo2) => {
  const p1 = la1 * D2R, p2 = la2 * D2R;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * D2R / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
};
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

class Dock {
  constructor() {
    this.dock = null;
    this.rows = new Map();      // adopted element -> row
    this.items = new Map();     // item id -> row (configured items)
    this.open = false;
    this.refreshQueued = false;
    // auto engine state
    this.near = false;
    this.ap = null;             // airport the camera is currently "at"
    this.dioArmed = false;
    this.modes = {
      dio: { manual: undefined, manualAt: null, expected: undefined },
      gfx: { manual: undefined, manualAt: null, expected: undefined },
      city: { manual: undefined, manualAt: null, expected: undefined },
    };
    this.buildPopover();
    this.bindZoomOut();
    this.attach();
    setInterval(() => { this.attach(); this.tick(); }, TICK_MS);
    addEventListener("resize", () => { if (this.open) this.place(); });
  }

  // ---------------------------------------------------------------- dock + popover DOM
  attach() {
    const dock = document.getElementById("addon-dock");
    if (!dock || dock === this.dock) return;
    this.dock = dock;
    this.mo?.disconnect();
    if (!this.more) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dk-more";
      b.title = "More tools";
      b.setAttribute("aria-label", "More tools");
      b.setAttribute("aria-haspopup", "menu");
      b.setAttribute("aria-expanded", "false");
      b.setAttribute("aria-controls", "dock-more");
      b.innerHTML = MORE_ICON;
      b.style.order = "4";
      b.addEventListener("click", e => { e.stopPropagation(); this.toggle(!this.open, e.detail === 0); });
      b.addEventListener("keydown", e => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); this.toggle(true, true, e.key === "ArrowUp" ? -1 : 0); }
      });
      this.more = b;
    }
    dock.appendChild(this.more);
    (document.getElementById("hud") || document.body).appendChild(this.pop);
    this.mo = new MutationObserver(() => this.sweep());
    this.mo.observe(dock, { childList: true });
    this.sweep();
  }

  /** adopts every secondary dock child into the popover; keeps the primary ones in a fixed order */
  sweep() {
    const dock = this.dock;
    if (!dock) return;
    let changed = false;
    for (const el of [...dock.children]) {
      if (el === this.more) continue;
      if (el.tagName === "STYLE" || el.tagName === "SCRIPT") continue;
      const keep = KEEP.find(k => el.matches(k.sel) || el.querySelector(`:scope > ${k.sel}`));
      if (keep) { if (el.style.order !== String(keep.order)) el.style.order = String(keep.order); continue; }
      this.adopt(el);
      changed = true;
    }
    if (changed) this.queueRefresh();
  }

  adopt(el) {
    let row = this.rows.get(el);
    if (!row) {
      const item = ITEMS.find(it => el.matches(it.sel) || el.querySelector(it.sel)) || this.genericItem(el);
      row = this.makeRow(item, el);
      this.rows.set(el, row);
      if (item.id) this.items.set(item.id, row);
    }
    row.dk.slot.appendChild(el);   // moves it out of the dock (also after an add-on re-mounts it)
    const list = this.lists[row.dk.item.group] || this.lists.tools;
    if (row.parentElement !== list) this.insertSorted(list, row);
  }

  genericItem(el) {
    const btn = el.matches("button") ? el : el.querySelector("button") || el;
    const raw = btn.dataset?.tip || btn.getAttribute("aria-label") || btn.getAttribute("title") || "Tool";
    const m = raw.match(/^(.*?)\s*\(([A-Z?/])\)\s*$/);
    let name = (m ? m[1] : raw).split(/\s[—–-]\s|:/)[0].trim();
    if (name.length > 22) name = name.slice(0, 21) + "…";
    return { id: null, name, key: m?.[2], group: "tools" };
  }

  insertSorted(list, row) {
    const rank = r => { const i = ITEMS.indexOf(r.dk.item); return i < 0 ? 999 : i; };
    const mine = rank(row);
    const after = [...list.children].find(r => r.dk && rank(r) > mine);
    list.insertBefore(row, after || null);
  }

  makeRow(item, el) {
    const row = document.createElement("div");
    row.className = "dk-row";
    row.tabIndex = -1;
    row.setAttribute("role", item.action ? "menuitem" : "menuitemcheckbox");
    row.innerHTML = `<span class="dk-ic"></span><span class="dk-txt"><b>${esc(item.name)}</b>${item.group === "auto" ? `<small></small>` : ""}</span>${item.key ? `<kbd aria-hidden="true">${esc(item.key)}</kbd>` : `<span></span>`}${item.action ? `<span class="dk-go" aria-hidden="true"></span>` : `<span class="dk-sw" aria-hidden="true"></span>`}`;
    row.dk = { item, el, slot: row.firstElementChild, sub: row.querySelector("small") };
    if (item.key) row.setAttribute("aria-keyshortcuts", item.key);
    const btn = () => (el.matches("button") ? el : el.querySelector("button")) || el;
    row.dk.btn = btn;
    const activate = () => {
      const b = btn();
      if (!item.stay) this.toggle(false, false);
      // close first so a screenshot / panel opens on a clean view
      const fire = () => { b.click(); this.afterManual(item.id); this.queueRefresh(); };
      if (item.stay) fire(); else requestAnimationFrame(fire);
    };
    row.addEventListener("click", e => {
      if (e.target !== row && btn().contains(e.target) && !e.isTrusted) return; // our own synthetic click bubbling up
      e.stopPropagation();
      activate();
    });
    row.addEventListener("keydown", e => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); activate(); }
    });
    row.addEventListener("pointerenter", () => { if (this.open) row.focus({ preventScroll: true }); });
    return row;
  }

  buildPopover() {
    const pop = document.createElement("div");
    pop.id = "dock-more";
    pop.setAttribute("role", "menu");
    pop.setAttribute("aria-label", "More tools");
    pop.hidden = true;
    pop.innerHTML = GROUPS.map(g => `<div class="dk-sec" data-g="${g.id}"><div class="dk-h" aria-hidden="true"><span>${esc(g.title)}</span>${g.id === "auto" ? `<em class="dk-live"></em>` : ""}</div><div class="dk-list" role="group" aria-label="${esc(g.title)}"></div></div>`).join("");
    this.pop = pop;
    this.lists = {};
    for (const s of pop.querySelectorAll(".dk-sec")) this.lists[s.dataset.g] = s.querySelector(".dk-list");
    this.liveEl = pop.querySelector(".dk-live");
    // button state changes (class / aria-pressed) -> repaint the rows
    new MutationObserver(() => this.queueRefresh()).observe(pop, { subtree: true, attributes: true, attributeFilter: ["class", "aria-pressed", "hidden"] });
    pop.addEventListener("keydown", e => this.onMenuKey(e));
    // outside click / Esc close
    document.addEventListener("pointerdown", e => {
      if (!this.open) return;
      if (this.pop.contains(e.target) || this.more?.contains(e.target)) return;
      this.toggle(false, false);
    }, true);
    addEventListener("keydown", e => {
      if (!this.open || e.key !== "Escape") return;
      e.preventDefault(); e.stopImmediatePropagation();
      this.toggle(false, true);
    }, true);
  }

  visibleRows() { return [...this.pop.querySelectorAll(".dk-row")].filter(r => !r.hidden); }

  onMenuKey(e) {
    const rows = this.visibleRows();
    if (!rows.length) return;
    const i = rows.indexOf(document.activeElement);
    let j = null;
    if (e.key === "ArrowDown") j = i < 0 ? 0 : (i + 1) % rows.length;
    else if (e.key === "ArrowUp") j = i < 0 ? rows.length - 1 : (i - 1 + rows.length) % rows.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = rows.length - 1;
    else if (e.key === "Tab") { this.toggle(false, false); return; }
    if (j == null) return;
    e.preventDefault();
    rows[j].focus();
  }

  toggle(open, focus = false, at = 0) {
    if (open === this.open) { if (open && focus) this.focusRow(at); return; }
    this.open = open;
    this.pop.hidden = !open;
    this.more?.setAttribute("aria-expanded", String(open));
    this.more?.classList.toggle("active", open);
    document.body.classList.toggle("dk-menu-open", open);
    if (open) {
      this.refresh();
      this.place();
      this.pop.classList.remove("in");
      void this.pop.offsetWidth;
      this.pop.classList.add("in");
      if (focus) this.focusRow(at);
    } else if (focus) this.more?.focus();
    else if (this.pop.contains(document.activeElement)) document.activeElement.blur();
  }

  focusRow(at) {
    const rows = this.visibleRows();
    rows[at < 0 ? rows.length - 1 : 0]?.focus();
  }

  /** left of the dock next to the More button, never over the right column (airport panel / weather) */
  place() {
    const pop = this.pop, mb = this.more?.getBoundingClientRect(), dk = this.dock?.getBoundingClientRect();
    if (!mb || !dk) return;
    const W = innerWidth, H = innerHeight;
    const w = pop.offsetWidth, h = pop.offsetHeight;
    const top = 76, bottom = H - 12;
    const blocks = [];
    const col = document.getElementById("right-col");
    for (const el of col ? col.children : []) {
      if (el.hidden || el.classList.contains("spacer")) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) blocks.push(r);
    }
    const hit = (x, y) => blocks.some(r => x < r.right && x + w > r.left && y < r.bottom && y + h > r.top);
    const clampY = y => Math.max(top, Math.min(bottom - h, y));
    const x0 = dk.left - 10 - w;
    const yc = clampY(mb.top + mb.height - h + 6);   // bottom-aligned with the More button
    const cands = [[x0, yc]];
    if (blocks.length) {
      const lowest = Math.max(...blocks.map(r => r.bottom)), highest = Math.min(...blocks.map(r => r.top));
      cands.push([x0, lowest + 10], [x0, highest - 10 - h]);
      cands.push([Math.min(...blocks.map(r => r.left)) - 10 - w, yc]);
    }
    let pick = cands.find(([x, y]) => x >= 12 && y >= top && y + h <= bottom && !hit(x, y)) || cands[0];
    pick = [Math.max(12, Math.min(W - w - 12, pick[0])), clampY(pick[1])];
    pop.style.left = `${Math.round(pick[0])}px`;
    pop.style.top = `${Math.round(pick[1])}px`;
  }

  queueRefresh() {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    requestAnimationFrame(() => { this.refreshQueued = false; this.refresh(); });
  }

  /** repaint rows from their buttons (on/off, hidden) and the auto status line */
  refresh() {
    for (const row of this.rows.values()) {
      const { item } = row.dk;
      const b = row.dk.btn();
      const hidden = !row.dk.el.isConnected || row.dk.el.hidden || b.hidden;
      if (row.hidden !== hidden) row.hidden = hidden;
      if (!item.action) {
        const on = b.classList.contains("on") || b.classList.contains("active") || b.getAttribute("aria-pressed") === "true";
        if (row.getAttribute("aria-checked") !== String(on)) row.setAttribute("aria-checked", String(on));
        row.classList.toggle("on", on);
      }
      if (row.dk.sub) {
        const m = this.modes[item.id];
        const manual = m && m.manual !== undefined;
        const txt = manual ? "Manual until next airport" : item.id === "dio" ? "Auto · tabletop view" : "Auto near airports";
        if (row.dk.sub.textContent !== txt) row.dk.sub.textContent = txt;
        row.classList.toggle("manual", manual);
      }
    }
    for (const sec of this.pop.querySelectorAll(".dk-sec")) sec.hidden = !this.visibleRowsIn(sec);
    if (this.liveEl) {
      const t = this.near && this.ap ? `at ${this.ap.iata || this.ap.icao}` : "standby";
      if (this.liveEl.textContent !== t) this.liveEl.textContent = t;
      this.liveEl.classList.toggle("on", !!(this.near && this.ap));
    }
    const anyAuto = ["dio", "gfx", "city"].some(id => this.items.get(id)?.classList.contains("on"));
    this.more?.classList.toggle("dk-auto", anyAuto);
    // an add-on asks for attention (new logbook entry, unread radio calls): surface it on More
    this.more?.classList.toggle("dk-attn", !!this.pop.querySelector(".dk-ic .cl-dot, .dk-ic .atc-badge:not([hidden])"));
  }

  visibleRowsIn(sec) { return [...sec.querySelectorAll(".dk-row")].some(r => !r.hidden); }

  // ---------------------------------------------------------------- auto modes
  mode(id) {
    if (id === "dio") {
      const d = window.__diorama;
      return d ? { get: () => !!d.on, set: v => (v ? d.enter(this.ap || undefined) : d.exit()) } : null;
    }
    if (id === "gfx") {
      const g = window.__groundfx;
      return g?.fx ? { get: () => !!g.fx.enabled, set: v => g.setEnabled(v) } : null;
    }
    if (id === "city") {
      const c = window.__citylife;
      if (!c) return null;
      return {
        get: () => !!c.enabled,
        set: v => {
          const b = document.getElementById("citylife-toggle");
          if (b) { if (!!c.enabled !== v) b.click(); } // the button syncs its own on-state
          else c.setEnabled(v);
        },
      };
    }
    return null;
  }

  /** a row was clicked: record the user's choice right away (the tick would also notice it) */
  afterManual(id) {
    const m = this.modes[id], api = id && this.mode(id);
    if (!m || !api) return;
    const v = api.get();
    if (v !== m.expected) { m.manual = v; m.manualAt = this.near ? this.ap?.icao || null : null; m.expected = v; }
  }

  set(id, v) {
    const api = this.mode(id), m = this.modes[id];
    if (!api || !m) return;
    try { api.set(v); } catch (e) { console.warn(`[dock] auto ${id}`, e); }
    m.expected = api.get();
  }

  /** camera proximity to the nearest loaded airport -> {ap, d, h} */
  measure(R) {
    const cam = R.viewer.camera.positionCartographic;
    const lat = cam.latitude / D2R, lon = cam.longitude / D2R;
    const fp = R.ctx.apMgr?.focusPoint;
    const cands = new Set();
    for (const sc of R.ctx.apMgr?.scenes?.values?.() || []) if (sc?.ap) cands.add(sc.ap);
    if (R.state?.focusAirport) cands.add(R.state.focusAirport);
    if (window.__diorama?.on && window.__diorama.ap) cands.add(window.__diorama.ap);
    const rate = ap => {
      let d = dist(lat, lon, ap.lat, ap.lon);
      if (fp) d = Math.min(d, dist(fp.lat, fp.lon, ap.lat, ap.lon));
      return { ap, d, h: cam.height - (ap.elevM || 0) };
    };
    let best = null;
    for (const ap of cands) { const r = rate(ap); if (!best || r.d < best.d) best = r; }
    return { best, cur: this.ap ? rate(this.ap) : null };
  }

  tick() {
    const R = window.__radar;
    if (!R?.viewer || !R.ctx?.apMgr || document.hidden) { if (this.open) this.refresh(); return; }
    if (this.open) this.place();
    const camera = R.viewer.camera;
    if (camera._currentFlight) {
      // a fly-to elsewhere (search, quick airports, near me) while the diorama is on: release it now,
      // mid-flight; its zoom / pan limits would drag the camera back once the flight ends. Arriving
      // at the destination airport turns it back on there.
      const d = window.__diorama, b = d?.on && d.cur;
      if (b && Cartesian3.distance(camera.positionWC, b.centerWC) > Math.max(30000, (b.range || b.R * 5) * 2)) {
        this.set("dio", false);
        this.modes.dio.manual = undefined;
        this.leave();
        this.near = false;
        this.queueRefresh();
      }
      return; // let the camera settle first
    }
    if (R.ctx.apMgr.transit) return;

    // 1) notice user toggles made outside the menu (D / G keys, add-on UI)
    for (const id of Object.keys(this.modes)) {
      const api = this.mode(id), m = this.modes[id];
      if (!api) continue;
      const v = api.get();
      if (m.expected === undefined) { m.expected = v; continue; }
      if (v !== m.expected) { m.manual = v; m.manualAt = this.near ? this.ap?.icao || null : null; m.expected = v; }
    }

    // 2) where is the camera (hysteresis on both "near" and the airport identity)
    const dioOn = !!window.__diorama?.on;
    const { best, cur } = this.measure(R);
    const stayH = dioOn ? DIO_H : EXIT_H, stayD = dioOn ? DIO_EXIT_D : EXIT_D, enterH = dioOn ? DIO_H : ENTER_H;
    let ap = null;
    if (this.near && cur && cur.h < stayH && cur.d < stayD) ap = this.ap;
    else if (best && best.h < enterH && best.d < ENTER_D) ap = best.ap;
    const wasNear = this.near, prev = this.ap;
    this.near = !!ap;
    if (ap && ap !== prev) this.arrive(ap);
    else if (!ap && wasNear) this.leave();

    // 3) reconcile
    const drone = !!R.tour?.droneId;
    const busyCam = drone || document.body.classList.contains("tour-on") || document.body.classList.contains("spot-on");
    // the drone cam rides the selected aircraft: an auto-entered tabletop diorama would fight it
    if (drone && window.__diorama?.on && this.modes.dio.manual === undefined) { this.set("dio", false); this.dioArmed = true; }
    for (const id of ["gfx", "city"]) {
      const api = this.mode(id), m = this.modes[id];
      if (!api || m.manual !== undefined) continue;
      if (api.get() !== this.near) this.set(id, this.near);
    }
    const d = window.__diorama, dm = this.modes.dio;
    if (d && !busyCam) {
      if (this.near && this.dioArmed && dm.manual === undefined) {
        const mode = R.ctx.camCtl?.mode;
        if (!d.on && (!mode || mode === "free")) { this.set("dio", true); this.dioArmed = false; }
        else if (d.on) this.dioArmed = false;
      } else if (!this.near && d.on) {
        this.set("dio", false);           // a tabletop camera limits zoom: always release it on leaving
        dm.manual = undefined;
      }
    }
    this.queueRefresh();
  }

  /** the diorama caps zoom-out, so the camera could never "leave" by scrolling: a few wheel-outs
   *  at that limit release an auto-entered diorama (the user keeps zooming out from there) */
  bindZoomOut() {
    let hits = 0, first = 0;
    addEventListener("wheel", e => {
      const d = window.__diorama, R = window.__radar;
      if (!d?.on || !d.cur || e.deltaY <= 0 || e.target?.tagName !== "CANVAS" || !R?.viewer) return;
      if (this.modes.dio.manual === true) return; // the user asked for it: leave it to them
      const b = d.cur, cam = R.viewer.camera;
      const lim = (b.range || b.R * 5) * 1.45;
      if (Cartesian3.distance(cam.positionWC, b.centerWC) < lim) { hits = 0; return; }
      const now = performance.now();
      if (now - first > 1500) { first = now; hits = 0; }
      if (++hits < 4) return;
      hits = 0;
      this.set("dio", false);
      this.modes.dio.manual = undefined;
      this.dioArmed = false; // back on at the next arrival
      this.queueRefresh();
    }, { passive: true, capture: true });
  }

  arrive(ap) {
    this.ap = ap;
    // overrides last until the camera reaches a different airport
    for (const m of Object.values(this.modes)) {
      if (m.manual !== undefined && m.manualAt !== ap.icao) { m.manual = undefined; m.manualAt = null; }
    }
    this.dioArmed = this.modes.dio.manual === undefined;
  }

  leave() {
    this.ap = null;
    this.dioArmed = false;
  }
}

if (typeof window !== "undefined" && !window.__dock) window.__dock = new Dock();
