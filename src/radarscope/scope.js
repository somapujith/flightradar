// Classic ATC radar scope (PPI) rendered with canvas 2D.
// - static layer (background, rings, rose, video map) is cached in an offscreen canvas and only
//   redrawn when centre / range / rotation / size / theme change
// - the sweep is a pre-rendered sprite rotated each frame
// - targets are "painted" (position + data block sampled) only when the sweep passes their bearing;
//   between paints the blip fades like P7 phosphor and keeps a short history trail
const D2R = Math.PI / 180, TAU = Math.PI * 2;
const KT = 1.943844;          // m/s -> knots
const FPM = 196.8504;         // m/s -> ft/min
const RANGES = [5, 10, 25, 50, 100, 250];
const RING_STEP = { 5: 1, 10: 2, 25: 5, 50: 10, 100: 25, 250: 50 };
const SWEEPS = [2.4, 4.8, 12];
const HIST = 7;
const MAX_LABELS = 512;
const EMERG = { 7500: "HIJK", 7600: "RDOF", 7700: "EMRG" };
const LABEL_MODES = ["full", "min", "off"];
const CENTERS = ["auto", "cam", "sel"];
const THEME_ORDER = ["green", "amber", "blue"];
const FONT = '"JetBrains Mono", Consolas, "SFMono-Regular", ui-monospace, monospace';
const LS_KEY = "radarscope.v1";
const SLOTS = [[0.71, -0.71], [0.71, 0.71], [-0.71, -0.71], [-0.71, 0.71], [1, 0], [-1, 0], [0, -1], [0, 1]];

const THEMES = {
  green: { name: "P7 GRN", bg0: "#062614", bg1: "#010703", grid: [70, 220, 120], prim: [120, 255, 160], gnd: [60, 165, 100], text: [150, 255, 185], sweep: [90, 255, 150], sel: [235, 255, 240], emerg: [255, 70, 70], climb: null, desc: null },
  amber: { name: "AMBER", bg0: "#251503", bg1: "#070400", grid: [230, 160, 50], prim: [255, 196, 70], gnd: [190, 125, 40], text: [255, 210, 120], sweep: [255, 175, 45], sel: [255, 248, 225], emerg: [255, 70, 70], climb: null, desc: null },
  blue: { name: "MODERN", bg0: "#0b1d33", bg1: "#02070e", grid: [100, 150, 200], prim: [94, 231, 255], gnd: [140, 156, 182], text: [210, 238, 255], sweep: [94, 200, 255], sel: [255, 209, 102], emerg: [255, 80, 80], climb: [125, 255, 170], desc: [255, 175, 110] },
};
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const pad3 = n => String(Math.max(0, n)).padStart(3, "0");
const esc = s => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

const ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9.2"/><circle cx="12" cy="12" r="4.6" opacity=".5"/><path d="M12 2.8v2M12 19.2v2M2.8 12h2M19.2 12h2" opacity=".5"/><path class="sw" d="M12 12 18.5 5.5"/><circle cx="15.6" cy="9.4" r="1.3" fill="currentColor" stroke="none"/></svg>`;

const SCAN_DT = 1 / 18; // s between target scans

function loadSettings() {
  const d = { open: false, min: false, x: null, y: null, size: 360, range: 25, northUp: true, theme: "green", center: "auto", labels: "full", trails: true, sweep: 4.8, follow: false, moved: false };
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY) || "{}");
    for (const k of Object.keys(d)) if (s[k] !== undefined && typeof s[k] === typeof d[k]) d[k] = s[k];
    // keep a position the user dragged to; x 394 / no "moved" flag = the old auto default (it sat
    // exactly where the traffic explorer drawer opens), which is recomputed instead
    if (Number.isFinite(s.x) && Number.isFinite(s.y) && (s.moved || s.x !== 394)) { d.x = s.x; d.y = s.y; d.moved = true; }
  } catch { /* storage unavailable */ }
  if (!RANGES.includes(d.range)) d.range = 25;
  if (!THEMES[d.theme]) d.theme = "green";
  if (!CENTERS.includes(d.center)) d.center = "auto";
  if (!LABEL_MODES.includes(d.labels)) d.labels = "full";
  if (!SWEEPS.includes(d.sweep)) d.sweep = 4.8;
  return d;
}

export class RadarScope {
  constructor(radar) {
    this.R = radar;
    this.s = loadSettings();
    this.tracks = new Map();
    this.list = [];            // visible tracks this frame (reused)
    this.rects = new Float32Array(MAX_LABELS * 4);
    this.sw = 0; this.swPrev = 0; this.lastT = 0;
    this.statKey = { S: 0, dpr: 0, theme: "", range: 0, rot: NaN, lat: NaN, lon: NaN, ap: null, nu: null };
    this.apCache = { lat: NaN, lon: NaN, range: 0, list: [] };
    this.cLat = 0; this.cLon = 0; this.rot = 0; this.cLabel = "";
    this.hoverId = null; this.mouse = null; this.lastLayout = 0; this.layoutDirty = true; this.lastFoot = 0; this.tipT = 0;
    this.raf = 0;
    this.clutter = new Float32Array(180 * 3);
    for (let i = 0; i < 180; i++) {
      this.clutter[i * 3] = Math.random() * TAU;
      this.clutter[i * 3 + 1] = Math.pow(Math.random(), 1.8);
      this.clutter[i * 3 + 2] = 0.25 + Math.random() * 0.75;
    }
    this.layoutCmp = (a, b) => b.prio - a.prio;
    this.loop = t => { this.raf = requestAnimationFrame(this.loop); this.frame(t); };
    this.buildDom();
    this.setTheme(this.s.theme);
    this.applySize();
    this.mountToggle();
    this.hookApi();
    this.setOpen(this.s.open, true);
    addEventListener("resize", () => this.clampPos());
  }

