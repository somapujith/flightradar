// Heads-up display: top bar, flight card, airport panel, controls, legend, toasts.
import { ALT_LEGEND } from "../render/aircraftLayer.js";
import { AIRLINE_NAMES, TYPE_NAMES, CATEGORY_INFO } from "../data/aircraftTypes.js";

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
      results.innerHTML = res.map((r, i) => `<button class="res" data-i="${i}"><span class="tag ${r.kind}">${r.kind === "airport" ? "APT" : "FLT"}</span><b>${esc(r.title)}</b><small>${esc(r.sub)}</small></button>`).join("")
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
    this.root.querySelectorAll("[data-mode]").forEach(b => b.addEventListener("click", () => this.h.setMode(b.dataset.mode)));
    $("#quick").innerHTML = QUICK_AIRPORTS.map(c => `<button data-ap="${c}">${c}</button>`).join("");
    $("#quick").addEventListener("click", e => { const b = e.target.closest("[data-ap]"); if (b) this.h.goAirport(b.dataset.ap); });
  }

  bindControls() {
    const toggle = (id, key) => { const el = $(id); el.addEventListener("change", () => this.h.toggle(key, el.checked)); };
    toggle("#t-labels", "labels");
    toggle("#t-airsim", "airportSim");
    toggle("#t-shadows", "shadows");
    toggle("#t-lights", "nightLights");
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
    if (store.get("hud.controls") === "open") controls.classList.remove("collapsed");
    $("#panel-toggle").addEventListener("click", () => {
      controls.classList.toggle("collapsed");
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
    $("#t-labels").checked = s.labels; $("#t-airsim").checked = s.airportSim; $("#t-shadows").checked = s.shadows; $("#t-lights").checked = s.nightLights;
  }

  renderLegend() {
    const stops = ALT_LEGEND.map(([ft, c]) => `rgb(${c.map(v => Math.round(v * 255)).join(",")}) ${(ft / 42000) * 100}%`).join(",");
    $("#legend").innerHTML = `<div class="bar" style="background:linear-gradient(90deg,${stops})"></div><div class="ticks"><span>0</span><span>10k</span><span>20k</span><span>30k</span><span>40k ft</span></div>`;
  }

  setMode(mode) {
    this.root.querySelectorAll("[data-mode]").forEach(b => b.classList.toggle("on", b.dataset.mode === mode));
    $("#airsim-row").hidden = mode === "sim";
  }

  setStatus(s) {
    const src = (st, label) => {
      const disabled = st && !st.ok && /disabled/i.test(st.lastErr || "");
      const ok = st && st.ok, age = st?.lastOk ? Math.round((Date.now() - st.lastOk) / 10000) * 10 : null;
      const cls = !st || disabled ? "off" : ok ? "ok" : age != null && age < 120 ? "warn" : "bad";
      const title = disabled ? `${label}: disabled on the server` : st?.lastErr ? `${label}: ${st.lastErr}` : `${label}${age != null ? ` · updated ${age}s ago` : ""}`;
      return `<span class="src ${cls}" title="${esc(title)}"><i></i>${label}</span>`;
    };
    const html = s.mode === "sim"
      ? `<span class="src ok sim" title="${s.auto ? "Live data unavailable — automatic simulation fallback" : "Simulated traffic"}"><i></i>${s.auto ? "SIM · fallback" : "Simulation"}</span>`
      : s.connected ? `${src(s.sources?.fr24, "FR24")}${src(s.sources?.adsb, "adsb.lol")}` : `<span class="src bad" title="Waiting for the radar server"><i></i>offline</span>`;
    if (html !== this.cache.src) { this.cache.src = html; $("#sources").innerHTML = html; }
    const cnt = s.count.toLocaleString();
    if (cnt !== this.cache.cnt) { this.cache.cnt = cnt; $("#count").textContent = cnt; }
    const lbl = s.mode === "sim" ? "simulated aircraft" : "aircraft live";
    if (lbl !== this.cache.lbl) { this.cache.lbl = lbl; $("#count-label").textContent = lbl; }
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
    const icon = night > 0.85 ? "☾" : night > 0.15 ? "◐" : "☀";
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

  // ------------------------------------------------------------------ flight card
  showFlight(f) {
    this.flight = f;
    const m = f.meta;
    const airline = f.details?.airline || AIRLINE_NAMES[m.al] || "";
    const model = f.details?.model || TYPE_NAMES[m.type] || (m.type ? m.type : CATEGORY_INFO[f.category]?.name || "");
    const o = f.route.from, d = f.route.to;
    const img = f.details?.image;
    this.flightEl.innerHTML = `
      <header>
        <div><div class="cs">${esc(m.cs || m.fl || m.reg || f.id.toUpperCase())}${f.kind === "sim" ? `<span class="badge">SIM</span>` : `<span class="badge live">LIVE</span>`}</div>
        <div class="sub">${esc([m.fl && m.fl !== m.cs ? m.fl : "", airline].filter(Boolean).join(" · ") || (f.kind === "sim" ? "Simulated flight" : "Unknown operator"))}</div></div>
        <button class="x" id="f-close" title="Close (Esc)">✕</button>
      </header>
      ${img ? `<div class="photo" style="background-image:url('${esc(img)}')"><span>${esc(f.details.imageCredit || "")}</span></div>` : ""}
      ${!o.code && !d.code ? `<div class="noroute">Route not broadcast by this aircraft<em id="f-arr"></em></div>` : `<div class="route">
        <div class="ap" title="${esc(o.ap?.name || "")}"><b>${esc(o.code || "—")}</b><small>${esc(o.city || "")}</small><em id="f-dep">${esc(o.time || "")}</em></div>
        <div class="track"><small id="f-pct"></small><div class="line"><div class="fill" id="f-prog"></div><div class="plane" id="f-plane">✈</div></div><small id="f-dist"></small></div>
        <div class="ap r" title="${esc(d.ap?.name || "")}"><b>${esc(d.code || "—")}</b><small>${esc(d.city || "")}</small><em id="f-arr">${esc(d.time || "")}</em></div>
      </div>`}
      <div class="phase"><i></i><span id="f-phase"></span></div>
      <div class="grid">
        <div><label>Altitude</label><span id="f-alt"></span></div>
        <div><label>Ground speed</label><span id="f-gs"></span></div>
        <div><label>Vertical speed</label><span id="f-vs"></span></div>
        <div><label>Track</label><span id="f-hdg"></span></div>
        <div><label>Aircraft</label><span title="${esc(model)}">${esc(model || "—")}</span></div>
        <div><label>Registration</label><span>${esc(m.reg || "—")}</span></div>
        <div><label>Squawk</label><span>${esc(m.sq || "—")}</span></div>
        <div><label>Source</label><span>${esc(f.kind === "sim" ? "Simulator" : sourceName(m.src))}${m.type ? ` · ${esc(m.type)}` : ""}</span></div>
        ${f.extra ? f.extra.map(([k, v]) => `<div><label>${esc(k)}</label><span>${esc(v)}</span></div>`).join("") : ""}
      </div>
      <div class="cams">
        ${["follow", "chase", "cockpit", "tower"].map(c => `<button data-cam="${c}" class="${this.cameraMode === c ? "on" : ""}">${{ follow: "Follow", chase: "Chase", cockpit: "Cockpit", tower: "Tower" }[c]}<kbd>${{ follow: "F", chase: "C", cockpit: "V", tower: "T" }[c]}</kbd></button>`).join("")}
      </div>`;
    this.flightEl.hidden = false;
    this.fcache = {};
    this.hasArrTime = !!d.time;
    $("#f-close").addEventListener("click", () => this.h.deselect());
    this.flightEl.querySelectorAll("[data-cam]").forEach(b => b.addEventListener("click", () => this.h.camera(b.dataset.cam)));
  }

  updateFlight(s) {
    if (!this.flight || this.flightEl.hidden) return;
    const c = this.fcache;
    const set = (id, v) => { if (c[id] !== v) { c[id] = v; const el = $(id, this.flightEl); if (el) el.textContent = v; } };
    set("#f-alt", s.gnd ? "On ground" : `${Math.round(s.altFt).toLocaleString()} ft`);
    set("#f-gs", `${Math.round(s.gs / 0.514444)} kt`);
    const fpm = Math.round(s.vs / 0.00508 / 50) * 50;
    set("#f-vs", s.gnd ? "—" : `${fpm > 0 ? "▲ " : fpm < 0 ? "▼ " : ""}${Math.abs(fpm).toLocaleString()} fpm`);
    set("#f-hdg", `${String(Math.round(s.hdg) % 360).padStart(3, "0")}°`);
    set("#f-phase", s.phase || "");
    if (s.progress != null) {
      const p = Math.round(s.progress * 1000) / 10;
      if (c.p !== p) {
        c.p = p;
        $("#f-prog", this.flightEl).style.width = `${p}%`;
        $("#f-plane", this.flightEl).style.left = `${p}%`;
      }
      set("#f-pct", `${Math.round(p)}%`);
    } else set("#f-pct", "");
    set("#f-dist", s.remainKm != null ? `${Math.round(s.remainKm).toLocaleString()} km to go` : "");
    if (!this.hasArrTime) set("#f-arr", s.eta ? `ETA ~${fmtUtc(s.eta)}` : "");
  }

  setCameraMode(mode) {
    this.cameraMode = mode;
    this.flightEl.querySelectorAll("[data-cam]").forEach(b => b.classList.toggle("on", b.dataset.cam === mode));
    $("#cam-mode").textContent = CAM_LABEL[mode] || "";
    $("#cam-mode").hidden = mode === "free";
    this.root.classList.toggle("immersive", mode === "cockpit" || mode === "tower");
  }

  hideFlight() { this.flight = null; this.flightEl.hidden = true; }

  // ------------------------------------------------------------------ airport panel
  showAirport(ap, extra = {}) {
    if (!ap) { this.airportEl.hidden = true; this.ap = null; this.board = null; return; }
    this.ap = ap;
    this.board = null;
    this.cache.board = null; // fresh DOM: the next board must render even if unchanged
    this.airportEl.hidden = false;
    this.airportEl.innerHTML = `
      <header>
        <div><div class="cs">${esc(ap.iata || ap.icao)} <small>${esc(ap.icao)}</small></div><div class="sub">${esc(ap.name)}</div><div class="sub dim">${esc([ap.city, ap.country].filter(Boolean).join(", "))} · elev ${Math.round(ap.elevFt).toLocaleString()} ft</div></div>
        <div class="apbtns"><button id="a-orbit" title="Cinematic orbit (O)">⟳</button><button id="a-tower" title="Tower view (T)">♜</button><button class="x" id="a-close" title="Close">✕</button></div>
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

function sourceName(s) { return { fr24: "FlightRadar24", adsb: "adsb.lol (ADS-B)" }[s] || s || "—"; }
export { fmtTime, fmtUtc, esc };

const TEMPLATE = `
<div id="loading"><div class="logo"><span class="ring"></span><span class="ring r2"></span><span class="dot"></span></div><div class="brand">AERO<b>SCOPE</b> 3D</div><div id="loading-text">Initialising globe…</div></div>
<div id="topbar">
  <div class="brand">AERO<b>SCOPE</b><span>3D</span></div>
  <div class="searchbox"><input id="search" placeholder="Search flight, callsign, registration or airport" autocomplete="off" spellcheck="false"><kbd class="slash">/</kbd><div id="results" hidden></div></div>
  <div class="modes"><button data-mode="live" class="on" title="Real-time traffic"><i class="live-dot"></i>LIVE</button><button data-mode="sim" title="Simulated worldwide traffic">SIM</button></div>
  <div class="stat"><b id="count">0</b><small id="count-label">aircraft live</small></div>
  <div id="sources"></div>
  <div class="clock" id="clock"></div>
  <button id="help-btn" class="ghost" title="Shortcuts (?)">?</button>
</div>
<div id="cam-mode" hidden></div>
<div id="left-col" class="col">
  <aside id="flight" class="panel" hidden></aside>
  <div class="spacer"></div>
  <div id="controls" class="panel small collapsed">
    <button id="panel-toggle" class="ghost"><span>Layers &amp; time</span><i class="chev"></i></button>
    <div class="body">
      <label class="row"><input type="checkbox" id="t-labels" checked> Flight labels <kbd>L</kbd></label>
      <label class="row" id="airsim-row"><input type="checkbox" id="t-airsim"> Simulated ground ops at airports</label>
      <label class="row"><input type="checkbox" id="t-shadows" checked> Sun shadows</label>
      <label class="row"><input type="checkbox" id="t-lights" checked> City lights at night</label>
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
<div id="quick"></div>
<div id="legend"></div>
<div id="perf"></div>
<div id="toasts"></div>
<div id="help" hidden><div class="card">
  <h3>Controls</h3>
  <h4>Mouse</h4>
  <p><kbd>Click</kbd> aircraft / airport to inspect · <kbd>Left-drag</kbd> rotate · <kbd>Right-drag</kbd> / <kbd>Wheel</kbd> zoom · <kbd>Middle-drag</kbd> / <kbd>Ctrl</kbd>+drag tilt</p>
  <h4>Camera</h4>
  <p><kbd>F</kbd> follow · <kbd>C</kbd> chase · <kbd>V</kbd> cockpit · <kbd>T</kbd> tower view · <kbd>O</kbd> cinematic orbit · <kbd>Esc</kbd> release camera / deselect / close</p>
  <h4>View</h4>
  <p><kbd>/</kbd> search · <kbd>L</kbd> flight labels · <kbd>N</kbd> night preview · <kbd>W</kbd> weather widget · <kbd>?</kbd> this help</p>
  <h4>Panels &amp; add-ons</h4>
  <p><kbd>A</kbd> ATC radio · <kbd>B</kbd> traffic explorer · <kbd>D</kbd> diorama · <kbd>G</kbd> ground ops · <kbd>I</kbd> spotter logbook · <kbd>M</kbd> sound on / off · radar scope from its dock button</p>
  <h4>Tour &amp; spotting</h4>
  <p><kbd>K</kbd> cinematic tour · <kbd>J</kbd> runway spotter mode · <kbd>P</kbd> screenshot</p>
  <p>While a tour / spotter runs: <kbd>X</kbd> letterbox · <kbd>→</kbd> next moment / spot · <kbd>←</kbd> previous spot · <kbd>R</kbd> other runway (spotter) · <kbd>Esc</kbd> stop · any click / drag / wheel takes the camera back</p>
  <h4>Data &amp; credits</h4>
  <p class="dim">Flights: FlightRadar24 via FlightRadarAPI (unofficial; primary, global) merged with adsb.lol (ADS-B, high-rate near your view). Airports: OurAirports + OpenStreetMap. Imagery &amp; maps: Esri, CARTO, NASA GIBS. Weather: Open-Meteo, OpenWeatherMap, RainViewer. Lighting follows FAA/ICAO layouts (ALSF-2 / MALSR, PAPI, TDZ, centreline, edge, taxiway, stop bars). Full list &amp; licences: <a href="https://github.com/somapujith/flightradar/blob/main/ATTRIBUTION.md" target="_blank" rel="noopener noreferrer">ATTRIBUTION.md</a></p>
</div></div>`;
