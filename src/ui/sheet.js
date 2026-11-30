// Phone / tablet layout controller (self-installing; the desktop layout is untouched).
//
// Compact mode (portrait / landscape phones, coarse-pointer tablets, narrow windows) is decided
// here and published on <html> as data-m="bottom" (bottom sheets: portrait phones, narrow
// windows) or data-m="side" (a floating card at the bottom-left: landscape phones, tablets).
// src/ui/mobile.css keys every compact rule on it; data-touch marks a coarse primary pointer.
//
// Sheets: the flight card (#flight), the airport panel (#airport) and the near-me panel
// (#nm-panel) keep their own DOM and rendering (hud.js / flightCard.js / the add-on are not
// touched); this module wraps the existing elements. Drag the header (or the body while not
// expanded) between peek / half / full, fling to snap, drag below peek to close, tap the header
// to toggle. Only the most recently opened sheet shows; closing it brings back the one below.
//
// Layout published on <html> (custom properties, px):
//   --m-top    first free y below the top bar      --m-left  first free x (right of a side sheet)
//   --m-row    bottom of the airport-chip row      --m-floor bottom offset for floating controls
//              (dock, weather pill, drone panel): above a bottom sheet, else above the chip row
//   --m-drone  drone-cam panel height + gap while it shows (the weather pill stacks above it)
//   --m-dock   bottom offset of the dock (bottom mode: above every full-width row)
//   --m-rp     bottom offset of the replay scrubber (replay add-on) while it shows
// plus data-sheet (front sheet kind), data-snap (its state), data-m-row (chip row shown),
// data-m-rp / data-m-drone (scrubber / drone panel shown) and data-m-crowded / data-m-wx-crowded
// (an expanded sheet leaves no room for the dock / the weather pill: they hide).
import "./mobile.css";
import "./touch.js";

export const COMPACT_Q = "(max-width: 700px), (max-height: 500px) and (orientation: landscape), (pointer: coarse) and (max-width: 1100px)";
const BOTTOM_Q = "(max-width: 700px) and (orientation: portrait)";
const TOUCH_Q = "(pointer: coarse)";
const GAP = 8, ROW = 44, CREDITS = 16;

const SHEETS = [
  { kind: "flight", sel: "#flight", head: ".fc-head", peek: ".fc-route, .fc-noroute", scroller: ".fc-scroll", body: true,
    close: () => window.__radar?.api?.deselect?.() },
  { kind: "airport", sel: "#airport", head: "#airport > header", body: true,
    close: el => el.querySelector("#a-close")?.click() },
  { kind: "nearme", sel: "#nm-panel", head: ".nm-head", body: false, open: "half",
    close: el => el.querySelector('.nm-head [data-act="close"]')?.click() },
];
// taps on these keep their own meaning (no sheet toggle)
const INTERACTIVE = "button, a, input, select, textarea, summary, label, [role='button'], tr.click, [data-act], [tabindex]";

const html = document.documentElement;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const px = v => `${Math.round(v)}px`;

class Sheets {
  constructor() {
    this.mq = { compact: matchMedia(COMPACT_Q), bottom: matchMedia(BOTTOM_Q), touch: matchMedia(TOUCH_Q) };
    this.st = new Map();    // element -> sheet state { el, cfg, open, snap, vis, g }
    this.stack = [];        // open sheets, last = front
    this.mode = null;
    this.drag = null;
    this.pull = null;
    this.suppressUntil = 0;
    this.drone = false;
    this.frame = null;      // cached measurements of the last full layout (used while dragging)
    this.queued = 0;
    this.probe = document.createElement("div");
    this.probe.setAttribute("aria-hidden", "true");
    this.probe.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;"
      + "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
    document.body.appendChild(this.probe);
    for (const m of Object.values(this.mq)) m.addEventListener("change", () => this.applyMode());
    addEventListener("resize", () => this.queue());
    addEventListener("orientationchange", () => this.queue());
    this.applyMode();
    this.waitHud();
  }