  // ------------------------------------------------------------------ DOM / UI
  buildDom() {
    const p = document.createElement("div");
    p.className = "rsc-panel";
    p.innerHTML = `
      <div class="rsc-head" title="Drag to move">
        <i class="rsc-live"></i>
        <div class="rsc-title"><b>ASR</b> RADAR SCOPE <small></small></div>
        <button class="rsc-ib" data-act="min" title="Collapse">&#8211;</button>
        <button class="rsc-ib" data-act="close" title="Close">&#10005;</button>
      </div>
      <div class="rsc-tools">
        <span class="rsc-rng" title="Range (mouse wheel on scope)"><button data-act="rng-">&#8722;</button><span></span><button data-act="rng+">+</button></span>
        <button class="rsc-chip" data-act="orient" title="North-up / heading-up"></button>
        <button class="rsc-chip" data-act="center" title="Centre: focused airport / camera / selected aircraft"></button>
        <button class="rsc-chip" data-act="labels" title="Data blocks"></button>
        <button class="rsc-chip" data-act="trails" title="History trails + 1-min vectors">HIST</button>
        <button class="rsc-chip" data-act="follow" title="Clicking a blip also follows it with the camera">FOLLOW</button>
        <button class="rsc-chip" data-act="sweep" title="Antenna rotation period"></button>
        <button class="rsc-chip" data-act="theme" title="Display colour"></button>
      </div>
      <div class="rsc-body">
        <div class="rsc-scope"><canvas></canvas></div>
        <div class="rsc-tip" hidden></div>
        <div class="rsc-grip" title="Resize"></div>
      </div>
      <div class="rsc-foot"><span class="rsc-stat"></span><span class="rsc-alert"></span><span class="rsc-cur"></span></div>`;
    (document.getElementById("hud") || document.body).appendChild(p);
    this.el = p;
    const q = s => p.querySelector(s);
    this.elTitle = q(".rsc-title small");
    this.elRng = q(".rsc-rng span");
    this.elBody = q(".rsc-body");
    this.elScope = q(".rsc-scope");
    this.cv = q("canvas");
    this.g = this.cv.getContext("2d");
    this.elTip = q(".rsc-tip");
    this.elStat = q(".rsc-stat");
    this.elAlert = q(".rsc-alert");
    this.elCur = q(".rsc-cur");
    this.btn = {};
    for (const b of p.querySelectorAll("[data-act]")) this.btn[b.dataset.act] = b;
    this.stat = document.createElement("canvas");
    this.sg = this.stat.getContext("2d");
    this.swc = document.createElement("canvas");
    this.swg = this.swc.getContext("2d");
    this.sprites = {};

    p.addEventListener("click", e => {
      const b = e.target.closest("[data-act]");
      if (b) this.action(b.dataset.act);
    });
    this.initDrag(q(".rsc-head"));
    this.initResize(q(".rsc-grip"));
    this.initScopeInput();
    this.refreshTools();
  }

  action(a) {
    const s = this.s;
    const ri = RANGES.indexOf(s.range);
    switch (a) {
      case "rng-": s.range = RANGES[Math.max(0, ri - 1)]; break;
      case "rng+": s.range = RANGES[Math.min(RANGES.length - 1, ri + 1)]; break;
      case "orient": s.northUp = !s.northUp; break;
      case "center": s.center = CENTERS[(CENTERS.indexOf(s.center) + 1) % CENTERS.length]; break;
      case "labels": s.labels = LABEL_MODES[(LABEL_MODES.indexOf(s.labels) + 1) % LABEL_MODES.length]; break;
      case "trails": s.trails = !s.trails; break;
      case "follow": s.follow = !s.follow; break;
      case "sweep": s.sweep = SWEEPS[(SWEEPS.indexOf(s.sweep) + 1) % SWEEPS.length]; break;
      case "theme": this.setTheme(THEME_ORDER[(THEME_ORDER.indexOf(s.theme) + 1) % THEME_ORDER.length]); break;
      case "min": s.min = !s.min; this.el.classList.toggle("rsc-min", s.min); this.updateRunning(); this.clampPos(); break;
      case "close": this.setOpen(false); return;
      default: return;
    }
    this.layoutDirty = true;
    this.refreshTools();
    this.save();
  }

  refreshTools() {
    const s = this.s, b = this.btn;
    this.elRng.textContent = `${s.range} NM`;
    b.orient.textContent = s.northUp ? "N-UP" : "HDG-UP";
    b.orient.classList.toggle("on", !s.northUp);
    b.center.textContent = `CTR ${s.center.toUpperCase()}`;
    b.labels.textContent = `TAG ${s.labels.toUpperCase()}`;
    b.labels.classList.toggle("on", s.labels !== "off");
    b.trails.classList.toggle("on", s.trails);
    b.follow.classList.toggle("on", s.follow);
    b.sweep.textContent = `⟳ ${s.sweep}s`;
    b.theme.textContent = THEMES[s.theme].name;
    b["rng-"].disabled = s.range === RANGES[0];
    b["rng+"].disabled = s.range === RANGES[RANGES.length - 1];
    b.min.innerHTML = s.min ? "&#9634;" : "&#8211;";
    b.min.title = s.min ? "Expand" : "Collapse";
  }

  save() { try { localStorage.setItem(LS_KEY, JSON.stringify(this.s)); } catch { /* storage unavailable */ } }

  setTheme(name) {
    this.s.theme = name;
    const t = THEMES[name];
    this.el.dataset.theme = name;
    this.th = {
      ...t,
      cPrim: rgba(t.prim, 1), cGnd: rgba(t.gnd, 1), cSel: rgba(t.sel, 1), cEm: rgba(t.emerg, 1),
      cClimb: t.climb ? rgba(t.climb, 1) : null, cDesc: t.desc ? rgba(t.desc, 1) : null,
      cText: rgba(t.text, 0.92), cTextGnd: rgba(t.gnd, 0.95), cLeader: rgba(t.text, 0.45),
      cVec: rgba(t.prim, 0.55), cClutter: rgba(t.sweep, 1),
    };
    // glow sprites (blip bloom) per colour
    for (const k of ["prim", "gnd", "sel", "emerg", "climb", "desc"]) {
      const c = t[k] || t.prim;
      const cv = this.sprites[k] || document.createElement("canvas");
      cv.width = cv.height = 32;
      const g = cv.getContext("2d");
      g.clearRect(0, 0, 32, 32);
      const gr = g.createRadialGradient(16, 16, 0, 16, 16, 16);
      gr.addColorStop(0, rgba(c, 0.95)); gr.addColorStop(0.25, rgba(c, 0.45)); gr.addColorStop(1, rgba(c, 0));
      g.fillStyle = gr; g.fillRect(0, 0, 32, 32);
      this.sprites[k] = cv;
    }
    this.statKey.theme = "";
    this.swS = 0;
  }

  applySize() {
    const S = this.S = Math.round(clamp(this.s.size, 240, 760));
    this.elBody.style.width = this.elBody.style.height = `${S}px`;
    this.elScope.style.width = this.elScope.style.height = `${S}px`;
    // pin the panel to the scope's width (tool chips wrap) so it never grows wider than the scope
    this.el.style.width = `${S + 22}px`;
    this.statKey.S = 0;
    this.clampPos();
  }

  ensureCanvas() {
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const S = this.S, W = Math.round(S * dpr);
    if (this.cv.width !== W || this.dpr !== dpr) {
      this.dpr = dpr;
      this.cv.width = this.cv.height = W;
      this.stat.width = this.stat.height = W;
      this.swc.width = this.swc.height = W;
      this.statKey.S = 0; this.swS = 0;
    }
    if (this.swS !== S) this.drawSweepSprite();
    const fs = S < 330 ? 9 : S < 480 ? 10 : 11;
    if (this.fs !== fs) {
      this.fs = fs;
      this.g.font = `600 ${fs}px ${FONT}`;
      this.charW = this.g.measureText("0").width || fs * 0.6;
      this.lineH = fs + 2;
      this.layoutDirty = true;
    }
  }

