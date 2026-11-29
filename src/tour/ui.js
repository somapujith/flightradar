// DOM overlay for the cinematic tour + spotter: letterbox, lower-third captions, title cards,
// dip-to-black, shot tag, controls pill, spotter indicator and the dock buttons.
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const ICONS = {
  tour: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="13" height="12" rx="2.2"/><path d="M16 10.5 21 7.5v9l-5-3"/><circle cx="7.2" cy="9.6" r="0.9" fill="currentColor" stroke="none"/></svg>`,
  spot: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6.5" cy="15.5" r="3.6"/><circle cx="17.5" cy="15.5" r="3.6"/><path d="M10.1 15.2h3.8M4 13l2.2-7h2.6l1 6M20 13l-2.2-7h-2.6l-1 6"/></svg>`,
  shot: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.5h3l1.6-2.5h6.8L17 8.5h3a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13.4" r="3.4"/></svg>`,
  next: `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M5 5.5v13l9-6.5-9-6.5Zm10 0h2.6v13H15z"/></svg>`,
  prev: `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" style="transform:scaleX(-1)"><path d="M5 5.5v13l9-6.5-9-6.5Zm10 0h2.6v13H15z"/></svg>`,
  lb: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M3 16h18"/></svg>`,
  stop: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>`,
  pin: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z"/><circle cx="12" cy="10" r="2.3"/></svg>`,
  reset: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4.5h4.5"/></svg>`,
  rwy: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 3 7 21M15 3l2 18M12 5v2M12 10v2M12 15v2"/></svg>`,
};