  // ---------------------------------------------------------------- mode
  applyMode() {
    html.toggleAttribute("data-touch", this.mq.touch.matches);
    const mode = this.mq.compact.matches ? (this.mq.bottom.matches ? "bottom" : "side") : null;
    if (mode !== this.mode) {
      this.mode = mode;
      if (mode) html.dataset.m = mode;
      else {
        html.removeAttribute("data-m");
        for (const k of ["--m-top", "--m-left", "--m-row", "--m-floor", "--m-drone", "--m-dock", "--m-rp"]) html.style.removeProperty(k);
        for (const a of ["data-sheet", "data-snap", "data-m-row", "data-m-rp", "data-m-crowded", "data-m-wx-crowded", "data-m-drone"]) html.removeAttribute(a);
        for (const st of this.st.values()) this.unstyle(st);
      }
      this.placeLegend();
    }
    this.queue();
  }

  unstyle(st) {
    st.el.style.removeProperty("--sh-h");
    st.el.removeAttribute("data-snap");
    st.el.removeAttribute("data-m-back");
    st.el.classList.remove("m-drag");
  }

  /** compact: the altitude legend lives inside the (collapsed) Layers & time panel */
  placeLegend() {
    const lg = document.getElementById("legend"), body = document.getElementById("controls-body");
    if (!lg || !body) return;
    if (this.mode && lg.parentElement !== body) {
      this.legendHome = { parent: lg.parentElement, next: lg.nextSibling };
      body.appendChild(lg);
    } else if (!this.mode && this.legendHome && lg.parentElement === body) {
      const { parent, next } = this.legendHome;
      parent.insertBefore(lg, next && next.parentElement === parent ? next : null);
    }
  }

  safe() {
    const cs = getComputedStyle(this.probe);
    return { t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0, b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0 };
  }

  // ---------------------------------------------------------------- wiring
  waitHud() {
    const t0 = performance.now();
    const t = setInterval(() => {
      if (!this.hud && document.getElementById("flight")) this.installHud();
      // add-ons (tour) mount lazily; past ~2 min publish() looks the drone panel up on demand
      if ((this.hud && this.wrapInsets() && this.watchDrone()) || performance.now() - t0 > 120000) clearInterval(t);
    }, 150);
  }

