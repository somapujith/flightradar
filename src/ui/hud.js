// Heads-up display: top bar, flight card, airport panel, controls, legend, toasts.
import { ALT_LEGEND } from "../render/aircraftLayer.js";
import { FlightCard } from "./flightCard.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const fmtTime = (ts, tz) => {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz || undefined });
};
const fmtUtc = ts => (ts ? new Date(ts * 1000).toISOString().slice(11, 16) + "Z" : "—");
const pad2 = n => String(n).padStart(2, "0");
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

const svg = (d, cls = "i") => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
export const ICONS = {
  mark: `<svg class="mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><circle cx="12" cy="12" r="5" opacity=".5"/><path d="M12 12L19 5.5" stroke-linecap="round"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>`,
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>', "i sm"),
  help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.8"/><circle cx="12" cy="17" r=".6" fill="currentColor"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  orbit: svg('<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v4.5h-4.5"/><circle cx="12" cy="12" r="2"/>'),
  tower: svg('<path d="M9 21h6M10.5 21l.8-9h1.4l.8 9M7.5 8h9l-1.4 4H8.9z"/><path d="M12 8V5M9.6 3.6a3.4 3.4 0 0 1 4.8 0"/>'),
  layers: svg('<path d="M12 4l8.5 4.5L12 13 3.5 8.5z"/><path d="M3.5 12.5L12 17l8.5-4.5"/><path d="M3.5 16.5L12 21l8.5-4.5"/>', "i sm"),
  plane: svg('<path d="M10.5 3.5c0-.8.7-1.5 1.5-1.5s1.5.7 1.5 1.5V9l7 4.5v2l-7-2.2v4.4l2 1.6v1.7L12 20l-3.5 1v-1.7l2-1.6v-4.4l-7 2.2v-2l7-4.5z"/>', "i sm"),
  pin: svg('<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>', "i sm"),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>', "i sm"),
  moon: svg('<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>', "i sm"),
  dusk: svg('<path d="M4 18h16M7 14.5a5 5 0 0 1 10 0"/><path d="M12 5v3M5.6 8.6l1.6 1.6M18.4 8.6l-1.6 1.6"/>', "i sm"),
};

export const QUICK_AIRPORTS = ["KJFK", "KLAX", "KATL", "KSFO", "KORD", "EGLL", "LFPG", "EDDF", "EHAM", "LEMD", "OMDB", "OTHH", "LTFM", "VIDP", "VABB", "WSSS", "VHHH", "RJTT", "RKSI", "YSSY", "CYYZ", "SBGR", "FAOR", "ZBAA"];

const CAM_LABEL = {
  free: "",
  follow: "FOLLOW · drag to orbit · Esc to release",
  chase: "CHASE CAM · Esc to release",
  cockpit: "COCKPIT · drag to look · wheel to zoom · Esc",
  tower: "TOWER VIEW · drag to look · wheel zoom · Esc",
  orbit: "CINEMATIC ORBIT · wheel zoom · click to stop",
};

export class HUD {
  constructor(h) {
    this.h = h;
    this.root = document.getElementById("hud");
    this.root.innerHTML = TEMPLATE;
    this.flightEl = $("#flight");
    this.airportEl = $("#airport");
    this.boardTab = "arr";
    this.cameraMode = "free";
    this.cache = {};
    this.toasts = new Map();
    this.bindTop();
    this.bindControls();
    this.bindTips();
    this.renderLegend();
  }

  /** Screen space (px) covered by the side panels, for camera framing. */
  insets() {
    const r = el => (el && !el.hidden ? el.getBoundingClientRect() : null);
    const f = r(this.flightEl), a = r(this.airportEl);
    return { insetLeft: f ? f.right + 12 : 0, insetRight: a ? window.innerWidth - a.left + 12 : 0 };
  }

