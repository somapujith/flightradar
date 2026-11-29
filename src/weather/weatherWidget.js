// Compact live-weather card (dark-glass HUD style) + dock toggle button.
import "./weather.css";
import { PRESETS } from "./weatherSystem.js";

const ICONS = {
  clear: `<svg viewBox="0 0 48 48"><g class="sun"><circle cx="24" cy="24" r="8.5"/><g class="rays">${[0, 45, 90, 135, 180, 225, 270, 315].map(a => `<line x1="24" y1="7" x2="24" y2="11.5" transform="rotate(${a} 24 24)"/>`).join("")}</g></g></svg>`,
  moon: `<svg viewBox="0 0 48 48"><path class="moon" d="M30 9a15 15 0 1 0 9 26A13 13 0 0 1 30 9z"/></svg>`,
  partly: `<svg viewBox="0 0 48 48"><g class="sun small"><circle cx="18" cy="17" r="6.5"/><g class="rays">${[0, 60, 120, 180, 240, 300].map(a => `<line x1="18" y1="5" x2="18" y2="8" transform="rotate(${a} 18 17)"/>`).join("")}</g></g><path class="cl" d="M15 38h20a7 7 0 0 0 0-14 10 10 0 0 0-19 2.5A6 6 0 0 0 15 38z"/></svg>`,
  cloud: `<svg viewBox="0 0 48 48"><path class="cl back" d="M20 27h17a6 6 0 0 0 0-12 9 9 0 0 0-16-1"/><path class="cl" d="M11 38h21a8 8 0 0 0 0-16 11 11 0 0 0-21 3 6.5 6.5 0 0 0 0 13z"/></svg>`,
  rain: `<svg viewBox="0 0 48 48"><path class="cl dark" d="M11 30h22a8 8 0 0 0 0-16 11 11 0 0 0-21 3 6.5 6.5 0 0 0-1 13z"/><g class="drops"><line x1="15" y1="34" x2="13" y2="40"/><line x1="23" y1="34" x2="21" y2="42"/><line x1="31" y1="34" x2="29" y2="40"/></g></svg>`,
  snow: `<svg viewBox="0 0 48 48"><path class="cl" d="M11 30h22a8 8 0 0 0 0-16 11 11 0 0 0-21 3 6.5 6.5 0 0 0-1 13z"/><g class="flakes"><circle cx="15" cy="37" r="1.8"/><circle cx="23" cy="41" r="1.8"/><circle cx="31" cy="37" r="1.8"/></g></svg>`,
  storm: `<svg viewBox="0 0 48 48"><path class="cl dark" d="M11 29h22a8 8 0 0 0 0-16 11 11 0 0 0-21 3 6.5 6.5 0 0 0-1 13z"/><path class="bolt" d="M24 27l-5 9h5l-3 8 9-11h-5l3-6z"/></svg>`,
  fog: `<svg viewBox="0 0 48 48"><path class="cl" d="M12 26h21a7 7 0 0 0 0-14 10 10 0 0 0-19 2.5A6 6 0 0 0 12 26z"/><g class="fogl"><line x1="8" y1="32" x2="38" y2="32"/><line x1="12" y1="37" x2="42" y2="37"/><line x1="8" y1="42" x2="34" y2="42"/></g></svg>`,
};
const DOCK_ICON = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M7 18h10a4 4 0 0 0 0-8 5.5 5.5 0 0 0-10.5 1.5A3.3 3.3 0 0 0 7 18z"/><line x1="9" y1="21" x2="8.5" y2="22.5"/><line x1="13" y1="21" x2="12.5" y2="22.5"/></svg>`;

const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
const shortSrc = s => String(s || "").replace("Open-Meteo", "OM").replace("OpenWeatherMap", "OWM").replace("Demo override", "demo").replace(/ \+ /g, "+");
const hhmm = t => (t ? new Date(t).toISOString().slice(11, 16) + "Z" : "—");

export class WeatherWidget {
  constructor(sys) {
    this.sys = sys;
    this.el = document.createElement("section");
    this.el.id = "wx-card";
    this.el.className = "wx-card";
    const slot = document.getElementById("weather-slot");
    if (slot) slot.appendChild(this.el);
    else { this.el.classList.add("floating"); document.body.appendChild(this.el); }
    this.addDock();
    this.el.addEventListener("click", e => this.onClick(e));
    sys.on(() => this.render());
    this.render();
    this.timer = setInterval(() => this.renderFooter(), 30000);
  }