export class TourUI {
  constructor(h) {
    this.h = h;
    const root = document.createElement("div");
    root.id = "tour-root";
    root.innerHTML = `
<div class="tr-bar tr-top"></div><div class="tr-bar tr-bot"></div>
<div class="tr-vignette"></div>
<div class="tr-fade"></div><div class="tr-flash"></div>
<div class="tr-tag"><i class="tr-rec"></i><b>AEROSCOPE</b><span class="tr-sep"></span><span class="tr-shot"></span></div>
<div class="tr-clock"></div>
<div class="tr-title"><small></small><b></b><span></span></div>
<div class="tr-cap">
  <div class="tr-kick"></div>
  <div class="tr-t"><b></b><em></em></div>
  <div class="tr-s"></div>
  <div class="tr-r"></div>
  <div class="tr-c"></div>
</div>
<div class="tr-ctl" role="toolbar">
  <span class="tr-ctl-name">CINEMATIC TOUR</span>
  <button data-a="next" title="Next moment (→)">${ICONS.next}</button>
  <button data-a="lb" title="Letterbox (X)">${ICONS.lb}</button>
  <button data-a="shot" title="Screenshot (P)">${ICONS.shot}</button>
  <button data-a="stop" title="Stop (Esc)">${ICONS.stop}</button>
  <i class="tr-prog"><i></i></i>
</div>
<div class="tr-spot">
  <div class="tr-spot-h"><i class="tr-dot"></i><b>SPOTTER</b><span class="tr-spot-where"></span>
    <button data-a="sprev" title="Previous spot (←)">${ICONS.prev}</button>
    <button data-a="snext" title="Next spot (→)">${ICONS.next}</button>
    <button data-a="srwy" title="Other runway (R)">${ICONS.rwy}</button>
    <button data-a="lb" title="Letterbox (X)">${ICONS.lb}</button>
    <button data-a="stop" title="Exit spotter (Esc / J)">${ICONS.stop}</button>
  </div>
  <div class="tr-spot-n"><span class="tr-spot-k"></span><b class="tr-spot-cs"></b><span class="tr-spot-ty"></span><span class="tr-spot-eta"></span></div>
  <div class="tr-spot-bar"><i></i></div>
  <div class="tr-spot-q"></div>
</div>
<div class="tr-drone" aria-live="off">
  <div class="tr-dr-h"><i class="tr-rec"></i><b class="tr-dr-badge">DRONE</b><span class="tr-dr-route"></span>
    <span class="tr-dr-pre" role="group" aria-label="Drone framing">
      <button data-a="d1" title="Map: straight down (1)"><kbd>1</kbd>Map</button>
      <button data-a="d2" title="Drone: 45° above and behind (2)"><kbd>2</kbd>Drone</button>
      <button data-a="d3" title="Chase: low beside the wing (3)"><kbd>3</kbd>Chase</button>
    </span>
    <button data-a="dreset" class="tr-dr-ib" title="Reset framing (R / double-click)">${ICONS.reset}</button>
    <button data-a="lb" class="tr-dr-ib" title="Letterbox (X)">${ICONS.lb}</button>
    <button data-a="dstop" class="tr-dr-ib" title="Exit drone cam (Esc / K)">${ICONS.stop}</button>
  </div>
  <div class="tr-dr-t"><b class="tr-dr-cs"></b><em class="tr-dr-fl"></em><span class="tr-dr-sub"></span></div>
  <div class="tr-dr-below">${ICONS.pin}<span></span></div>
  <div class="tr-dr-c"></div>
  <div class="tr-dr-keys">Drag to orbit · wheel for height · R reset · X letterbox · Esc exit</div>
</div>`;
    document.body.appendChild(root);
    this.root = root;
    const q = s => root.querySelector(s);
    this.el = {
      shot: q(".tr-shot"), clock: q(".tr-clock"), title: q(".tr-title"), cap: q(".tr-cap"), kick: q(".tr-kick"),
      t: q(".tr-t b"), t2: q(".tr-t em"), s: q(".tr-s"), r: q(".tr-r"), c: q(".tr-c"), fade: q(".tr-fade"), flash: q(".tr-flash"),
      ctl: q(".tr-ctl"), prog: q(".tr-prog i"), spot: q(".tr-spot"), spotWhere: q(".tr-spot-where"), spotK: q(".tr-spot-k"),
      drone: q(".tr-drone"), drCs: q(".tr-dr-cs"), drFl: q(".tr-dr-fl"), drSub: q(".tr-dr-sub"), drRoute: q(".tr-dr-route"),
      drBelow: q(".tr-dr-below span"), drC: q(".tr-dr-c"), drPre: [...root.querySelectorAll(".tr-dr-pre button")],
      spotCs: q(".tr-spot-cs"), spotTy: q(".tr-spot-ty"), spotEta: q(".tr-spot-eta"), spotBar: q(".tr-spot-bar i"), spotQ: q(".tr-spot-q"),
    };
    root.addEventListener("click", e => {
      const b = e.target.closest("button[data-a]");
      if (b) { e.stopPropagation(); this.h.action(b.dataset.a); }
    });
    // controls pill: visible while the mouse moves, hides after a short idle
    let idle = 0;
    window.addEventListener("pointermove", () => {
      if (!document.body.classList.contains("tour-on")) return;
      this.el.ctl.classList.add("show");
      clearTimeout(idle);
      idle = setTimeout(() => this.el.ctl.classList.remove("show"), 2600);
    }, { passive: true });
    this._txt = new Map();
  }