  bindTop() {
    const input = $("#search"), results = $("#results");
    let res = [], active = 0;
    const paint = () => results.querySelectorAll(".res").forEach((b, i) => b.classList.toggle("on", i === active));
    const run = i => { const r = res[i]; if (!r) return; results.hidden = true; input.value = ""; input.blur(); r.go(); };
    input.addEventListener("input", () => {
      res = this.h.search(input.value) || [];
      active = 0;
      results.innerHTML = res.map((r, i) => `<button class="res" data-i="${i}" role="option"><span class="rico ${r.kind}">${r.kind === "airport" ? ICONS.pin : ICONS.plane}</span><span class="rtxt"><b>${esc(r.title)}</b><small>${esc(r.sub)}</small></span><span class="tag ${r.kind}">${r.kind === "airport" ? "AIRPORT" : "FLIGHT"}</span></button>`).join("")
        || (input.value.trim().length >= 2 ? `<div class="res none">No matching flights or airports</div>` : "");
      results.hidden = !results.innerHTML;
      paint();
    });
    results.addEventListener("click", e => { const b = e.target.closest(".res[data-i]"); if (b) run(+b.dataset.i); });
    input.addEventListener("keydown", e => {
      if (e.key === "Enter") run(active);
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (res.length) { active = (active + (e.key === "ArrowDown" ? 1 : -1) + res.length) % res.length; paint(); }
      } else if (e.key === "Escape") { input.blur(); results.hidden = true; }
    });
    document.addEventListener("pointerdown", e => { if (!e.target.closest(".searchbox")) results.hidden = true; });
    const chips = $("#quick .qchips");
    chips.innerHTML = QUICK_AIRPORTS.map(c => `<button data-ap="${c}" aria-label="Fly to ${c}">${c}</button>`).join("");
    chips.addEventListener("wheel", e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); chips.scrollLeft += e.deltaY; } }, { passive: false });
    $("#quick").addEventListener("click", e => { const b = e.target.closest("[data-ap]"); if (b) this.h.goAirport(b.dataset.ap); });
  }

  bindTips() {
    const tip = document.createElement("div");
    tip.id = "tip"; tip.setAttribute("role", "tooltip");
    document.body.appendChild(tip);
    let cur = null, saved = null, timer = 0;
    const target = e => e.target.closest?.("#addon-dock button, #hud [data-tip]");
    const hide = () => {
      clearTimeout(timer);
      if (cur && saved != null && !cur.getAttribute("title")) cur.setAttribute("title", saved);
      cur = null; saved = null; tip.classList.remove("show");
    };
    document.addEventListener("pointerover", e => {
      const el = target(e);
      if (el === cur) return;
      hide();
      if (!el) return;
      const text = el.dataset.tip || el.getAttribute("title") || el.getAttribute("aria-label") || "";
      if (!text) return;
      cur = el;
      if (el.hasAttribute("title")) { saved = el.getAttribute("title"); el.removeAttribute("title"); }
      // "Name (K)" -> name + key cap
      const m = text.match(/^(.*?)\s*\(([A-Z?/]|Esc)\)\s*$/);
      tip.innerHTML = m ? `${esc(m[1])}<kbd>${esc(m[2])}</kbd>` : esc(text);
      timer = setTimeout(() => {
        if (cur !== el || !el.isConnected) return;
        const r = el.getBoundingClientRect(), dock = !!el.closest("#addon-dock");
        tip.classList.toggle("below", !dock);
        const w = tip.offsetWidth, h = tip.offsetHeight;
        let x = dock ? r.left - w - 12 : r.left + r.width / 2 - w / 2, y = dock ? r.top + r.height / 2 - h / 2 : r.bottom + 8;
        x = Math.max(8, Math.min(innerWidth - w - 8, x)); y = Math.max(8, Math.min(innerHeight - h - 8, y));
        tip.style.left = `${x}px`; tip.style.top = `${y}px`;
        tip.classList.add("show");
      }, 280);
    });
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("pointerout", e => { if (cur && !cur.contains(e.relatedTarget)) hide(); });
  }

  bindControls() {
    const toggle = (id, key) => { const el = $(id); el.addEventListener("change", () => this.h.toggle(key, el.checked)); };
    toggle("#t-labels", "labels");
    toggle("#t-shadows", "shadows");
    $("#t-style").addEventListener("change", e => this.h.mapStyle(e.target.value));
    const slider = $("#t-time"), tl = $("#t-time-label");
    slider.addEventListener("input", () => {
      const v = +slider.value;
      tl.textContent = v === 0 ? "Live" : `${v > 0 ? "+" : ""}${v}h`;
      $("#t-now").disabled = v === 0;
      this.h.timeOffset(v);
    });
    $("#t-night").addEventListener("click", () => { const v = this.h.nightPreset(); slider.value = v; slider.dispatchEvent(new Event("input")); });
    $("#t-now").addEventListener("click", () => { slider.value = 0; slider.dispatchEvent(new Event("input")); });
    $("#t-now").disabled = true;
    const controls = $("#controls");
    const syncExp = () => $("#panel-toggle").setAttribute("aria-expanded", String(!controls.classList.contains("collapsed")));
    if (store.get("hud.controls") === "open") controls.classList.remove("collapsed");
    syncExp();
    $("#panel-toggle").addEventListener("click", () => {
      controls.classList.toggle("collapsed");
      syncExp();
      store.set("hud.controls", controls.classList.contains("collapsed") ? "closed" : "open");
    });
    const typing = t => t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || ""));
    document.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || typing(e.target) || typing(document.activeElement)) return;
      const k = (e.key || "").toLowerCase();
      if (k === "escape") { if (!$("#help").hidden) $("#help").hidden = true; else this.h.escape(); }
      else if (k === "f") this.h.camera("follow");
      else if (k === "c") this.h.camera("chase");
      else if (k === "v") this.h.camera("cockpit");
      else if (k === "t") this.h.camera("tower");
      else if (k === "o") this.h.camera("orbit");
      else if (k === "l") { const el = $("#t-labels"); el.checked = !el.checked; el.dispatchEvent(new Event("change")); }
      else if (k === "n") $("#t-night").click();
      else if (k === "/") { e.preventDefault(); $("#search").focus(); }
      else if (k === "?") $("#help").hidden = !$("#help").hidden;
    });
    $("#help-btn").addEventListener("click", () => ($("#help").hidden = !$("#help").hidden));
    // click anywhere closes, except on a link (credits) so it can open
    $("#help").addEventListener("click", e => { if (!e.target.closest("a")) $("#help").hidden = true; });
  }

  setControls(s) {
    $("#t-labels").checked = s.labels; $("#t-shadows").checked = s.shadows;
  }

  renderLegend() {
    const stops = ALT_LEGEND.map(([ft, c]) => `rgb(${c.map(v => Math.round(v * 255)).join(",")}) ${(ft / 42000) * 100}%`).join(",");
    $("#legend").innerHTML = `<div class="bar" style="background:linear-gradient(90deg,${stops})"></div><div class="ticks"><span>0</span><span>10k</span><span>20k</span><span>30k</span><span>40k ft</span></div>`;
  }

  /** Live-only app: there is no traffic-source switch any more (kept for callers). */
  setMode() {}

  /** Non-blocking feed state pill ("Connecting to live feeds…" etc.); null hides it. */
  setFeedState(msg) { this.feedMsg = msg || null; }

  setStatus(s) {
    const pills = [];
    if (this.feedMsg) {
      const off = !s.connected;
      pills.push(`<span class="src ${off ? "bad" : "warn"} feed" role="status" title="${esc(off ? `${this.feedMsg} The radar server is not reachable; reconnecting automatically.` : `${this.feedMsg} Connected to the radar server; the first sweep of the live sources is on its way.`)}"><i></i>${esc(this.feedMsg)}</span>`);
    }
    // skip the server's combined "adsb" alias entry and sources switched off in config (less clutter)
    if (s.connected) for (const [key, st] of sourceEntries(s.sources)) {
      if (st && (st.alias || st.state === "disabled" || st.enabled === false)) continue;
      pills.push(sourcePill(key, st));
    }
    const html = pills.join("");
    if (html !== this.cache.src) { this.cache.src = html; $("#sources").innerHTML = html; }
    const cnt = s.count.toLocaleString();
    if (cnt !== this.cache.cnt) { this.cache.cnt = cnt; $("#count").textContent = cnt; }
    const perf = `${s.models} 3D · ${s.fps} fps`;
    if (perf !== this.cache.perf) { this.cache.perf = perf; $("#perf").textContent = perf; }
  }

  setClock(now, offset, env) {
    const d = new Date(now);
    const utc = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
    let html = `${utc}<small>UTC</small>`;
    if (offset) {
      const t = new Date(now + offset * 3600e3);
      html += `<em title="Sun position shifted by ${offset > 0 ? "+" : ""}${offset} h">☀ ${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}Z</em>`;
    }
    const night = env?.night ?? 0;
    const icon = night > 0.85 ? ICONS.moon : night > 0.15 ? ICONS.dusk : ICONS.sun;
    html = `<span class="sunico" title="${night > 0.85 ? "Night" : night > 0.15 ? "Twilight" : "Day"} at the view centre (sun ${Math.round(env?.sunElev ?? 0)}°)">${icon}</span>${html}`;
    if (html !== this.cache.clock) { this.cache.clock = html; $("#clock").innerHTML = html; }
  }

  /** Toast; `key` collapses repeated messages of the same kind into one (refreshing its timer). */
  toast(msg, ms = 4200, key) {
    const k = key || msg;
    let t = this.toasts.get(k);
    if (t) { clearTimeout(t.timer); clearTimeout(t.timer2); t.el.classList.remove("out"); }
    else {
      const el = document.createElement("div");
      el.className = "toast";
      $("#toasts").appendChild(el);
      t = { el };
      this.toasts.set(k, t);
      // keep at most 3 on screen
      if (this.toasts.size > 3) { const [ok, old] = this.toasts.entries().next().value; clearTimeout(old.timer); clearTimeout(old.timer2); old.el.remove(); this.toasts.delete(ok); }
    }
    t.el.textContent = msg;
    t.timer = setTimeout(() => t.el.classList.add("out"), ms);
    t.timer2 = setTimeout(() => { t.el.remove(); if (this.toasts.get(k) === t) this.toasts.delete(k); }, ms + 500);
  }

  setLoading(text, error) {
    const el = $("#loading");
    if (!el) return;
    if (!text) { el.classList.add("done"); setTimeout(() => el.remove(), 900); return; }
    el.classList.toggle("error", !!error);
    $("#loading-text").textContent = text;
  }

  // ------------------------------------------------------------------ flight card (see flightCard.js)
  showFlight(f) {
    this.flight = f;
    this.card?.destroy();
    openPanel(this.flightEl);
    this.card = new FlightCard(this.flightEl, f, this.h, this.cameraMode);
  }

  updateFlight(s) {
    if (!this.flight || this.flightEl.hidden || !this.card) return;
    this.card.update(s);
  }

  setCameraMode(mode) {
    this.cameraMode = mode;
    this.card?.setCameraMode(mode);
    $("#cam-mode").textContent = CAM_LABEL[mode] || "";
    $("#cam-mode").hidden = mode === "free";
    this.root.classList.toggle("immersive", mode === "cockpit" || mode === "tower");
  }

  hideFlight() { this.flight = null; this.card?.destroy(); this.card = null; closePanel(this.flightEl); }

  // ------------------------------------------------------------------ airport panel
  showAirport(ap, extra = {}) {
    this.markQuick(ap);
    if (!ap) { closePanel(this.airportEl); this.ap = null; this.board = null; return; }
    this.ap = ap;
    this.board = null;
    this.cache.board = null; // fresh DOM: the next board must render even if unchanged
    openPanel(this.airportEl);
    this.airportEl.innerHTML = `
      <header>
        <div><div class="cs">${esc(ap.iata || ap.icao)} <small>${esc(ap.icao)}</small></div><div class="sub">${esc(ap.name)}</div><div class="sub dim">${esc([ap.city, ap.country].filter(Boolean).join(", "))} · elev ${Math.round(ap.elevFt).toLocaleString()} ft</div></div>
        <div class="apbtns"><button class="icon-btn" id="a-orbit" data-tip="Cinematic orbit (O)" aria-label="Cinematic orbit">${ICONS.orbit}</button><button class="icon-btn" id="a-tower" data-tip="Tower view (T)" aria-label="Tower view">${ICONS.tower}</button><button class="icon-btn" id="a-close" data-tip="Close airport (Esc)" aria-label="Close airport panel">${ICONS.close}</button></div>
      </header>
      <div class="metar" id="a-metar"><span class="dim">Weather loading…</span></div>
      <div class="rwys" id="a-rwys">${ap.runways.map(r => `<span class="rwy" title="${Math.round(r.lenM)} m × ${Math.round(r.widthM)} m${r.lighted ? " · lit" : ""}">${esc(r.le)}/${esc(r.he)} <small>${(r.lenM / 0.3048 / 1000).toFixed(1)}k ft</small></span>`).join("")}</div>
      <div class="active" id="a-active"></div>
      <div class="tabs"><button data-tab="arr" class="${this.boardTab === "arr" ? "on" : ""}">Arrivals <i id="a-n-arr"></i></button><button data-tab="dep" class="${this.boardTab === "dep" ? "on" : ""}">Departures <i id="a-n-dep"></i></button><span class="dim" id="a-board-src"></span></div>
      <div class="board" id="a-board"><div class="dim pad">Loading board…</div></div>`;
    $("#a-close").addEventListener("click", () => this.h.closeAirport());
    $("#a-orbit").addEventListener("click", () => this.h.camera("orbit"));
    $("#a-tower").addEventListener("click", () => this.h.camera("tower"));
    this.airportEl.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => {
      this.boardTab = b.dataset.tab;
      this.airportEl.querySelectorAll("[data-tab]").forEach(x => x.classList.toggle("on", x === b));
      this.renderBoard();
    }));
    $("#a-board").addEventListener("click", e => { const tr = e.target.closest("tr.click"); if (tr) this.h.select(tr.dataset.id, true); });
    if (extra.board) this.setBoard(extra.board);
  }

  markQuick(ap) {
    const code = ap && (QUICK_AIRPORTS.includes(ap.icao) ? ap.icao : "");
    this.root.querySelectorAll("#quick [data-ap]").forEach(b => b.classList.toggle("on", b.dataset.ap === code));
  }

  setMetar(m) {
    const el = $("#a-metar");
    if (!el) return;
    if (!m) { el.innerHTML = `<span class="dim">No METAR available</span>`; return; }
    const wind = m.wdir === "VRB" ? `VRB ${m.wspd} kt` : m.wspd === 0 ? "Calm" : `${String(m.wdir).padStart(3, "0")}° ${m.wspd}${m.wgst ? `G${m.wgst}` : ""} kt`;
    el.innerHTML = `<span class="cat ${esc(m.cat || "")}">${esc(m.cat || "WX")}</span>
      <span><label>Wind</label>${esc(wind)}</span><span><label>Vis</label>${esc(m.visib ?? "—")}${typeof m.visib === "number" ? " sm" : ""}</span>
      <span><label>Temp</label>${esc(m.temp ?? "—")}°C</span><span><label>QNH</label>${m.altim ? Math.round(m.altim) : "—"} hPa</span>
      <div class="raw">${esc(m.raw || "")}</div>`;
  }

  setActive(text) { const el = $("#a-active"); if (el) el.innerHTML = text ? `<label>Active runways</label> ${esc(text)}` : ""; }

  setBoard(board) { this.board = board; this.renderBoard(); }
  renderBoard() {
    const el = $("#a-board");
    if (!el || !this.board) return;
    const b = this.board;
    const rows = this.boardTab === "arr" ? b.arrivals : b.departures;
    $("#a-board-src").textContent = b.source || "";
    $("#a-n-arr").textContent = b.arrivals?.length || "";
    $("#a-n-dep").textContent = b.departures?.length || "";
    if (!rows?.length) {
      el.innerHTML = `<div class="dim pad">No ${this.boardTab === "arr" ? "arrivals" : "departures"} listed${b.source && /nearby/i.test(b.source) ? " near the airport right now" : ""}</div>`;
      return;
    }
    const html = `<table><tbody>${rows.slice(0, 30).map(r => `
      <tr data-id="${esc(r.id || "")}" class="${r.id ? "click" : ""}"${r.id ? ` title="Select & follow"` : ""}><td class="t">${esc(r.time)}</td><td class="f"><b>${esc(r.flight)}</b><small>${esc(r.airline || r.type || "")}</small></td>
      <td class="o"><b>${esc(r.other)}</b><small>${esc(r.otherName || "")}</small></td><td class="s ${esc(r.color || "")}">${esc(r.status)}</td></tr>`).join("")}</tbody></table>`;
    if (html !== this.cache.board) { this.cache.board = html; el.innerHTML = html; }
  }
}