  mountToggle() {
    const make = cls => {
      const b = document.createElement("button");
      b.className = cls; b.title = "Radar scope (PPI)"; b.innerHTML = ICON;
      b.addEventListener("click", () => this.setOpen(!this.s.open));
      return b;
    };
    let n = 0;
    const tryDock = () => {
      const dock = document.getElementById("addon-dock");
      if (dock) { this.toggleBtn = make("rsc-dockbtn"); dock.appendChild(this.toggleBtn); }
      else if (++n < 12) { setTimeout(tryDock, 250); return; }
      else { this.toggleBtn = make("rsc-fab"); (document.getElementById("hud") || document.body).appendChild(this.toggleBtn); }
      this.toggleBtn.classList.toggle("on", this.s.open);
    };
    tryDock();
  }

  hookApi() {
    const api = this.R.api;
    if (!api?.on) return;
    api.on("select", () => { this.layoutDirty = true; });
    api.on("focus", () => { this.statKey.ap = undefined; });
    api.on("mode", () => { this.tracks.clear(); this.layoutDirty = true; });
  }

  setOpen(open, initial) {
    this.s.open = !!open;
    this.el.hidden = !this.s.open;
    this.el.classList.toggle("rsc-min", this.s.min);
    this.toggleBtn?.classList.toggle("on", this.s.open);
    if (this.s.open) this.clampPos();
    this.updateRunning();
    if (!initial) this.save();
  }