  installHud() {
    this.hud = document.getElementById("hud");
    for (const cfg of SHEETS) { const el = document.querySelector(cfg.sel); if (el) this.track(el, cfg); }
    new MutationObserver(list => this.onMutations(list)).observe(this.hud, {
      subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["hidden", "data-flight"],
    });
    new MutationObserver(() => this.onBody()).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    // the top bar's height decides --m-top; the dock's height decides when floating controls fit
    const ro = new ResizeObserver(() => this.queue());
    for (const id of ["topbar", "addon-dock", "weather-slot"]) { const el = document.getElementById(id); if (el) ro.observe(el); }
    this.ro = ro;
    // a drag must not also click what it started on
    addEventListener("click", e => {
      if (performance.now() < this.suppressUntil && e.target.closest?.("[data-snap]")) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    addEventListener("pointermove", e => this.onMove(e), { passive: true });
    addEventListener("pointerup", e => this.onUp(e));
    addEventListener("pointercancel", e => this.onUp(e));
    // the expanded Layers & time panel takes the bottom-left corner: the chip row / weather pill step aside
    const controls = document.getElementById("controls");
    if (controls) {
      const sync = () => html.toggleAttribute("data-m-layers", !controls.classList.contains("collapsed"));
      new MutationObserver(sync).observe(controls, { attributes: true, attributeFilter: ["class"] });
      sync();
    }
    this.placeLegend();
    this.onBody();
    this.queue();
  }

  track(el, cfg) {
    if (this.st.has(el)) return;
    const st = { el, cfg, open: false, snap: "peek", vis: 0, g: null };
    this.st.set(el, st);
    el.addEventListener("pointerdown", e => this.onDown(e, st));
    el.addEventListener("wheel", e => this.onWheel(e, st), { passive: false });
    el.addEventListener("touchstart", e => this.onTouchStart(e, st), { passive: true });
    el.addEventListener("touchmove", e => this.onTouchMove(e, st), { passive: false });
    el.addEventListener("touchend", e => this.onTouchEnd(e, st));
    el.addEventListener("touchcancel", e => this.onTouchEnd(e, st));
    this.sync(st);
  }

  /** the app's camera framing reserves the side panels; in compact mode they are sheets */
  wrapInsets() {
    const cam = window.__radar?.ctx?.camCtl;
    if (!cam) return false;
    if (cam.__mInsets) return true;
    cam.__mInsets = true;
    const fly = cam.flyToAirport.bind(cam);
    cam.flyToAirport = (ap, opts = {}) => {
      this.userAirportAt = performance.now(); // a user-opened airport (chips, search, dots, boards)
      return fly(ap, this.mode ? this.insets(opts) : opts);
    };
    return true;
  }

  insets(opts) {
    if (this.mode === "bottom") return { ...opts, insetLeft: 0, insetRight: 0 };
    let left = 0;
    for (const st of this.st.values()) {
      if (st.el.hidden || st.el.hasAttribute("data-m-back")) continue;
      const r = st.el.getBoundingClientRect();
      if (r.width) left = Math.max(left, r.right + 12);
    }
    const dock = document.getElementById("addon-dock")?.getBoundingClientRect();
    return { ...opts, insetLeft: left, insetRight: dock?.width ? Math.max(0, innerWidth - dock.left + 8) : 0 };
  }

  /** the drone panel (tour add-on, mounted lazily) stacks the floating controls above it */
  watchDrone() {
    const el = document.querySelector("#tour-root .tr-drone");
    if (!el) return false;
    this.droneEl = el;
    this.ro?.observe(el);
    return true;
  }

  onBody() {
    const on = document.body.classList.contains("drone-on");
    if (on !== this.drone) {
      this.drone = on;
      // entering the drone cam: the flight sheet steps down to its peek so the view stays open
      const front = this.stack.at(-1);
      if (on && front?.cfg.kind === "flight" && front.snap !== "peek") this.setSnap(front, "peek");
      this.queue();
    }
  }

  onMutations(list) {
    for (const m of list) {
      if (m.type === "childList") {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          for (const cfg of SHEETS) if (n.matches(cfg.sel)) this.track(n, cfg);
        }
        const st = this.st.get(m.target);
        // a new airport rendered into an open panel (also one re-opened mid close-animation) starts
        // over at its peek and comes to the front
        if (st?.open && st.cfg.kind === "airport" && m.addedNodes.length) { st.snap = "peek"; this.scrollTop(st); this.raise(st); }
        continue;
      }
      const st = this.st.get(m.target);
      if (!st) continue;
      if (m.attributeName === "data-flight" && st.open && m.oldValue !== st.el.getAttribute("data-flight")) this.front(st);
    }
    for (const st of this.st.values()) this.sync(st);
    this.queue();
  }

  sync(st) {
    const shown = st.el.isConnected && !st.el.hidden;
    if (shown && !st.open) {
      st.open = true;
      st.snap = st.cfg.open || "peek";
      if (st.cfg.kind === "flight" || st.cfg.kind === "airport") this.scrollTop(st);
      this.raise(st);
    } else if (!shown && st.open) {
      st.open = false;
      this.stack = this.stack.filter(s => s !== st);
      if (this.drag?.st === st) this.endDrag(true);
      st.el.removeAttribute("data-m-back");
    }
  }

  front(st) {
    this.stack = this.stack.filter(s => s !== st);
    this.stack.push(st);
    this.queue();
  }

  /** a newly shown sheet comes to the front, except an airport the camera merely passed near
   *  (the app's automatic focus): that one waits behind the flight the user is looking at */
  raise(st) {
    const top = this.stack.at(-1);
    const auto = st.cfg.kind === "airport" && performance.now() - (this.userAirportAt ?? -1e9) > 1500;
    if (!auto || !top || top === st) { this.front(st); return; }
    this.stack = this.stack.filter(s => s !== st);
    this.stack.splice(this.stack.length - 1, 0, st);
    this.queue();
  }

  setSnap(st, snap) {
    st.snap = snap;
    if (snap === "peek") this.scrollTop(st);
    this.queue();
  }

  scrollTop(st) {
    const sc = st.cfg.scroller ? st.el.querySelector(st.cfg.scroller) : st.el;
    if (sc) sc.scrollTop = 0;
  }

  // ---------------------------------------------------------------- layout
  queue() {
    if (this.queued) return;
    this.queued = requestAnimationFrame(() => { this.queued = 0; this.layout(); });
  }

  layout() {
    if (!this.mode || !this.hud) return;
    const H = innerHeight, sa = this.safe();
    const tb = document.getElementById("topbar")?.getBoundingClientRect();
    const top = Math.round((tb?.height ? tb.bottom : sa.t + GAP + 52) + GAP);
    const front = this.stack.at(-1) || null;
    for (const st of this.st.values()) {
      const back = st.open && st !== front;
      if (st.el.hasAttribute("data-m-back") !== back) st.el.toggleAttribute("data-m-back", back);
      if (!st.open) { st.el.removeAttribute("data-snap"); continue; }
    }
    this.frame = { H, sa, top };
    if (front) {
      front.g = this.geom(front);
      if (front.snap === "half" && !front.g.half) front.snap = "full";
      if (this.drag?.st !== front) front.vis = front.g[front.snap];
      front.el.style.setProperty("--sh-h", px(front.vis));
      if (front.el.dataset.snap !== front.snap) front.el.dataset.snap = front.snap;
    }
    this.publish(front);
  }

  /** publishes the floating-control layout for the current front sheet (cheap: used per drag move) */
  publish(front) {
    const { H, sa, top } = this.frame;
    const bottom = this.mode === "bottom";
    const rowB = sa.b + CREDITS;
    const rowShown = !(bottom && front) && !this.drone;
    // bottom-up stack: [sheet (bottom mode) | chip row] -> replay scrubber -> drone panel -> dock / weather
    let floor = bottom && front ? front.vis + GAP : rowShown ? rowB + ROW + GAP : rowB;
    // replay scrubber (replay add-on): while live it is only an offer to rewind, so it steps aside for
    // a bottom sheet and for the drone cam; while replaying it always shows
    const rp = document.getElementById("replay-bar");
    let rpShown = false;
    if (rp && !rp.hidden) {
      if (rp !== this.replayEl) { this.replayEl = rp; this.ro?.observe(rp); this.rpMo?.disconnect(); (this.rpMo = new MutationObserver(() => this.queue())).observe(rp, { attributes: true, attributeFilter: ["class", "hidden"] }); }
      rpShown = !(rp.classList.contains("is-live") && ((bottom && front) || this.drone));
    }
    if (rpShown) { html.style.setProperty("--m-rp", px(floor)); floor += rp.offsetHeight + GAP; }
    let left = sa.l + GAP;
    if (!bottom && front) {
      const r = front.el.getBoundingClientRect();
      if (r.width) left = Math.round(r.right + GAP);
    }
    // the drone panel shows above a peeking flight sheet (or the chip row)
    if (this.drone && !this.droneEl) this.watchDrone();
    const droneShown = this.drone && !(bottom && front && front.snap !== "peek" && !(this.drag?.st === front));
    const droneH = droneShown && this.droneEl ? this.droneEl.offsetHeight : 0;
    const drone = droneH ? droneH + GAP : 0;
    // full-width rows (bottom mode) lift the dock; side-mode rows stop short of the dock column
    const dock = bottom ? floor + drone : rowShown ? rowB + ROW + GAP : rowB;
    const dockH = Math.max(document.getElementById("addon-dock")?.offsetHeight || 0, 52);
    const wxH = Math.max(document.getElementById("weather-slot")?.offsetHeight || 0, 44);
    const set = (k, v) => { const s = px(v); if (html.style.getPropertyValue(k) !== s) html.style.setProperty(k, s); };
    set("--m-top", top); set("--m-left", left); set("--m-row", rowB); set("--m-floor", floor); set("--m-drone", drone); set("--m-dock", dock);
    if (front) { html.dataset.sheet = front.cfg.kind; html.dataset.snap = front.snap; }
    else { html.removeAttribute("data-sheet"); html.removeAttribute("data-snap"); }
    html.toggleAttribute("data-m-row", rowShown);
    html.toggleAttribute("data-m-rp", rpShown);
    html.toggleAttribute("data-m-crowded", H - dock - dockH < top + GAP);
    html.toggleAttribute("data-m-wx-crowded", H - floor - drone - wxH < top + GAP);
    html.toggleAttribute("data-m-drone", droneShown);
  }

  /** snap heights for a sheet: { peek, half (null = two states), full } */
  geom(st) {
    const { H, sa, top } = this.frame;
    const bottom = this.mode === "bottom";
    const full = Math.max(160, H - top - (bottom ? 0 : sa.b + GAP));
    const peek = clamp(this.measurePeek(st), 64, Math.round(full * 0.5));
    let half = Math.round(bottom ? H * 0.52 : full * 0.62);
    if (half < peek + 56 || half > full - 56) half = null;
    return { peek, half, full };
  }

  measurePeek(st) {
    const el = st.el, cfg = st.cfg;
    const head = el.querySelector(cfg.head);
    const target = (cfg.peek && el.querySelector(cfg.peek)) || head;
    if (!target) return 96;
    const r = el.getBoundingClientRect();
    let b = target.getBoundingClientRect().bottom - r.top;
    if (target !== head) { const sc = cfg.scroller ? el.querySelector(cfg.scroller) : el; b += sc?.scrollTop || 0; }
    const foot = cfg.foot && el.querySelector(cfg.foot);
    const cs = getComputedStyle(el);
    b += (foot?.offsetHeight || 0) + (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    return Math.round(b);
  }

  // ---------------------------------------------------------------- gestures
  isFront(st) { return !!this.mode && st.open && st === this.stack.at(-1); }

  onDown(e, st) {
    if (!this.isFront(st) || this.drag || (e.pointerType === "mouse" && e.button !== 0)) return;
    const head = !!e.target.closest?.(st.cfg.head) || e.clientY - st.el.getBoundingClientRect().top < 18;
    if (!head && !(st.cfg.body && st.snap !== "full")) return;
    this.drag = { st, id: e.pointerId, x0: e.clientX, y0: e.clientY, v0: st.vis, active: false, head, target: e.target, samples: [] };
  }

  onMove(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    if (!d.active) {
      const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { this.drag = null; return; } // horizontal: not ours
      if (Math.abs(dy) < 7) return;
      d.active = true;
      d.y0 = e.clientY; d.v0 = d.st.vis;
      try { d.st.el.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      d.st.el.classList.add("m-drag");
      html.classList.add("m-dragging");
    }
    this.dragTo(e.clientY, e.timeStamp);
  }

  /** y: pointer position; t: the input event's own timestamp (a busy main thread delivers moves
   *  late and coalesced, so processing time would understate a fling) */
  dragTo(y, t = performance.now()) {
    const d = this.drag, st = d.st, g = st.g;
    if (!g) return;
    let v = d.v0 - (y - d.y0);
    if (v > g.full) v = g.full + (v - g.full) * 0.2;           // rubber band at the top
    if (v < g.peek) v = g.peek - (g.peek - v) * 0.6;            // and below the peek (-> close)
    v = Math.max(24, Math.round(v));
    st.vis = v;
    st.el.style.setProperty("--sh-h", px(v));
    if (!(t > 0)) t = performance.now();
    d.samples.push([t, y]);
    while (d.samples.length > 2 && t - d.samples[0][0] > 120) d.samples.shift();
    this.publish(st);
  }

  onUp(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    if (!d.active) {
      this.drag = null;
      if (e.type === "pointerup") this.tap(d);
      return;
    }
    this.endDrag(false);
  }

  endDrag(cancelled) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    const st = d.st, g = st.g;
    st.el.classList.remove("m-drag");
    html.classList.remove("m-dragging");
    this.suppressUntil = performance.now() + 400;
    if (cancelled || !g || !st.open) { this.queue(); return; }
    const s = d.samples, a = s[0], b = s.at(-1);
    const v = a && b && b[0] - a[0] > 8 ? (a[1] - b[1]) / (b[0] - a[0]) : 0; // px / ms, + = growing
    if (st.vis < g.peek - 64 || (st.vis < g.peek - 16 && v < -0.5)) {
      // pulled down past the peek: close (the panel's own close action keeps the app in sync)
      try { st.cfg.close(st.el); } catch (err) { console.warn("[sheet] close", err); }
      this.queue();
      return;
    }
    const states = [["peek", g.peek], ["half", g.half], ["full", g.full]].filter(x => x[1]);
    let pick;
    if (v > 0.45) pick = states.find(x => x[1] > st.vis + 8) || states.at(-1);
    else if (v < -0.45) pick = [...states].reverse().find(x => x[1] < st.vis - 8) || states[0];
    else pick = states.reduce((p, x) => (Math.abs(x[1] - st.vis) < Math.abs(p[1] - st.vis) ? x : p));
    this.setSnap(st, pick[0]);
  }

  /** a tap without a drag: header toggles peek <-> half (full -> half); peeking content expands */
  tap(d) {
    const st = d.st;
    if (!this.isFront(st) || d.target.closest?.(INTERACTIVE)) return;
    const half = st.g?.half ? "half" : "full";
    if (d.head) this.setSnap(st, st.snap === "peek" ? half : st.snap === "full" ? half : "peek");
    else if (st.snap === "peek") this.setSnap(st, half);
  }

  onWheel(e, st) {
    if (!this.isFront(st) || st.snap === "full" || e.deltaY <= 0 || e.ctrlKey) return;
    e.preventDefault();
    const now = performance.now();
    if (now - (this.wheelT || 0) < 350) return;
    this.wheelT = now;
    this.setSnap(st, st.snap === "peek" && st.g?.half ? "half" : "full");
  }

  // expanded sheets scroll natively; pulling down at the top of the content shrinks the sheet
  scroller(st) { return st.cfg.scroller ? st.el.querySelector(st.cfg.scroller) : st.el; }

  onTouchStart(e, st) {
    this.pull = null;
    if (!this.isFront(st) || st.snap !== "full" || this.drag || e.touches.length !== 1) return;
    const sc = this.scroller(st), t = e.touches[0];
    if (!sc || !sc.contains(e.target) || e.target.closest?.(st.cfg.head)) return;
    this.pull = { st, sc, id: t.identifier, y0: t.clientY, x0: t.clientX, top: sc.scrollTop };
  }

  onTouchMove(e, st) {
    const p = this.pull;
    if (!p || p.st !== st) return;
    const t = [...e.changedTouches].find(x => x.identifier === p.id);
    if (!t) return;
    const dy = t.clientY - p.y0;
    if (!this.drag) {
      if (p.top > 0 || p.sc.scrollTop > 0 || dy < 0 || e.touches.length > 1) { if (Math.abs(dy) > 6 || p.sc.scrollTop > 0) this.pull = null; return; }
      if (e.cancelable) e.preventDefault(); // at the top, pulling down: the sheet takes it
      if (dy < 7) return;
      this.drag = { st, id: "touch", x0: p.x0, y0: t.clientY, v0: st.vis, active: true, head: false, target: e.target, samples: [] };
      st.el.classList.add("m-drag");
      html.classList.add("m-dragging");
    }
    if (this.drag?.id !== "touch") return;
    if (e.cancelable) e.preventDefault();
    this.dragTo(t.clientY, e.timeStamp);
  }

  onTouchEnd(e, st) {
    if (this.pull?.st !== st) return;
    this.pull = null;
    if (this.drag?.id === "touch") this.endDrag(e.type === "touchcancel");
  }
}

if (typeof window !== "undefined" && !window.__sheets) window.__sheets = new Sheets();
