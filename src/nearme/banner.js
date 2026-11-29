// Proximity banner: a compact dark-glass notification at the top centre (below the top bar, clear of
// the search box and source pills). One at a time — a newer one replaces it; auto-dismiss ~8 s;
// click selects the aircraft (api.select(id, true)). No sound.
import { fmtDist } from "./nearby.js";

const SHOW_MS = 8000;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtLevel = r => (r.altFt >= 18000 ? `FL${String(Math.round(r.altFt / 100)).padStart(3, "0")}` : `${(Math.round(r.altFt / 100) * 100).toLocaleString("en-US")} ft`);

/** "✈ AIC2AV · Air India A320 · 12 km NE · FL370 · heading 090" (+ when it will pass closest) */
export function bannerParts(r) {
  const who = [r.al, r.type].filter(Boolean).join(" ");
  const hdg = String(Math.round(((r.e?.hdg ?? 0) % 360 + 360) % 360) % 360).padStart(3, "0");
  const parts = [`${fmtDist(r.d)} ${r.dir}`, fmtLevel(r), `heading ${hdg}`];
  const soon = r.d > 25000 && r.tCpa > 0 ? `passes ${fmtDist(r.cpa)} away in ${Math.max(1, Math.round(r.tCpa / 60))} min` : "";
  return { cs: r.call || r.cs, who, parts, soon };
}

export class ProximityBanner {
  constructor(onSelect) {
    this.onSelect = onSelect;
    const el = document.createElement("div");
    el.id = "nm-banner";
    el.className = "nm-banner";
    el.hidden = true;
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.innerHTML = `<button class="nm-banner-main" type="button"><span class="nm-banner-ic" aria-hidden="true">✈</span><span class="nm-banner-t"></span></button><button class="nm-banner-x" type="button" aria-label="Dismiss">×</button>`;
    this.el = el;
    this.$t = el.querySelector(".nm-banner-t");
    el.querySelector(".nm-banner-main").addEventListener("click", () => { const id = this.id; this.hide(); if (id) this.onSelect(id); });
    el.querySelector(".nm-banner-x").addEventListener("click", () => this.hide());
    // pause the countdown while the pointer is on it
    el.addEventListener("pointerenter", () => clearTimeout(this.timer));
    el.addEventListener("pointerleave", () => { if (!el.hidden) this.arm(3000); });
  }

  show(r) {
    if (!this.el.isConnected) (document.getElementById("hud") || document.body).appendChild(this.el);
    const p = bannerParts(r);
    this.id = r.id;
    this.$t.innerHTML = `<b>${esc(p.cs)}</b>${p.who ? `<span class="who">${esc(p.who)}</span>` : ""}${p.parts.map(x => `<span>${esc(x)}</span>`).join("")}${p.soon ? `<span class="soon">${esc(p.soon)}</span>` : ""}`;
    this.el.querySelector(".nm-banner-main").title = `${[p.cs, p.who, ...p.parts, p.soon].filter(Boolean).join(" · ")} — click to follow`;
    this.el.setAttribute("aria-label", `Aircraft nearby: ${[p.cs, p.who, ...p.parts, p.soon].filter(Boolean).join(", ")}. Click to follow.`);
    // drop below the camera-mode pill when one is showing at the top centre
    const cm = document.getElementById("cam-mode");
    this.el.classList.toggle("low", !!cm && !cm.hidden);
    this.el.hidden = false;
    this.el.classList.remove("in"); void this.el.offsetWidth; this.el.classList.add("in");
    this.arm(SHOW_MS);
  }
  arm(ms) { clearTimeout(this.timer); this.timer = setTimeout(() => this.hide(), ms); }
  hide() { clearTimeout(this.timer); this.el.hidden = true; this.id = null; }
}