  updateRunning() {
    const run = this.s.open && !this.s.min;
    if (run && !this.raf) { this.lastT = 0; this.tracks.clear(); this.raf = requestAnimationFrame(this.loop); }
    else if (!run && this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    if (!run) this.elTip.hidden = true;
  }

  clampPos() {
    if (this.el.hidden) return;
    const w = this.el.offsetWidth || this.S + 22, h = this.el.offsetHeight || this.S + 110;
    let { x, y } = this.s;
    if (x !== null && y !== null) {
      // user position: may hang partly off-screen, but always keep the header reachable
      x = clamp(x, 4 - w * 0.6, innerWidth - w * 0.4);
      y = clamp(y, 4, innerHeight - 40);
      this.s.x = Math.round(x); this.s.y = Math.round(y);
    } else ({ x, y } = this.defaultPos(w, h));
    this.pos = { x: Math.round(x), y: Math.round(y) };
    this.el.style.left = `${this.pos.x}px`; this.el.style.top = `${this.pos.y}px`;
  }

  /**
   * Default spot: bottom-left, in the left HUD column just above the "Layers & time" panel. The
   * traffic explorer drawer docks to the right of the flight card and the airport / weather column
   * sits on the right, so this is the one corner neither of them opens into. Fully inside the viewport.
   */
  defaultPos(w, h) {
    const W = innerWidth, H = innerHeight;
    const r = id => { const el = document.getElementById(id); if (!el || el.hidden) return null; const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 ? b : null; };
    const ctl = r("controls"), col = r("left-col");
    const x = ctl?.left ?? col?.left ?? 12;
    const bottom = ctl ? ctl.top - 10 : H - 104;
    return { x: clamp(x, 4, Math.max(4, W - w - 4)), y: clamp(bottom - h, 76, Math.max(76, H - h - 4)) };
  }

  initDrag(head) {
    let st = null;
    head.addEventListener("pointerdown", e => {
      if (e.button !== 0 || e.target.closest("button")) return;
      st = { px: e.clientX, py: e.clientY, x: this.pos?.x ?? this.s.x ?? 12, y: this.pos?.y ?? this.s.y ?? 76 };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener("pointermove", e => {
      if (!st) return;
      this.s.x = st.x + e.clientX - st.px; this.s.y = st.y + e.clientY - st.py; this.s.moved = true;
      this.clampPos();
    });
    const end = () => { if (st) { st = null; this.save(); } };
    head.addEventListener("pointerup", end);
    head.addEventListener("pointercancel", end);
  }

  initResize(grip) {
    let st = null;
    grip.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      e.stopPropagation();
      st = { px: e.clientX, py: e.clientY, size: this.S };
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener("pointermove", e => {
      if (!st) return;
      const d = Math.max(e.clientX - st.px, e.clientY - st.py);
      const max = Math.max(240, Math.min(760, innerHeight - 150, innerWidth - 40));
      this.s.size = clamp(st.size + d, 240, max);
      this.applySize();
    });
    const end = () => { if (st) { st = null; this.save(); } };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }

  initScopeInput() {
    const cv = this.cv;
    cv.addEventListener("wheel", e => {
      e.preventDefault(); e.stopPropagation();
      this.action(e.deltaY > 0 ? "rng+" : "rng-");
    }, { passive: false });
    cv.addEventListener("pointermove", e => {
      const r = cv.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
      this.updateHover();
    });
    cv.addEventListener("pointerleave", () => { this.mouse = null; this.hoverId = null; this.elTip.hidden = true; this.elCur.textContent = ""; });
    cv.addEventListener("click", e => {
      const r = cv.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
      this.updateHover();
      if (this.hoverId) this.selectId(this.hoverId, this.s.follow);
    });
    cv.addEventListener("dblclick", e => { e.preventDefault(); if (this.hoverId) this.selectId(this.hoverId, true); });
    cv.addEventListener("contextmenu", e => {
      e.preventDefault();
      if (this.R.api?.deselect) this.R.api.deselect();
      else if (this.R.ctx.layer) this.R.ctx.layer.selectedId = null;
    });
  }

  selectId(id, follow) {
    const api = this.R.api;
    if (api?.select) api.select(id, !!follow);
    else this.R.ctx.layer.selectedId = id;
    this.layoutDirty = true;
  }

  selectedId() {
    const R = this.R;
    return R.api?.selected ?? R.state?.selected ?? R.ctx.layer?.selectedId ?? null;
  }

  // ------------------------------------------------------------------ hover / tooltip
  updateHover() {
    const m = this.mouse;
    if (!m) return;
    const S = this.S, c = S / 2, R = c - 2;
    const k = R / this.s.range;
    // cursor readout (bearing / range from the scope centre)
    const ex = (m.x - c) / k, ny = (c - m.y) / k;
    const dist = Math.hypot(ex, ny);
    if (dist <= this.s.range * 1.0001) {
      const brg = ((Math.atan2(ex, ny) / D2R + this.rot) % 360 + 360) % 360;
      this.elCur.textContent = `${pad3(Math.round(brg) % 360)}° / ${dist.toFixed(dist < 10 ? 1 : 0)} NM`;
    } else this.elCur.textContent = "";
    let best = null, bd = 12 * 12;
    for (const tr of this.list) {
      const dx = tr.sx - m.x, dy = tr.sy - m.y, d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = tr; }
    }
    const id = best ? best.id : null;
    if (id !== this.hoverId) { this.hoverId = id; this.layoutDirty = true; }
    this.cv.style.cursor = id ? "pointer" : "crosshair";
    if (!best) { this.elTip.hidden = true; return; }
    this.tipT = performance.now();
    const e = this.R.ctx.layer.entries.get(id);
    const meta = e?.ac?.meta || {};
    const alt = best.gnd ? "GND" : `${Math.round(best.alt).toLocaleString("en-US")} ft`;
    const vs = best.gnd ? "" : ` · ${best.vs > 0 ? "+" : ""}${Math.round(best.vs * FPM / 50) * 50} fpm`;
    const route = meta.from || meta.to ? `<div>${esc(meta.from || "???")} → ${esc(meta.to || "???")}</div>` : "";
    const em = best.em ? `<div class="em">SQUAWK ${esc(meta.sq)} · ${{ HIJK: "HIJACK", RDOF: "RADIO FAILURE", EMRG: "EMERGENCY" }[best.em]}</div>` : "";
    this.elTip.innerHTML = `<b>${esc(best.cs)}</b> <span class="d">${esc(meta.type || "")}${meta.reg ? " · " + esc(meta.reg) : ""}</span>${route}
      <div>${alt}${vs}</div><div>${Math.round(best.gs)} kt · HDG ${pad3(Math.round(best.hdg || 0) % 360)}${meta.sq && !best.em ? " · SQ " + esc(meta.sq) : ""}</div>${em}
      <div class="h">click select · dbl-click follow · right-click clear</div>`;
    this.elTip.hidden = false;
    const tw = this.elTip.offsetWidth, th = this.elTip.offsetHeight;
    let x = best.sx + 14, y = best.sy + 14;
    if (x + tw > S) x = best.sx - tw - 14;
    if (y + th > S) y = best.sy - th - 14;
    this.elTip.style.left = `${Math.max(0, x)}px`; this.elTip.style.top = `${Math.max(0, y)}px`;
  }

  // ------------------------------------------------------------------ centre / orientation
  resolveCenter() {
    const { state, ctx, viewer } = this.R;
    const mode = this.s.center;
    let lat = null, lon = null, label = "", selHdg = null;
    const sel = this.selectedId();
    if (mode === "sel" && sel) {
      const e = ctx.layer.entries.get(sel);
      if (e && e.lat !== undefined) { lat = e.lat; lon = e.lon; label = (e.ac?.meta?.cs || sel).toUpperCase(); selHdg = e.hdg || 0; }
    }
    if (lat === null && mode !== "cam" && state.focusAirport) {
      const ap = state.focusAirport;
      lat = ap.lat; lon = ap.lon; label = ap.icao || ap.iata || "";
    }
    if (lat === null) {
      const fp = ctx.apMgr?.focusPoint;
      if (fp) { lat = fp.lat; lon = fp.lon; label = "CAM"; }
      else { lat = this.cLat; lon = this.cLon; label = "CAM"; }
    }
    this.cLat = lat; this.cLon = lon;
    if (label !== this.cLabel) { this.cLabel = label; this.elTitle.textContent = label; }
    let rot = 0;
    if (!this.s.northUp) {
      if (selHdg !== null) rot = selHdg;
      else rot = (viewer?.camera?.heading || 0) / D2R;
    }
    this.rot = ((rot % 360) + 360) % 360;
  }

  // ------------------------------------------------------------------ frame
  frame(tms) {
    const now = tms / 1000;
    let dt = this.lastT ? now - this.lastT : 0;
    this.lastT = now;
    const layer = this.R.ctx.layer;
    if (!layer) return;
    this.ensureCanvas();
    this.resolveCenter();
    const period = this.s.sweep, omega = TAU / period;
    let sweepD;
    if (dt > period * 0.9) { sweepD = TAU; dt = 0; } // tab was hidden: repaint everything once
    else sweepD = dt * omega;
    this.swPrev = this.sw;
    this.sw = (this.sw + sweepD) % TAU;
    this.swAbs = (this.swAbs || 0) + sweepD;
    const mode = this.R.state?.mode;
    if (mode !== this.lastMode) { this.lastMode = mode; this.tracks.clear(); } // LIVE <-> SIM switch
    this.checkStatic();
    // target scan at ~18 Hz (not every frame) over the in-range candidates only; the sweep wedge
    // covered since the previous scan is accumulated so no blip is skipped
    this.scanAcc = (this.scanAcc || 0) + sweepD;
    if (this.scanFrom === undefined) this.scanFrom = this.swPrev;
    if (now - (this.lastScanT || 0) >= SCAN_DT || this.scanAcc >= TAU || now < this.lastScanT) {
      this.lastScanT = now;
      this.scan(this.candidates(layer.entries, now), layer.entries, now, this.scanFrom, Math.min(TAU, this.scanAcc), period);
      this.scanFrom = this.sw; this.scanAcc = 0;
    }
    this.draw(now, period);
    if (tms - this.lastFoot > 500) { this.lastFoot = tms; this.updateFoot(); if (this.mouse) this.updateHover(); }
  }

  /** Entries within range (+ margin) of the scope centre; full pass over all aircraft at most once a second. */
  candidates(entries, now) {
    const c = this.cand || (this.cand = { t: -1e9, lat: NaN, lon: NaN, range: 0, margin: 0, entries: null, list: [] });
    const range = this.s.range;
    const moved = Math.hypot((this.cLat - c.lat) * 60, (this.cLon - c.lon) * 60 * Math.cos(this.cLat * D2R));
    if (now - c.t < 1 && now >= c.t && c.range === range && c.entries === entries && moved < c.margin * 0.5) return c.list;
    c.t = now; c.lat = this.cLat; c.lon = this.cLon; c.range = range; c.entries = entries;
    c.margin = Math.max(2, range * 0.15); // NM: far more than anything flies in a second
    const R = range + c.margin, lat0 = this.cLat, lon0 = this.cLon;
    const kx = 60 * Math.cos(lat0 * D2R), latSpan = R / 60, lonSpan = R / Math.max(0.5, kx);
    const list = c.list; list.length = 0;
    for (const e of entries.values()) {
      if (e.lat === undefined) continue;
      const dLat = e.lat - lat0;
      if (dLat > latSpan || dLat < -latSpan) continue;
      let dLon = e.lon - lon0;
      if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
      if (dLon > lonSpan || dLon < -lonSpan) continue;
      list.push(e);
    }
    return list;
  }

  scan(list, entries, now, from, sweepD, period) {
    const range = this.s.range;
    const lat0 = this.cLat, lon0 = this.cLon;
    const kx = 60 * Math.cos(lat0 * D2R), ky = 60;
    const latSpan = range / ky * 1.03, lonSpan = range / Math.max(0.5, kx) * 1.03;
    const R2 = range * range * 1.0;
    const rr = this.rot * D2R, cr = Math.cos(rr), sr = Math.sin(rr);
    const p = from, stale = period * 1.3;
    for (const e of list) {
      if (e.lat === undefined || entries.get(e.ac?.id) !== e) continue; // removed since the candidate pass
      const dLat = e.lat - lat0;
      if (dLat > latSpan || dLat < -latSpan) continue;
      let dLon = e.lon - lon0;
      if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
      if (dLon > lonSpan || dLon < -lonSpan) continue;
      const x = dLon * kx, y = dLat * ky;
      if (x * x + y * y > R2) continue;
      const ex = x * cr - y * sr, ny = y * cr + x * sr;
      let a = Math.atan2(ex, ny);
      if (a < 0) a += TAU;
      let rel = a - p;
      if (rel <= 0) rel += TAU;
      const id = e.ac?.id;
      if (!id) continue;
      let tr = this.tracks.get(id);
      if (rel <= sweepD || (tr && now - tr.t > stale)) {
        if (!tr) { tr = this.newTrack(id); this.tracks.set(id, tr); }
        this.paint(tr, e, now);
      }
    }
  }

  newTrack(id) {
    return {
      id, lat: 0, lon: 0, alt: 0, gs: 0, vs: 0, hdg: 0, gnd: false, t: 0, n: 0,
      hLat: new Float64Array(HIST), hLon: new Float64Array(HIST), hi: 0, hn: 0,
      cs: "", l1: "", l2: "", lw: 0, em: null, sq: "", slot: 0, ox: 0, oy: 0, show: false,
      sx: 0, sy: 0, prio: 0, trend: 0,
    };
  }

  paint(tr, e, now) {
    if (tr.n > 0) {
      tr.hLat[tr.hi] = tr.lat; tr.hLon[tr.hi] = tr.lon;
      tr.hi = (tr.hi + 1) % HIST; if (tr.hn < HIST) tr.hn++;
    }
    tr.lat = e.lat; tr.lon = e.lon; tr.alt = e.altFt || 0; tr.gs = (e.gs || 0) * KT; tr.vs = e.vs || 0;
    tr.hdg = e.hdg || 0; tr.gnd = !!e.gnd; tr.t = now; tr.n++;
    const meta = e.ac?.meta || {};
    tr.cs = (meta.cs || meta.reg || tr.id).toUpperCase();
    tr.sq = meta.sq || "";
    tr.em = EMERG[tr.sq] || null;
    tr.trend = tr.gnd ? 0 : tr.vs > 2.5 ? 1 : tr.vs < -2.5 ? -1 : 0;
    const arrow = tr.trend > 0 ? "↑" : tr.trend < 0 ? "↓" : " ";
    const alt = tr.gnd ? "GND" : pad3(Math.round(tr.alt / 100));
    const gs = String(Math.round(tr.gs));
    const type = meta.type || "";
    if (this.s.labels === "full") {
      tr.l1 = tr.em ? `${tr.cs} ${tr.em}` : type ? `${tr.cs} ${type}` : tr.cs;
      tr.l2 = `${alt}${arrow} ${gs}`;
    } else {
      tr.l1 = tr.em ? `${tr.cs} ${tr.em}` : tr.cs;
      tr.l2 = `${alt}${arrow}`;
    }
    tr.lw = Math.max(tr.l1.length, tr.l2.length);
  }

  // ------------------------------------------------------------------ static layer
  checkStatic() {
    const k = this.statKey, s = this.s, S = this.S;
    const ap = this.R.state.focusAirport || null;
    const pxPerDeg = (S / 2) / s.range * 60;
    const moved = Math.abs(this.cLat - k.lat) * pxPerDeg > 0.35 || Math.abs(this.cLon - k.lon) * pxPerDeg * Math.cos(this.cLat * D2R) > 0.35;
    let drot = Math.abs(this.rot - k.rot); if (drot > 180) drot = 360 - drot;
    if (k.S !== S || k.dpr !== this.dpr || k.theme !== s.theme || k.range !== s.range || !(drot < 0.15) || moved || k.ap !== ap || k.nu !== s.northUp) {
      k.S = S; k.dpr = this.dpr; k.theme = s.theme; k.range = s.range; k.rot = this.rot; k.lat = this.cLat; k.lon = this.cLon; k.ap = ap; k.nu = s.northUp;
      this.drawStatic(ap);
      this.layoutDirty = true;
    }
  }

  nearbyAirports() {
    const c = this.apCache, range = this.s.range;
    const moved = Math.hypot((this.cLat - c.lat) * 60, (this.cLon - c.lon) * 60 * Math.cos(this.cLat * D2R));
    if (c.range === range && moved < range * 0.12) return c.list;
    c.lat = this.cLat; c.lon = this.cLon; c.range = range;
    const minSize = range <= 10 ? 1 : range <= 50 ? 2 : 3;
    let list = [];
    try { list = this.R.ctx.airports?.nearby(this.cLat, this.cLon, range * 1852 * 1.05, minSize) || []; } catch { list = []; }
    list.sort((a, b) => a.d - b.d);
    c.list = list.slice(0, 50).map(x => x.ap || x);
    return c.list;
  }

  drawStatic(focusAp) {
    const g = this.sg, th = this.th, S = this.S, c = S / 2, R = c - 2, dpr = this.dpr, range = this.s.range;
    const k = R / range, rot = this.rot * D2R, cr = Math.cos(rot), sr = Math.sin(rot);
    const kx = 60 * Math.cos(this.cLat * D2R), lat0 = this.cLat, lon0 = this.cLon;
    const P = (lat, lon) => {
      let dLon = lon - lon0; if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
      const x = dLon * kx, y = (lat - lat0) * 60;
      this.px = c + (x * cr - y * sr) * k; this.py = c - (y * cr + x * sr) * k;
    };
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, S, S);
    g.save();
    g.beginPath(); g.arc(c, c, R, 0, TAU); g.clip();
    const bg = g.createRadialGradient(c, c, 0, c, c, R);
    bg.addColorStop(0, th.bg0); bg.addColorStop(1, th.bg1);
    g.fillStyle = bg; g.fillRect(0, 0, S, S);

    // spokes every 30 deg
    g.strokeStyle = rgba(th.grid, 0.09); g.lineWidth = 1;
    g.beginPath();
    for (let d = 0; d < 360; d += 30) {
      const a = d * D2R - rot, sx = Math.sin(a), cy = -Math.cos(a);
      g.moveTo(c + sx * R * 0.04, c + cy * R * 0.04); g.lineTo(c + sx * R, c + cy * R);
    }
    g.stroke();
    // range rings
    const step = RING_STEP[range];
    g.strokeStyle = rgba(th.grid, 0.3); g.lineWidth = 1;
    g.beginPath();
    for (let d = step; d <= range + 1e-6; d += step) { g.moveTo(c + d * k, c); g.arc(c, c, d * k, 0, TAU); }
    g.stroke();
    g.strokeStyle = rgba(th.grid, 0.1); g.setLineDash([2, 4]);
    g.beginPath();
    for (let d = step / 2; d < range; d += step) { g.moveTo(c + d * k, c); g.arc(c, c, d * k, 0, TAU); }
    g.stroke(); g.setLineDash([]);
    g.font = `600 ${Math.max(8, this.fs - 1)}px ${FONT}`;
    g.fillStyle = rgba(th.text, 0.5); g.textAlign = "left"; g.textBaseline = "middle";
    const la = 112 * D2R;
    for (let d = step; d < range - 1e-6; d += step) g.fillText(String(d), c + Math.sin(la) * d * k + 3, c - Math.cos(la) * d * k);

    // video map: nearby airports + runways
    const aps = this.nearbyAirports();
    g.textAlign = "left"; g.textBaseline = "middle";
    for (const ap of aps) {
      P(ap.lat, ap.lon);
      const x = this.px, y = this.py;
      if ((x - c) ** 2 + (y - c) ** 2 > R * R) continue;
      const isF = ap === focusAp;
      if (range <= 50 && ap.runways?.length) {
        g.strokeStyle = rgba(th.text, isF ? 0.85 : 0.45);
        for (const rw of ap.runways) {
          const a = rw.ends?.[0], b = rw.ends?.[1];
          if (!a || !b) continue;
          g.lineWidth = clamp((rw.widthM || 45) / 1852 * k, isF ? 1.6 : 1, 5);
          g.beginPath(); P(a.startLat, a.startLon); g.moveTo(this.px, this.py); P(b.startLat, b.startLon); g.lineTo(this.px, this.py); g.stroke();
        }
      } else {
        g.fillStyle = rgba(th.text, isF ? 0.9 : 0.45);
        g.beginPath(); g.moveTo(x, y - 3); g.lineTo(x + 3, y); g.lineTo(x, y + 3); g.lineTo(x - 3, y); g.closePath(); g.fill();
      }
      if (!isF && (x - c) ** 2 + (y - c) ** 2 < (R * 0.86) ** 2) {
        g.fillStyle = rgba(th.text, 0.38);
        g.fillText(ap.icao || ap.iata || "", x + 6, y + 1);
      }
    }
    // extended runway centrelines for the focused airport
    if (focusAp?.runways?.length && range <= 100) {
      const L = 12;
      g.strokeStyle = rgba(th.grid, 0.42); g.fillStyle = rgba(th.text, 0.6); g.lineWidth = 1;
      g.textAlign = "center";
      const idents = [];
      for (const rw of focusAp.runways.slice(0, 8)) {
        for (const end of rw.ends || []) {
          if (end.thrLat === undefined) continue;
          let ux = ((end.thrLon - end.farLon) * kx), uy = (end.thrLat - end.farLat) * 60;
          const ul = Math.hypot(ux, uy); if (!ul) continue;
          ux /= ul; uy /= ul;
          const tx = (end.thrLon - lon0) * kx, ty = (end.thrLat - lat0) * 60;
          const N = (x, y) => { this.px = c + (x * cr - y * sr) * k; this.py = c - (y * cr + x * sr) * k; };
          g.setLineDash([3, 3]);
          g.beginPath(); N(tx, ty); g.moveTo(this.px, this.py); N(tx + ux * L, ty + uy * L); g.lineTo(this.px, this.py); g.stroke();
          g.setLineDash([]);
          // NM ticks (every mile if they are far enough apart, else every 5)
          const every = k >= 4 ? 1 : 5;
          g.beginPath();
          for (let i = every; i <= L; i += every) {
            const hl = (i % 5 === 0 ? 4.5 : 2.2) / k;
            const bx = tx + ux * i, by = ty + uy * i;
            N(bx - uy * hl, by + ux * hl); g.moveTo(this.px, this.py);
            N(bx + uy * hl, by - ux * hl); g.lineTo(this.px, this.py);
          }
          g.stroke();
          if (k * L > 40) {
            N(tx + ux * (L + 9 / k + 0.4), ty + uy * (L + 9 / k + 0.4));
            const px = this.px, py = this.py;
            if (!idents.some(q => Math.abs(q[0] - px) < 22 && Math.abs(q[1] - py) < 11)) { idents.push([px, py]); g.fillText(end.ident || "", px, py); }
          }
        }
      }
    }
    // centre mark
    g.strokeStyle = rgba(th.grid, 0.55); g.lineWidth = 1;
    g.beginPath(); g.moveTo(c - 5, c); g.lineTo(c + 5, c); g.moveTo(c, c - 5); g.lineTo(c, c + 5); g.stroke();
    g.restore();

    // compass rose (outer ring, ticks, numbers)
    g.strokeStyle = rgba(th.grid, 0.75); g.lineWidth = 1.2;
    g.beginPath(); g.arc(c, c, R - 0.5, 0, TAU); g.stroke();
    g.beginPath();
    for (let d = 0; d < 360; d += 5) {
      const a = d * D2R - rot, sx = Math.sin(a), cy = -Math.cos(a);
      const len = d % 30 === 0 ? 10 : d % 10 === 0 ? 6 : 3;
      g.moveTo(c + sx * R, c + cy * R); g.lineTo(c + sx * (R - len), c + cy * (R - len));
    }
    g.stroke();
    g.font = `700 ${Math.max(8, this.fs - 1)}px ${FONT}`;
    g.textAlign = "center"; g.textBaseline = "middle";
    for (let d = 0; d < 360; d += 30) {
      const a = d * D2R - rot, sx = Math.sin(a), cy = -Math.cos(a), rr = R - 20;
      g.fillStyle = d === 0 ? th.cSel : rgba(th.text, 0.62);
      g.fillText(d === 0 ? "N" : pad3(d), c + sx * rr, c + cy * rr);
    }
    if (!this.s.northUp) { // heading-up lubber line marker
      g.fillStyle = th.cSel;
      g.beginPath(); g.moveTo(c - 6, 1); g.lineTo(c + 6, 1); g.lineTo(c, 10); g.closePath(); g.fill();
    }
  }

  drawSweepSprite() {
    const g = this.swg, th = this.th, S = this.S, c = S / 2, R = c - 2, dpr = this.dpr;
    this.swS = S;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, S, S);
    const W = 62 * D2R, f = W / TAU, col = th.sweep;
    if (g.createConicGradient) {
      const cg = g.createConicGradient(-Math.PI / 2 - W, c, c);
      cg.addColorStop(0, rgba(col, 0));
      cg.addColorStop(f * 0.45, rgba(col, 0.025));
      cg.addColorStop(f * 0.8, rgba(col, 0.09));
      cg.addColorStop(f * 0.96, rgba(col, 0.24));
      cg.addColorStop(f, rgba(col, 0.42));
      cg.addColorStop(Math.min(1, f + 0.002), rgba(col, 0));
      cg.addColorStop(1, rgba(col, 0));
      g.fillStyle = cg;
      g.beginPath(); g.arc(c, c, R, 0, TAU); g.fill();
    } else {
      const n = 40;
      for (let i = 0; i < n; i++) {
        const a0 = -Math.PI / 2 - W + (W * i) / n;
        g.fillStyle = rgba(col, 0.4 * Math.pow((i + 1) / n, 3));
        g.beginPath(); g.moveTo(c, c); g.arc(c, c, R, a0, a0 + W / n + 0.01); g.closePath(); g.fill();
      }
    }
    const lg = g.createLinearGradient(c, c, c, c - R);
    lg.addColorStop(0, rgba(col, 0.35)); lg.addColorStop(1, rgba(col, 1));
    g.strokeStyle = lg; g.lineWidth = 1.6;
    g.beginPath(); g.moveTo(c, c); g.lineTo(c, c - R); g.stroke();
  }

