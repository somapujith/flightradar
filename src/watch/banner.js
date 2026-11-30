// Watched-flight banner: the "flights near you" banner's look (dark-glass pill at the top centre),
// with a bell. One at a time; later events queue (max 4) and follow when it closes. Auto-dismiss
// ~9 s (paused while hovered); a click opens the flight in the drone cam.

const SHOW_MS = 9000;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const BELL = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M6.5 16.5v-5a5.5 5.5 0 0 1 11 0v5l1.5 1.5h-14z"/><path d="M10.2 20.2a2 2 0 0 0 3.6 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
// top-centre elements the banner must sit below when they are showing
const ABOVE = ["#cam-mode", "#tour-root .tr-ctl.show", "#nm-banner"];

export class WatchBanner {
  constructor(onOpen) {
    this.onOpen = onOpen;
    this.queue = [];
    this.cur = null;
    const el = document.createElement("div");
    el.id = "wt-banner";
    el.hidden = true;
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.innerHTML = `<button class="wt-banner-main" type="button"><span class="wt-banner-ic" aria-hidden="true">${BELL}</span><span class="wt-banner-t"></span></button><button class="wt-banner-x" type="button" aria-label="Dismiss">×</button>`;
    this.el = el;
    this.$t = el.querySelector(".wt-banner-t");
    this.$main = el.querySelector(".wt-banner-main");
    this.$main.addEventListener("click", () => { const id = this.cur?.id; this.hide(); if (id) this.onOpen(id); });
    el.querySelector(".wt-banner-x").addEventListener("click", () => this.hide());
    el.addEventListener("pointerenter", () => clearTimeout(this.timer));
    el.addEventListener("pointerleave", () => { if (!el.hidden) this.arm(3500); });
  }

  /** it: { id, cs, verb, parts: [] } */
  show(it) {
    if (this.cur && !this.el.hidden) {
      // a newer event for the flight on screen replaces it; others wait their turn
      if (this.cur.id === it.id) { this.render(it); return; }
      this.queue = this.queue.filter(q => q.id !== it.id);
      this.queue.push(it);
      if (this.queue.length > 4) this.queue.shift();
      return;
    }
    this.render(it);
  }

  render(it) {
    if (document.body.classList.contains("cloudgate-on")) {
      // the cloud gate hides all flight data while an airport builds: show it once the clouds part
      this.queue = [it, ...this.queue.filter(q => q.id !== it.id)];
      this.later(600);
      return;
    }
    if (!this.el.isConnected) (document.getElementById("hud") || document.body).appendChild(this.el);
    this.cur = it;
    const parts = it.parts.filter(Boolean);
    this.$t.innerHTML = `<b>${esc(it.cs)}</b><span class="what">${esc(it.verb)}</span>${parts.map(p => `<span>${esc(p)}</span>`).join("")}`;
    const line = [it.cs, it.verb, ...parts].join(" · ");
    this.$main.title = `${line} — click to watch it in the drone cam`;
    this.el.setAttribute("aria-label", `Watched flight: ${[it.cs, it.verb, ...parts].join(", ")}. Click to open it.`);
    this.place();
    this.el.hidden = false;
    this.el.classList.remove("in"); void this.el.offsetWidth; this.el.classList.add("in");
    this.arm(SHOW_MS);
  }

  /** sit below whatever already occupies the top centre (camera-mode pill, drone controls, nearby banner) */
  place() {
    let bottom = 0;
    for (const sel of ABOVE) {
      const n = document.querySelector(sel);
      if (!n || n.hidden) continue;
      const r = n.getBoundingClientRect();
      if (r.height > 0 && r.top < 220 && r.bottom > bottom) bottom = r.bottom;
    }
    this.el.style.top = bottom ? `${Math.round(bottom + 8)}px` : "";
  }

  arm(ms) { clearTimeout(this.timer); this.timer = setTimeout(() => this.hide(), ms); }

  hide() {
    clearTimeout(this.timer);
    this.el.hidden = true;
    this.cur = null;
    if (this.queue.length) this.later(350);
  }

  /** show the next queued item after `ms` (unless one is showing by then) */
  later(ms) {
    clearTimeout(this.nextT);
    this.nextT = setTimeout(() => { if (!this.cur && this.queue.length) this.render(this.queue.shift()); }, ms);
  }

  /** drop queued / shown items of a flight that is no longer watched */
  forget(id) {
    this.queue = this.queue.filter(q => q.id !== id);
    if (this.cur?.id === id) this.hide();
  }
}
