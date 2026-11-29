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

export const QUICK_AIRPORTS = ["KJFK", "KLAX", "KATL", "KSFO", "KORD", "EGLL", "LFPG", "EDDF", "EHAM", "LEMD", "OMDB", "OTHH", "LTFM", "VIDP", "VABB", "WSSS", "VHHH", "RJTT", "RKSI", "YSSY", "CYYZ", "SBGR", "FAOR", "ZBAA"];

export class HUD {
  constructor(h) {
    this.h = h;
    this.root = document.getElementById("hud");
    this.root.innerHTML = TEMPLATE;
    this.flightEl = $("#flight");
    this.airportEl = $("#airport");
    this.bindTop();
    this.bindControls();
    this.renderLegend();
    this.boardTab = "arr";
    this.cameraMode = "free";
  }

  bindTop() {
    const input = $("#search"), results = $("#results");
    input.addEventListener("input", () => {
      const res = this.h.search(input.value);
      results.innerHTML = res.map((r, i) => `<button class="res" data-i="${i}"><span class="tag ${r.kind}">${r.kind === "airport" ? "APT" : "FLT"}</span><b>${esc(r.title)}</b><small>${esc(r.sub)}</small></button>`).join("");
      results.hidden = !res.length;
      results.querySelectorAll(".res").forEach(b => b.addEventListener("click", () => { res[+b.dataset.i].go(); results.hidden = true; input.value = ""; input.blur(); }));
    });
    input.addEventListener("keydown", e => { if (e.key === "Enter") results.querySelector(".res")?.click(); if (e.key === "Escape") { input.blur(); results.hidden = true; } });
    document.addEventListener("click", e => { if (!e.target.closest(".searchbox")) results.hidden = true; });
    this.root.querySelectorAll("[data-mode]").forEach(b => b.addEventListener("click", () => this.h.setMode(b.dataset.mode)));
    $("#quick").innerHTML = QUICK_AIRPORTS.map(c => `<button data-ap="${c}">${c}</button>`).join("");
    $("#quick").querySelectorAll("button").forEach(b => b.addEventListener("click", () => this.h.goAirport(b.dataset.ap)));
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
      this.h.timeOffset(v);
    });
    $("#t-night").addEventListener("click", () => { const v = this.h.nightPreset(); slider.value = v; slider.dispatchEvent(new Event("input")); });
    $("#t-now").addEventListener("click", () => { slider.value = 0; slider.dispatchEvent(new Event("input")); });
    $("#panel-toggle").addEventListener("click", () => $("#controls").classList.toggle("collapsed"));
    document.addEventListener("keydown", e => {
      if (e.target.tagName === "INPUT") return;
      const k = e.key.toLowerCase();
      if (k === "escape") this.h.escape();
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
    $("#help").addEventListener("click", () => ($("#help").hidden = true));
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
    const src = (name, st, label) => {
      const ok = st && st.ok, age = st?.lastOk ? Math.round((Date.now() - st.lastOk) / 1000) : null;
      const cls = !st ? "off" : ok ? "ok" : age != null && age < 120 ? "warn" : "bad";
      const title = st?.lastErr ? `${label}: ${st.lastErr}` : `${label}${age != null ? ` · updated ${age}s ago` : ""}`;
      return `<span class="src ${cls}" title="${esc(title)}"><i></i>${label}</span>`;
    };
    $("#sources").innerHTML = s.mode === "sim"
      ? `<span class="src ok"><i></i>Simulation</span>`
      : `${src("fr24", s.sources?.fr24, "FR24")}${src("adsb", s.sources?.adsb, "adsb.lol")}${s.connected ? "" : `<span class="src bad"><i></i>offline</span>`}`;
    $("#count").textContent = s.count.toLocaleString();
    $("#count-label").textContent = s.mode === "sim" ? "simulated aircraft" : "aircraft live";
    $("#perf").textContent = `${s.models} 3D · ${s.fps} fps`;
  }

  setClock(utc, offset) { $("#clock").innerHTML = `${utc}${offset ? ` <em>${offset > 0 ? "+" : ""}${offset}h</em>` : ""}`; }

  toast(msg, ms = 4200) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    $("#toasts").appendChild(t);
    setTimeout(() => t.classList.add("out"), ms);
    setTimeout(() => t.remove(), ms + 500);
  }

  setLoading(text) {
    const el = $("#loading");
    if (!text) { el.classList.add("done"); setTimeout(() => el.remove(), 900); return; }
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
        <div><div class="cs">${esc(m.cs || m.fl || m.reg || f.id.toUpperCase())}</div>
        <div class="sub">${esc([m.fl && m.fl !== m.cs ? m.fl : "", airline].filter(Boolean).join(" · ") || (f.kind === "sim" ? "Simulated flight" : "Unknown operator"))}</div></div>
        <button class="x" id="f-close" title="Close (Esc)">✕</button>
      </header>
      ${img ? `<div class="photo" style="background-image:url('${esc(img)}')"><span>${esc(f.details.imageCredit || "")}</span></div>` : ""}
      <div class="route">
        <div class="ap"><b>${esc(o.code || "—")}</b><small>${esc(o.city || "")}</small><em id="f-dep">${esc(o.time || "")}</em></div>
        <div class="track"><div class="line"><div class="fill" id="f-prog"></div><div class="plane" id="f-plane">✈</div></div><small id="f-dist"></small></div>
        <div class="ap r"><b>${esc(d.code || "—")}</b><small>${esc(d.city || "")}</small><em id="f-arr">${esc(d.time || "")}</em></div>
      </div>
      <div class="phase" id="f-phase"></div>
      <div class="grid">
        <div><label>Altitude</label><span id="f-alt"></span></div>
        <div><label>Ground speed</label><span id="f-gs"></span></div>
        <div><label>Vertical speed</label><span id="f-vs"></span></div>
        <div><label>Track</label><span id="f-hdg"></span></div>
        <div><label>Aircraft</label><span>${esc(model || "—")}</span></div>
        <div><label>Registration</label><span>${esc(m.reg || "—")}</span></div>
        <div><label>Squawk</label><span>${esc(m.sq || "—")}</span></div>
        <div><label>Source</label><span>${esc(f.kind === "sim" ? "Simulator" : sourceName(m.src))}${m.type ? ` · ${esc(m.type)}` : ""}</span></div>
        ${f.extra ? f.extra.map(([k, v]) => `<div><label>${esc(k)}</label><span>${esc(v)}</span></div>`).join("") : ""}
      </div>
      <div class="cams">
        ${["follow", "chase", "cockpit", "tower"].map(c => `<button data-cam="${c}" class="${this.cameraMode === c ? "on" : ""}">${{ follow: "Follow", chase: "Chase", cockpit: "Cockpit", tower: "Tower" }[c]}<kbd>${{ follow: "F", chase: "C", cockpit: "V", tower: "T" }[c]}</kbd></button>`).join("")}
      </div>`;
    this.flightEl.hidden = false;
    $("#f-close").addEventListener("click", () => this.h.deselect());
    this.flightEl.querySelectorAll("[data-cam]").forEach(b => b.addEventListener("click", () => this.h.camera(b.dataset.cam)));
  }

  updateFlight(s) {
    if (!this.flight || this.flightEl.hidden) return;
    const set = (id, v) => { const el = $(id); if (el && el.textContent !== v) el.textContent = v; };
    set("#f-alt", s.gnd ? "On ground" : `${Math.round(s.altFt).toLocaleString()} ft`);
    set("#f-gs", `${Math.round(s.gs / 0.514444)} kt`);
    const fpm = Math.round(s.vs / 0.00508 / 50) * 50;
    set("#f-vs", s.gnd ? "—" : `${fpm > 0 ? "▲ " : fpm < 0 ? "▼ " : ""}${Math.abs(fpm).toLocaleString()} fpm`);
    set("#f-hdg", `${String(Math.round(s.hdg) % 360).padStart(3, "0")}°`);
    set("#f-phase", s.phase || "");
    if (s.progress != null) {
      const p = Math.round(s.progress * 1000) / 10;
      $("#f-prog").style.width = `${p}%`;
      $("#f-plane").style.left = `${p}%`;
    }
    set("#f-dist", s.remainKm != null ? `${Math.round(s.remainKm).toLocaleString()} km to go` : "");
  }

  setCameraMode(mode) {
    this.cameraMode = mode;
    this.flightEl.querySelectorAll("[data-cam]").forEach(b => b.classList.toggle("on", b.dataset.cam === mode));
    $("#cam-mode").textContent = { free: "", follow: "FOLLOW", chase: "CHASE CAM", cockpit: "COCKPIT · drag to look · wheel to zoom", tower: "TOWER VIEW · drag to look · wheel zoom", orbit: "CINEMATIC ORBIT" }[mode] || "";
    $("#cam-mode").hidden = mode === "free";
  }

  hideFlight() { this.flight = null; this.flightEl.hidden = true; }

  // ------------------------------------------------------------------ airport panel
  showAirport(ap, extra = {}) {
    if (!ap) { this.airportEl.hidden = true; this.ap = null; return; }
    this.ap = ap;
    this.airportEl.hidden = false;
    this.airportEl.innerHTML = `
      <header>
        <div><div class="cs">${esc(ap.iata || ap.icao)} <small>${esc(ap.icao)}</small></div><div class="sub">${esc(ap.name)}</div><div class="sub dim">${esc([ap.city, ap.country].filter(Boolean).join(", "))} · elev ${Math.round(ap.elevFt).toLocaleString()} ft</div></div>
        <div class="apbtns"><button id="a-orbit" title="Cinematic orbit (O)">⟳</button><button id="a-tower" title="Tower view (T)">♜</button><button class="x" id="a-close">✕</button></div>
      </header>
      <div class="metar" id="a-metar"><span class="dim">Weather loading…</span></div>
      <div class="rwys" id="a-rwys">${ap.runways.map(r => `<span class="rwy" title="${Math.round(r.lenM)} m × ${Math.round(r.widthM)} m${r.lighted ? " · lit" : ""}">${esc(r.le)}/${esc(r.he)} <small>${(r.lenM / 0.3048 / 1000).toFixed(1)}k ft</small></span>`).join("")}</div>
      <div class="active" id="a-active"></div>
      <div class="tabs"><button data-tab="arr" class="${this.boardTab === "arr" ? "on" : ""}">Arrivals</button><button data-tab="dep" class="${this.boardTab === "dep" ? "on" : ""}">Departures</button><span class="dim" id="a-board-src"></span></div>
      <div class="board" id="a-board"><div class="dim pad">Loading board…</div></div>`;
    $("#a-close").addEventListener("click", () => this.h.closeAirport());
    $("#a-orbit").addEventListener("click", () => this.h.camera("orbit"));
    $("#a-tower").addEventListener("click", () => this.h.camera("tower"));
    this.airportEl.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => {
      this.boardTab = b.dataset.tab;
      this.airportEl.querySelectorAll("[data-tab]").forEach(x => x.classList.toggle("on", x === b));
      this.renderBoard();
    }));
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
    const rows = this.boardTab === "arr" ? this.board.arrivals : this.board.departures;
    $("#a-board-src").textContent = this.board.source || "";
    if (!rows?.length) { el.innerHTML = `<div class="dim pad">No ${this.boardTab === "arr" ? "arrivals" : "departures"} listed</div>`; return; }
    el.innerHTML = `<table><tbody>${rows.slice(0, 30).map(r => `
      <tr data-id="${esc(r.id || "")}" class="${r.id ? "click" : ""}"><td class="t">${esc(r.time)}</td><td class="f"><b>${esc(r.flight)}</b><small>${esc(r.airline || r.type || "")}</small></td>
      <td class="o"><b>${esc(r.other)}</b><small>${esc(r.otherName || "")}</small></td><td class="s ${esc(r.color || "")}">${esc(r.status)}</td></tr>`).join("")}</tbody></table>`;
    el.querySelectorAll("tr.click").forEach(tr => tr.addEventListener("click", () => this.h.select(tr.dataset.id, true)));
  }
}

function sourceName(s) { return { fr24: "FlightRadar24", adsb: "adsb.lol (ADS-B)" }[s] || s || "—"; }
export { fmtTime, fmtUtc, esc };

const TEMPLATE = `
<div id="loading"><div class="logo"><span class="ring"></span><span class="ring r2"></span><span class="dot"></span></div><div class="brand">AERO<b>SCOPE</b> 3D</div><div id="loading-text">Initialising globe…</div></div>
<div id="topbar">
  <div class="brand">AERO<b>SCOPE</b><span>3D</span></div>
  <div class="searchbox"><input id="search" placeholder="Search flight, callsign, registration or airport  ( / )" autocomplete="off" spellcheck="false"><div id="results" hidden></div></div>
  <div class="modes"><button data-mode="live" class="on"><i class="live-dot"></i>LIVE</button><button data-mode="sim">SIM</button></div>
  <div class="stat"><b id="count">0</b><small id="count-label">aircraft live</small></div>
  <div id="sources"></div>
  <div class="clock" id="clock"></div>
  <button id="help-btn" class="ghost" title="Shortcuts (?)">?</button>
</div>
<div id="cam-mode" hidden></div>
<aside id="flight" class="panel" hidden></aside>
<aside id="airport" class="panel right" hidden></aside>
<div id="controls" class="panel small">
  <button id="panel-toggle" class="ghost">Layers & time ▾</button>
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
<div id="quick"></div>
<div id="legend"></div>
<div id="perf"></div>
<div id="toasts"></div>
<div id="help" hidden><div class="card">
  <h3>Controls</h3>
  <p><kbd>Click</kbd> aircraft / airport to inspect · <kbd>Esc</kbd> release camera / deselect · <kbd>/</kbd> search</p>
  <p><kbd>F</kbd> follow · <kbd>C</kbd> chase · <kbd>V</kbd> cockpit · <kbd>T</kbd> tower view · <kbd>O</kbd> cinematic orbit</p>
  <p><kbd>L</kbd> labels · <kbd>N</kbd> night preview · mouse: left-drag rotate, right-drag / wheel zoom, middle-drag tilt</p>
  <p class="dim">Live data: FlightRadar24 (primary, global) merged with adsb.lol (ADS-B, high-rate near your view). Airports: OurAirports + OpenStreetMap. Lighting follows FAA/ICAO layouts (ALSF-2 / MALSR, PAPI, TDZ, centreline, edge, taxiway, stop bars).</p>
</div></div>`;