  // ------------------------------------------------------------------ dynamic layer
  layoutLabels() {
    const list = this.list, mode = this.s.labels, rects = this.rects, cw = this.charW, lh = this.lineH;
    const S = this.S, c = S / 2, R = c - 2, L = 15;
    let n = 0;
    list.sort(this.layoutCmp);
    for (const tr of list) {
      tr.show = false;
      const must = tr.prio >= 100 || tr.id === this.hoverId;
      if ((mode === "off" || (tr.gnd && this.s.range > 10)) && !must) continue;
      const w = tr.lw * cw + 4, h = lh * 2 + 1;
      let placed = -1, fallback = -1;
      for (let i = 0; i < SLOTS.length; i++) {
        const si = (tr.slot + i) % SLOTS.length;
        const [dx, dy] = SLOTS[si];
        const lx = tr.sx + dx * L - (dx < -0.3 ? w : dx > 0.3 ? 0 : w / 2);
        const ly = tr.sy + dy * L - (dy < -0.3 ? h : dy > 0.3 ? 0 : h / 2);
        // keep inside the scope circle
        const mx = lx + w / 2 - c, my = ly + h / 2 - c;
        if (mx * mx + my * my > (R - 12) * (R - 12)) continue;
        if (fallback < 0) fallback = si;
        let hit = false;
        for (let j = 0; j < n; j++) {
          const o = j * 4;
          if (lx < rects[o + 2] && lx + w > rects[o] && ly < rects[o + 3] && ly + h > rects[o + 1]) { hit = true; break; }
        }
        if (!hit) { placed = si; break; }
      }
      if (placed < 0 && must) placed = fallback >= 0 ? fallback : tr.slot;
      if (placed < 0) continue;
      const [dx, dy] = SLOTS[placed];
      tr.slot = placed;
      tr.ox = dx * L - (dx < -0.3 ? w : dx > 0.3 ? 0 : w / 2);
      tr.oy = dy * L - (dy < -0.3 ? h : dy > 0.3 ? 0 : h / 2);
      tr.ax = dx * L; tr.ay = dy * L;
      tr.show = true;
      if (n < MAX_LABELS) {
        const o = n * 4;
        rects[o] = tr.sx + tr.ox - 1; rects[o + 1] = tr.sy + tr.oy - 1; rects[o + 2] = tr.sx + tr.ox + w + 1; rects[o + 3] = tr.sy + tr.oy + h + 1;
        n++;
      }
    }
  }