export { fmtTime, fmtUtc, esc };

/** show a side panel (cancels a running close animation) */
function openPanel(el) {
  clearTimeout(el._closeT);
  el.classList.remove("closing");
  el.hidden = false;
}
/** hide a side panel after a short slide-out */
function closePanel(el) {
  if (el.hidden) return;
  clearTimeout(el._closeT);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) { el.hidden = true; return; }
  el.classList.add("closing");
  el._closeT = setTimeout(() => { el.classList.remove("closing"); el.hidden = true; }, 180);
}

// ------------------------------------------------------------------ source status pills
// status.sources from the server: { key: { name, ok, lastErr, mode, lastOk, ... } } (or an array of
// such entries). One pill per traffic source: green ok, amber degraded / quota-limited / stale,
// red failing, grey disabled. Non-traffic entries (weather) are not shown here.
const NON_TRAFFIC = new Set(["weather", "owm", "metar"]);
function sourceEntries(src) {
  if (!src) return [];
  const list = Array.isArray(src) ? src.map((st, i) => [st?.id || st?.key || st?.name || String(i), st]) : Object.entries(src);
  return list.filter(([k, st]) => st && typeof st === "object" && !NON_TRAFFIC.has(String(k).toLowerCase()) && st.kind !== "weather");
}
const fmtWait = ms => {
  const m = Math.max(1, Math.round(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${pad2(m % 60)}m` : `${m} min`;
};
function sourcePill(key, st) {
  const name = st.name || key;
  const err = String(st.lastErr || ""), mode = String(st.mode || st.state || "");
  const text = `${err} ${mode}`;
  const disabled = st.enabled === false || st.disabled === true || /^(off|disabled)$/i.test(mode) || /\bdisabled\b|not configured/i.test(err);
  // quota / rate limit (e.g. adsb.lol: ~500 requests/day per IP, then HTTP 429) is expected, not a failure
  const resumeAt = st.resumeAt || st.retryAt || st.quota?.resetAt || st.quota?.resumeAt || 0;
  const quota = !disabled && (st.quotaExhausted || st.quota?.exhausted || st.degraded || /quota|429|rate.?limit|too many requests|degraded/i.test(text));
  const age = st.lastOk ? Math.round((Date.now() - st.lastOk) / 1000) : null;
  let cls, detail;
  if (disabled) { cls = "off"; detail = err || mode || "disabled on the server"; }
  else if (quota) {
    cls = "warn";
    const left = resumeAt ? resumeAt - Date.now() : 0;
    detail = /quota|429/i.test(text) ? "daily quota exhausted" : /rate.?limit|too many/i.test(text) ? "rate-limited" : (err || mode || "degraded");
    if (left > 0) detail += `, resumes in ${fmtWait(left)}`;
    else detail += ", resumes automatically";
    if (st.ok) detail += " (partial data)";
  } else if (st.ok) { cls = "ok"; detail = [mode && mode !== "ok" ? mode : "", age != null ? `updated ${age < 10 ? "just now" : `${Math.round(age / 10) * 10}s ago`}` : ""].filter(Boolean).join(" · ") || "connected"; }
  else { cls = age != null && age < 120 ? "warn" : "bad"; detail = err || (age != null ? `no data for ${age}s` : "waiting for first data"); }
  return `<span class="src ${cls}" title="${esc(`${name} — ${detail}`)}"><i></i>${esc(name)}</span>`;
}

// Add-ons mount their dock buttons whenever they finish loading, so DOM order varies between
// loads. Impose a stable visual order with CSS `order`, keyed on each add-on's own button
// class / id / data attribute (direct child, or a wrapper that contains it). Unknown buttons go last.
const DOCK_ORDER = [
  [".wx-dock"],                                   // weather
  [".aud-wrap", ".aud-btn"],                      // sound
  [".ill-btn"],                                   // illustrated mode
  [".dio-btn"],                                   // diorama
  [".gfx-btn"],                                   // ground ops
  ["#citylife-toggle"],                           // city life
  [".rsc-dockbtn"],                               // radar scope
  [".trx-toggle"],                                // traffic explorer
  [".atc-dockbtn"],                               // ATC radio
  ['[data-tour="tour"]'],                         // cinematic tour
  ['[data-tour="spot"]'],                         // spotter mode
  ['[data-tour="shot"]'],                         // screenshot
  [".cl-toggle"],                                 // spotter logbook
];
const DOCK_ORDER_CSS = "#addon-dock > * { order: 90; }\n" + DOCK_ORDER.map((sels, i) =>
  sels.flatMap(s => [`#addon-dock > ${s}`, `#addon-dock > :has(> ${s})`]).join(", ") + ` { order: ${i + 1}; }`).join("\n");

const TEMPLATE = `
<div id="loading"><div class="logo"><span class="sweep"></span><span class="ring"></span><span class="ring r2"></span><span class="dot"></span></div><div class="brand">AERO<b>SCOPE</b>&nbsp;3D</div><div class="bar" aria-hidden="true"></div><div id="loading-text" role="status">Initialising globe…</div></div>
<div id="topbar">
  <div class="brand">${ICONS.mark}<div>AERO<b>SCOPE</b></div><span>3D</span></div>
  <div class="searchbox">${ICONS.search}<input id="search" placeholder="Search flight, callsign, registration or airport" autocomplete="off" spellcheck="false" aria-label="Search flights and airports" aria-controls="results"><kbd class="slash">/</kbd><div id="results" role="listbox" hidden></div></div>
  <span class="tb-sep"></span>
  <div class="stat"><b id="count">0</b><small id="count-label">aircraft live</small></div>
  <div id="sources"></div>
  <div class="clock" id="clock"></div>
  <button id="help-btn" class="icon-btn" data-tip="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts and credits">${ICONS.help}</button>
</div>
<div id="cam-mode" hidden></div>
<div id="left-col" class="col">
  <aside id="flight" class="panel" hidden></aside>
  <div class="spacer"></div>
  <div id="controls" class="panel small collapsed">
    <button id="panel-toggle" class="ghost" aria-expanded="false" aria-controls="controls-body">${ICONS.layers}<span>Layers &amp; time</span><i class="chev"></i></button>
    <div class="body" id="controls-body">
      <label class="row"><input type="checkbox" id="t-labels" checked> Flight labels <kbd>L</kbd></label>
      <label class="row"><input type="checkbox" id="t-shadows" checked> Sun shadows</label>
      <label class="row">Map <select id="t-style"><option value="satellite">Satellite</option><option value="dark">Dark radar</option></select></label>
      <div class="row time"><span>Sun</span><input type="range" id="t-time" min="-12" max="12" step="0.5" value="0"><b id="t-time-label">Live</b></div>
      <div class="row btns"><button id="t-night">Night preview <kbd>N</kbd></button><button id="t-now">Real time</button></div>
    </div>
  </div>
</div>
<div id="right-col" class="col">
  <div id="weather-slot"></div>
  <aside id="airport" class="panel right" hidden></aside>
</div>
<div id="addon-dock"></div>
<style id="addon-dock-order">${DOCK_ORDER_CSS}</style>
<nav id="quick" aria-label="Quick airports"><span class="qlabel">${ICONS.pin}Airports</span><div class="qchips"></div></nav>
<div id="legend"></div>
<div id="perf"></div>
<div id="toasts"></div>
<div id="help" hidden><div class="card" role="dialog" aria-modal="true" aria-labelledby="help-title">
  <button class="icon-btn hx" aria-label="Close help">${ICONS.close}</button>
  <h3 id="help-title">Controls</h3>
  <h4>Mouse</h4>
  <p><kbd>Click</kbd> aircraft / airport to inspect · <kbd>Left-drag</kbd> rotate · <kbd>Right-drag</kbd> / <kbd>Wheel</kbd> zoom · <kbd>Middle-drag</kbd> / <kbd>Ctrl</kbd>+drag tilt</p>
  <h4>Camera</h4>
  <p><kbd>F</kbd> follow · <kbd>C</kbd> chase · <kbd>V</kbd> cockpit · <kbd>T</kbd> tower view · <kbd>O</kbd> cinematic orbit · <kbd>Esc</kbd> release camera / deselect / close</p>
  <h4>View</h4>
  <p><kbd>/</kbd> search · <kbd>L</kbd> flight labels · <kbd>N</kbd> night preview · <kbd>W</kbd> weather widget · <kbd>Y</kbd> illustrated (ink-outline) mode · <kbd>?</kbd> this help</p>
  <h4>Panels &amp; add-ons</h4>
  <p><kbd>A</kbd> ATC radio · <kbd>B</kbd> traffic explorer · <kbd>D</kbd> diorama · <kbd>G</kbd> ground ops · <kbd>I</kbd> spotter logbook · <kbd>M</kbd> sound on / off · radar scope from its dock button</p>
  <h4>Tour &amp; spotting</h4>
  <p><kbd>K</kbd> cinematic tour · <kbd>J</kbd> runway spotter mode · <kbd>P</kbd> screenshot</p>
  <p>While a tour / spotter runs: <kbd>X</kbd> letterbox · <kbd>→</kbd> next moment / spot · <kbd>←</kbd> previous spot · <kbd>R</kbd> other runway (spotter) · <kbd>Esc</kbd> stop · any click / drag / wheel takes the camera back</p>
  <h4>Data &amp; credits</h4>
  <p class="dim">Flights: FlightRadar24 via FlightRadarAPI (unofficial; primary, global) merged with community ADS-B feeds (adsb.lol, adsb.fi, airplanes.live; high-rate near your view). Live traffic only: the top-bar pills show each source's state (amber = rate-limited or daily quota used up; it resumes automatically). Airports: OurAirports + OpenStreetMap. Imagery &amp; maps: Esri, CARTO, NASA GIBS. Weather: Open-Meteo, OpenWeatherMap, RainViewer. Lighting follows FAA/ICAO layouts (ALSF-2 / MALSR, PAPI, TDZ, centreline, edge, taxiway, stop bars). Full list &amp; licences: <a href="https://github.com/somapujith/flightradar/blob/main/ATTRIBUTION.md" target="_blank" rel="noopener noreferrer">ATTRIBUTION.md</a></p>
</div></div>`;
