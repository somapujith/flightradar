// AeroScope add-on: Diorama mode — any airport as a live hand-painted miniature seen through a
// hole in the clouds (Tiny-SFO style). Toggle: dock button or the "D" key.
import "./diorama.css";
import { Diorama } from "./diorama.js";

const ICON = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
<path d="M3.5 9.5c0-1.7 1.4-3 3.1-3 .5-1.9 2.2-3.2 4.2-3.2 2.1 0 3.8 1.4 4.3 3.3 2 .1 3.6 1.6 3.6 3.5"/>
<ellipse cx="12" cy="15.5" rx="8.5" ry="4.2"/><path d="M8.5 15.8l3.2-2 4 1.6M10 17.6l5.4-3.2"/></svg>`;

class DioramaUI {
  constructor(radar) {
    this.radar = radar;
    this.btn = document.createElement("button");
    this.btn.className = "dio-btn";
    this.btn.title = "Diorama mode — live miniature airport (D)";
    this.btn.setAttribute("aria-label", "Diorama mode");
    this.btn.setAttribute("aria-pressed", "false");
    this.btn.innerHTML = ICON;
    this.mountBtn();
    this.plateEl = document.createElement("div");
    this.plateEl.className = "dio-plate";
    this.plateEl.hidden = true;
    this.plateEl.innerHTML = `<div class="dio-k">LIVE MINIATURE</div><div class="dio-t"></div><div class="dio-s"></div><div class="dio-st"></div>`;
    (document.getElementById("hud") || document.body).appendChild(this.plateEl);
  }

  mountBtn() {
    const dock = document.getElementById("addon-dock");
    if (dock) { dock.appendChild(this.btn); this.btn.classList.remove("dio-fallback"); }
    else {
      this.btn.classList.add("dio-fallback");
      (document.getElementById("hud") || document.body).appendChild(this.btn);
      // the dock may be created later by the HUD: move in once it exists
      let n = 0;
      const t = setInterval(() => {
        const d = document.getElementById("addon-dock");
        if (d) { d.appendChild(this.btn); this.btn.classList.remove("dio-fallback"); clearInterval(t); }
        else if (++n > 40) clearInterval(t);
      }, 500);
    }
  }

  setOn(v) {
    this.btn.classList.toggle("on", v);
    this.btn.setAttribute("aria-pressed", String(v));
    document.body.classList.toggle("dio-on", v);
  }

  toast(msg) { this.radar.api?.toast?.(msg, 3500); }

  plate(b) {
    if (!b) { this.plateEl.classList.remove("show"); setTimeout(() => { if (!this.plateEl.classList.contains("show")) this.plateEl.hidden = true; }, 400); return; }
    const ap = b.ap;
    this.plateEl.hidden = false;
    requestAnimationFrame(() => this.plateEl.classList.add("show"));
    this.plateEl.querySelector(".dio-t").textContent = `Tiny ${ap.iata || ap.icao}`;
    this.plateEl.querySelector(".dio-s").textContent = [ap.name, ap.city && ap.city !== ap.name ? ap.city : "", ap.country].filter(Boolean).join(" · ");
    this.plateStatus(b, true);
  }

  plateStatus(b, visible) {
    if (!visible) return;
    const el = this.plateEl.querySelector(".dio-st");
    const a = b.area;
    let s;
    if (b.status === "loading") s = `<i class="dio-spin"></i>Painting the map from OpenStreetMap…`;
    // surrounding-map data not available (OSM servers busy / nothing mapped): no technical
    // notice, the plate just shows the airport name and the airfield itself is drawn
    else if (b.status === "nodata") s = "";
    else {
      const n = b.buildings?.count || 0;
      s = `${n.toLocaleString()} buildings · ${a.roads.length.toLocaleString()} roads · ${a.rails.length ? `${a.rails.length} rail lines · ` : ""}${a.water.length ? "water · " : ""}live traffic`;
    }
    if (el.dataset.s !== s) { el.dataset.s = s; el.innerHTML = s; el.hidden = !s; }
  }
}

let tries = 0;
function install() {
  const r = window.__radar;
  if (!r?.ctx?.apMgr || !r.viewer) {
    if (++tries < 2000) setTimeout(install, 300);
    return;
  }
  if (window.__diorama) return; // HMR / double import guard
  try {
    const ui = new DioramaUI(r);
    const d = new Diorama(r, ui);
    window.__diorama = d;
    ui.btn.addEventListener("click", () => d.toggle());
    window.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      for (const t of [e.target, document.activeElement]) {
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      }
      if (e.key === "d" || e.key === "D") d.toggle();
    });
  } catch (e) { console.error("[diorama] install failed", e); }
}
if (typeof window !== "undefined") setTimeout(install, 300);