  draw(now, period) {
    const g = this.g, th = this.th, S = this.S, c = S / 2, R = c - 2, dpr = this.dpr, s = this.s;
    const range = s.range, k = R / range;
    const rot = this.rot * D2R, cr = Math.cos(rot), sr = Math.sin(rot);
    const kx = 60 * Math.cos(this.cLat * D2R), lat0 = this.cLat, lon0 = this.cLon;
    const sel = this.selectedId();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, S, S);
    g.drawImage(this.stat, 0, 0, S, S);
    g.save();
    g.beginPath(); g.arc(c, c, R - 1, 0, TAU); g.clip();

    // ground clutter near the antenna, refreshed by the sweep
    const cl = this.clutter, cR = Math.min(R * 0.3, 5 * k), sw = this.sw, swAbs = this.swAbs, omega = TAU / period;
    g.fillStyle = th.cClutter;
    for (let i = 0; i < 180; i++) {
      const a = cl[i * 3];
      let back = sw - a; if (back < 0) back += TAU;
      const age = back / omega;
      const rev = Math.floor((swAbs - back) / TAU);
      if (((i * 73 + rev * 31) % 7) < 3) continue; // speckle flicker per revolution
      const al = cl[i * 3 + 2] * 0.55 * Math.exp(-age / (period * 0.22));
      if (al < 0.02) continue;
      const r = cl[i * 3 + 1] * cR;
      g.globalAlpha = al;
      g.fillRect(c + Math.sin(a) * r - 0.75, c - Math.cos(a) * r - 0.75, 1.5, 1.5);
    }
    g.globalAlpha = 1;