  addDock() {
    const dock = document.getElementById("addon-dock");
    const b = document.createElement("button");
    b.className = "wx-dock";
    b.title = "Live weather (W)";
    b.innerHTML = DOCK_ICON;
    b.addEventListener("click", () => this.sys.setPref("hidden", !this.sys.prefs.hidden));
    if (dock) dock.appendChild(b);
    else { b.classList.add("floating"); document.body.appendChild(b); }
    this.dockBtn = b;
    window.addEventListener("keydown", e => {
      if (e.key !== "w" && e.key !== "W") return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) || e.ctrlKey || e.metaKey || e.altKey) return;
      this.sys.setPref("hidden", !this.sys.prefs.hidden);
    });
  }

  onClick(e) {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act, v = b.dataset.v;
    const s = this.sys;
    if (act === "collapse") s.setPref("collapsed", !s.prefs.collapsed);
    else if (act === "pref") s.setPref(v, !s.prefs[v]);
    else if (act === "preset") { s.force(v === "live" ? null : v); }
    else if (act === "close") s.setPref("hidden", true);
  }

  render() {
    const s = this.sys, p = s.prefs, wx = s.wx;
    this.el.hidden = !!p.hidden;
    this.dockBtn.classList.toggle("on", !p.hidden);
    this.el.classList.toggle("collapsed", !!p.collapsed);
    this.el.classList.toggle("off", !p.fx);
    const night = (s.ctx.env?.night ?? 0) > 0.6;
    let icon = wx?.icon || "cloud";
    if (icon === "clear" && night) icon = "moon";
    const place = wx?.place ? `${wx.place.iata || wx.place.icao} · ${wx.place.city || wx.place.name || ""}` : wx?.lat != null ? `${Math.abs(wx.lat).toFixed(2)}°${wx.lat >= 0 ? "N" : "S"} ${Math.abs(wx.lon).toFixed(2)}°${wx.lon >= 0 ? "E" : "W"}` : "View centre";
    const t = wx?.tempC != null ? `${Math.round(wx.tempC)}°` : "—";
    const wind = wx ? (wx.windKt < 1 ? "Calm" : `${String(Math.round(wx.windDir / 10) * 10 || 360).padStart(3, "0")}° ${Math.round(wx.windKt)} kt${wx.gustKt > wx.windKt + 4 ? ` G${Math.round(wx.gustKt)}` : ""}`) : "—";
    const vis = wx ? (wx.visibilityM >= 9999 ? "10+ km" : wx.visibilityM >= 1000 ? `${(wx.visibilityM / 1000).toFixed(1)} km` : `${Math.round(wx.visibilityM)} m`) : "—";
    const clouds = wx ? (wx.layers.length ? wx.layers.slice().sort((a, b) => a.baseM - b.baseM).map(l => esc(l.label)).join(" · ") : "Clear") : "—";
    const precip = wx?.precipType ? `${wx.precipRate.toFixed(1)} mm/h ${wx.precipType}` : wx ? "None" : "—";
    const chip = (k, label) => `<button data-act="pref" data-v="${k}" class="${p[k] ? "on" : ""}">${label}</button>`;
    const preset = s.forced?.preset || (s.forced ? "custom" : "live");
    const pbtn = (k, label) => `<button data-act="preset" data-v="${k}" class="${preset === k ? "on" : ""}" title="${k === "live" ? "Real current weather" : `Preview: ${PRESETS[k].label}`}">${label}</button>`;
    const windRot = wx ? (wx.windDir + 180) % 360 : 0;
    this.el.innerHTML = `
      <header data-act="collapse" title="${p.collapsed ? "Show weather details" : "Hide details"}">
        <div class="wx-ico wx-${icon}">${ICONS[icon] || ICONS.cloud}</div>
        <div class="wx-main">
          <div class="wx-top"><b class="wx-temp">${t}</b><span class="wx-cond">${esc(wx?.text || (s.error ? "Unavailable" : "Loading…"))}</span>${s.forced ? '<i class="wx-demo">DEMO</i>' : ""}</div>
          <div class="wx-sum"><svg class="wx-arrow" viewBox="0 0 24 24" style="transform:rotate(${windRot}deg)"><path d="M12 3l5 14-5-3-5 3z"/></svg><span>${esc(wind)}</span><span>${vis}</span><span class="wx-src">${esc(place)}${wx ? ` · ${esc(shortSrc(wx.source))}` : ""}</span></div>
        </div>
        <i class="wx-chev" aria-hidden="true"></i>
        <button class="wx-x" data-act="close" title="Hide (W)">×</button>
      </header>
      <div class="wx-body">
        <div class="wx-grid">
          <div><label>Wind</label><span>${esc(wind)}</span></div>
          <div><label>Visibility</label><span>${vis}</span></div>
          <div class="wide"><label>Clouds</label><span title="${clouds}">${clouds}</span></div>
          <div class="wide"><label>Precipitation</label><span class="${wx?.precipType ? "hot" : ""}">${esc(precip)}${wx?.thunder ? ' · <em>lightning</em>' : ""}</span></div>
        </div>
        ${wx?.metar?.raw ? `<div class="wx-raw" title="Latest METAR">${esc(wx.metar.raw)}</div>` : ""}
        <div class="wx-presets"><label>Sky</label>${pbtn("live", "LIVE")}${pbtn("clear", "Clear")}${pbtn("cumulus", "Cumulus")}${pbtn("overcast", "Overcast")}${pbtn("rain", "Rain")}${pbtn("storm", "Storm")}${pbtn("snow", "Snow")}${pbtn("fog", "Fog")}</div>
        <div class="wx-chips"><button data-act="pref" data-v="fx" class="master ${p.fx ? "on" : ""}">${p.fx ? "Effects on" : "Effects off"}</button>${chip("clouds", "3D clouds")}${chip("precip", "Rain/snow")}${chip("mood", "Sky mood")}${chip("sat", "Sat clouds")}${chip("radar", "Radar")}</div>
        <div class="wx-foot"></div>
      </div>`;
    this.renderFooter();
  }

  renderFooter() {
    const f = this.el.querySelector(".wx-foot");
    if (!f) return;
    const s = this.sys, wx = s.wx, g = s.global.status;
    const src = wx ? `${esc(wx.source)}${wx.fetched ? ` · ${ago(wx.fetched)}` : ""}` : s.error ? esc(s.error) : "fetching…";
    f.innerHTML = `<span>${src}</span><span>Sat IR ${hhmm(g.cloudTime)} · Radar ${hhmm(g.radarTime)}</span>`;
  }
}