  /** dock buttons (inside #addon-dock when the HUD provides it, else a fixed stack) */
  mountButtons() {
    let dock = document.getElementById("addon-dock");
    if (!dock) {
      dock = document.createElement("div");
      dock.id = "tour-dock";
      document.body.appendChild(dock);
    }
    const mk = (a, title, icon) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "tour-dock-btn"; b.dataset.tour = a; b.title = title; b.innerHTML = icon;
      b.setAttribute("aria-label", title);
      b.addEventListener("click", e => { e.stopPropagation(); this.h.action(a); });
      dock.appendChild(b);
      return b;
    };
    this.btnTour = mk("tour", "Cinematic: drone cam on the selected aircraft, otherwise auto tour (K)", ICONS.tour);
    this.btnSpot = mk("spot", "Spotter mode at this airport (J)", ICONS.spot);
    this.btnShot = mk("shot", "Screenshot (P)", ICONS.shot);
  }

  setText(el, v) { if (this._txt.get(el) !== v) { this._txt.set(el, v); el.textContent = v; } }

  setTour(on) {
    document.body.classList.toggle("tour-on", on);
    this.btnTour?.classList.toggle("on", on);
    if (!on) { this.caption(null); this.title(null); this.fade(false); this.el.ctl.classList.remove("show"); }
    else { this.el.ctl.classList.add("show"); setTimeout(() => this.el.ctl.classList.remove("show"), 3500); }
  }
  setSpot(on) {
    document.body.classList.toggle("spot-on", on);
    this.btnSpot?.classList.toggle("on", on);
    if (!on) this.el.spot.classList.remove("live");
  }
  setDrone(on, preset) {
    document.body.classList.toggle("drone-on", !!on);
    this.btnTour?.classList.toggle("on", !!on || document.body.classList.contains("tour-on"));
    this.el.drone.classList.toggle("live", !!on);
    if (on && preset) this.dronePreset(preset);
  }
  droneInfo(s) {
    const el = this.el;
    this.setText(el.drCs, s.cs || "");
    this.setText(el.drFl, s.fl || "");
    this.setText(el.drSub, s.sub || "");
    this.setText(el.drRoute, s.route || "");
  }
  droneChips(s) { this.setText(this.el.drC, s || ""); }
  dronePlace(s) { this.setText(this.el.drBelow, s || ""); }
  dronePreset(n) { this.el.drPre.forEach((b, i) => { const on = i + 1 === n; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }); }
  setLetterbox(on) { document.body.classList.toggle("tour-lb", on); }
  get letterbox() { return document.body.classList.contains("tour-lb"); }

  tag(s) { this.setText(this.el.shot, s || ""); }
  clock(s) { this.setText(this.el.clock, s || ""); }
  progress(f) { this.el.prog.style.transform = `scaleX(${Math.max(0, Math.min(1, f)).toFixed(3)})`; }

  /** lower third: {kick, title, title2, sub, route, chips} or null to hide */
  caption(c) {
    const el = this.el;
    if (!c) { el.cap.classList.remove("show"); return; }
    this.setText(el.kick, c.kick || "");
    this.setText(el.t, c.title || "");
    this.setText(el.t2, c.title2 || "");
    this.setText(el.s, c.sub || "");
    el.r.innerHTML = c.route ? `<span>${esc(c.route[0])}</span><i class="tr-path"><i></i></i><span>${esc(c.route[1])}</span>` : "";
    el.r.hidden = !c.route;
    this.setText(el.c, c.chips || "");
    el.cap.classList.remove("show");
    void el.cap.offsetWidth; // restart the reveal animation
    el.cap.classList.add("show");
  }
  chips(s) { this.setText(this.el.c, s || ""); }
  hideCaption() { this.el.cap.classList.remove("show"); }

  /** centred title card (destination during long flights) */
  title(t) {
    const el = this.el.title;
    if (!t) { el.classList.remove("show"); return; }
    el.querySelector("small").textContent = t.kick || "";
    el.querySelector("b").textContent = t.title || "";
    el.querySelector("span").textContent = t.sub || "";
    el.classList.add("show");
  }

  fade(on) { this.el.fade.classList.toggle("on", !!on); }
  flash() {
    const f = this.el.flash;
    f.classList.remove("go"); void f.offsetWidth; f.classList.add("go");
  }

  /** spotter indicator: {where, kind, cs, type, eta, frac, queue} */
  spot(s) {
    const el = this.el;
    if (!s) { el.spot.classList.remove("live"); return; }
    el.spot.classList.add("live");
    this.setText(el.spotWhere, s.where || "");
    this.setText(el.spotK, s.kind || "");
    this.setText(el.spotCs, s.cs || "");
    this.setText(el.spotTy, s.type || "");
    this.setText(el.spotEta, s.eta || "");
    el.spot.classList.toggle("now", !!s.now);
    el.spotBar.style.transform = `scaleX(${Math.max(0, Math.min(1, s.frac ?? 0)).toFixed(3)})`;
    this.setText(el.spotQ, s.queue || "");
  }
}