    // sweep
    g.save(); g.translate(c, c); g.rotate(sw); g.drawImage(this.swc, -c, -c, S, S); g.restore();

    // project tracks; expire old ones
    const list = this.list; list.length = 0;
    const expire = period * 1.6;
    for (const tr of this.tracks.values()) {
      if (now - tr.t > expire) { this.tracks.delete(tr.id); continue; }
      let dLon = tr.lon - lon0; if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
      const x = dLon * kx, y = (tr.lat - lat0) * 60;
      tr.sx = c + (x * cr - y * sr) * k; tr.sy = c - (y * cr + x * sr) * k;
      const dx = tr.sx - c, dy = tr.sy - c;
      if (dx * dx + dy * dy > R * R) continue;
      tr.prio = tr.id === sel ? 200 : tr.em ? 150 : tr.gnd ? 1 : 10 + Math.min(80, tr.alt / 500);
      list.push(tr);
    }
    if (this.layoutDirty || performance.now() - this.lastLayout > 350) {
      this.layoutDirty = false; this.lastLayout = performance.now();
      this.layoutLabels();
    }

    // history trails + 1-minute vectors
    if (s.trails) {
      g.fillStyle = th.cPrim;
      for (const tr of list) {
        if (!tr.hn) continue;
        for (let j = 0; j < tr.hn; j++) {
          const idx = (tr.hi - 1 - j + HIST) % HIST; // newest first
          let dLon = tr.hLon[idx] - lon0; if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
          const x = dLon * kx, y = (tr.hLat[idx] - lat0) * 60;
          const px = c + (x * cr - y * sr) * k, py = c - (y * cr + x * sr) * k;
          if (Math.abs(px - tr.sx) < 0.6 && Math.abs(py - tr.sy) < 0.6) continue;
          g.globalAlpha = (tr.gnd ? 0.35 : 0.6) * (1 - j / HIST);
          g.fillRect(px - 1, py - 1, 2, 2);
        }
      }
      g.globalAlpha = 1;
      g.strokeStyle = th.cVec; g.lineWidth = 1;
      g.beginPath();
      for (const tr of list) {
        if (tr.gnd || tr.gs < 30) continue;
        const len = tr.gs / 60 * k; // 1-minute prediction
        if (len < 3) continue;
        const a = tr.hdg * D2R - rot;
        g.moveTo(tr.sx, tr.sy); g.lineTo(tr.sx + Math.sin(a) * len, tr.sy - Math.cos(a) * len);
      }
      g.stroke();
    }

    // leader lines
    g.strokeStyle = th.cLeader; g.lineWidth = 1;
    g.beginPath();
    for (const tr of list) {
      if (!tr.show) continue;
      const ux = tr.ax / 15, uy = tr.ay / 15;
      g.moveTo(tr.sx + ux * 4, tr.sy + uy * 4); g.lineTo(tr.sx + tr.ax, tr.sy + tr.ay);
    }
    g.stroke();

    // blips (phosphor decay since last paint)
    const flash = (now * 3.2 | 0) % 2 === 0;
    const sp = this.sprites;
    for (const tr of list) {
      const age = now - tr.t;
      const I = 0.32 + 0.68 * Math.exp(-age / (period * 0.32));
      let key = tr.gnd ? "gnd" : "prim";
      if (th.climb && tr.trend) key = tr.trend > 0 ? "climb" : "desc";
      if (tr.em) key = "emerg";
      else if (tr.id === sel) key = "sel";
      const bloom = age < 0.18 ? 1.6 - age * 3 : 1;
      const gs = (tr.gnd ? 9 : 14) * bloom;
      g.globalAlpha = tr.em ? (flash ? 1 : 0.35) : I * 0.85;
      g.drawImage(sp[key], tr.sx - gs / 2, tr.sy - gs / 2, gs, gs);
      g.globalAlpha = tr.em ? (flash ? 1 : 0.4) : Math.min(1, I + 0.2);
      g.fillStyle = key === "gnd" ? th.cGnd : key === "sel" ? th.cSel : key === "emerg" ? th.cEm : key === "climb" ? th.cClimb : key === "desc" ? th.cDesc : th.cPrim;
      const q = tr.gnd ? 1 : 1.6;
      g.fillRect(tr.sx - q, tr.sy - q, q * 2, q * 2);
    }
    g.globalAlpha = 1;

    // data blocks
    g.font = `600 ${this.fs}px ${FONT}`;
    g.textAlign = "left"; g.textBaseline = "top";
    const lh = this.lineH;
    for (const tr of list) {
      if (!tr.show) continue;
      const age = now - tr.t;
      const I = 0.55 + 0.45 * Math.exp(-age / (period * 0.4));
      if (tr.em) { g.fillStyle = th.cEm; g.globalAlpha = flash ? 1 : 0.5; }
      else if (tr.id === sel) { g.fillStyle = th.cSel; g.globalAlpha = 1; }
      else { g.fillStyle = tr.gnd ? th.cTextGnd : th.cText; g.globalAlpha = I; }
      const x = tr.sx + tr.ox + 2, y = tr.sy + tr.oy + 1;
      g.fillText(tr.l1, x, y);
      g.fillText(tr.l2, x, y + lh);
    }
    g.globalAlpha = 1;

    // selection brackets / emergency rings / hover
    for (const tr of list) {
      if (tr.id === sel) {
        g.strokeStyle = th.cSel; g.lineWidth = 1.4;
        const r = 7, b = 3;
        g.beginPath();
        g.moveTo(tr.sx - r, tr.sy - r + b); g.lineTo(tr.sx - r, tr.sy - r); g.lineTo(tr.sx - r + b, tr.sy - r);
        g.moveTo(tr.sx + r - b, tr.sy - r); g.lineTo(tr.sx + r, tr.sy - r); g.lineTo(tr.sx + r, tr.sy - r + b);
        g.moveTo(tr.sx + r, tr.sy + r - b); g.lineTo(tr.sx + r, tr.sy + r); g.lineTo(tr.sx + r - b, tr.sy + r);
        g.moveTo(tr.sx - r + b, tr.sy + r); g.lineTo(tr.sx - r, tr.sy + r); g.lineTo(tr.sx - r, tr.sy + r - b);
        g.stroke();
      }
      if (tr.em) {
        const ph = (now * 1.4) % 1;
        g.strokeStyle = th.cEm; g.lineWidth = 1.5; g.globalAlpha = 1 - ph;
        g.beginPath(); g.arc(tr.sx, tr.sy, 6 + ph * 16, 0, TAU); g.stroke();
        g.globalAlpha = 1;
      }
      if (tr.id === this.hoverId) {
        g.strokeStyle = th.cSel; g.lineWidth = 1; g.globalAlpha = 0.8;
        g.beginPath(); g.arc(tr.sx, tr.sy, 9, 0, TAU); g.stroke();
        g.globalAlpha = 1;
      }
    }
    // selected aircraft outside the displayed range: bearing marker on the rim
    if (sel && !list.some(t => t.id === sel)) {
      const e = this.R.ctx.layer.entries.get(sel);
      if (e && e.lat !== undefined) {
        let dLon = e.lon - lon0; if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
        const x = dLon * kx, y = (e.lat - lat0) * 60, dist = Math.hypot(x, y);
        if (dist > range * 0.98) {
          const a = Math.atan2(x * cr - y * sr, y * cr + x * sr), sx = Math.sin(a), sy = -Math.cos(a), rr = R - 30;
          const px = c + sx * rr, py = c + sy * rr;
          g.fillStyle = th.cSel; g.globalAlpha = 0.6 + 0.4 * Math.abs(Math.sin(now * 2.5));
          g.beginPath();
          g.moveTo(px + sx * 8, py + sy * 8); g.lineTo(px - sy * 5, py + sx * 5); g.lineTo(px + sy * 5, py - sx * 5); g.closePath(); g.fill();
          g.globalAlpha = 1;
          g.textAlign = "center"; g.textBaseline = "middle";
          g.fillText(`${(e.ac?.meta?.cs || sel).toUpperCase()} ${dist < 100 ? dist.toFixed(0) : Math.round(dist)}NM`, px - sx * 16, py - sy * 16);
        }
      }
    }
    g.restore();
  }

  updateFoot() {
    let n = 0, air = 0, ems = "";
    for (const tr of this.list) {
      n++; if (!tr.gnd) air++;
      if (tr.em) ems += `${ems ? " " : ""}${tr.sq} ${tr.cs}`;
    }
    const rotTxt = this.s.northUp ? "N-UP" : `HDG ${pad3(Math.round(this.rot) % 360)}`;
    this.elStat.innerHTML = `<b>${n}</b> TGT · ${air} AIR · ${rotTxt}`;
    if (this.elAlert.textContent !== ems) this.elAlert.textContent = ems ? `⚠ ${ems}` : "";
  }
}
