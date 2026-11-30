// Spotter's Logbook engine: watches the render layer at ~1 Hz and records what the user has "spotted"
// (aircraft drawn as 3D models, within 3 km of the camera, or selected), visited airports, camera
// usage, and unlocks achievements / XP. Pure data + events; the drawer and toasts live in ui.js.
import { Cartesian3 } from "cesium";
import { AIRLINE_NAMES, TYPE_NAMES, CATEGORY_INFO } from "../data/aircraftTypes.js";
import { load, save, emptyBook, mergeInto, exportJson } from "./store.js";
import { ACHIEVEMENTS, EGGS, XP, levelOf, continentOf, isHeavyType, isCargo } from "./catalog.js";

const SPOT_R2 = 3000 * 3000, CLOSE_R2 = 400 * 400;
// The 1 Hz spot check only looks at a short candidate list (aircraft within model range of the camera,
// drawn as models, selected or golden); the full fleet is swept every SWEEP_MS or as soon as the
// camera has moved SWEEP_MOVE since the last sweep. Saves are batched (SAVE_MS, idle callback).
const CAND_R2 = 80000 * 80000, SWEEP_MS = 5000, SWEEP_MOVE2 = 5000 * 5000, HIST_MS = 10000, SAVE_MS = 30000;
const idle = (fn, timeout) => (typeof requestIdleCallback === "function" ? requestIdleCallback(fn, { timeout }) : setTimeout(fn, 1));

export class Logbook {
  constructor(R) {
    this.R = R;
    this.book = load();
    this.listeners = new Set();
    this.session = new Set();       // aircraft ids already counted this session
    this.goldIds = new Set();       // ids painted in a special livery this session
    this.dirty = false;
    this.version = 0;
    this.lastSave = Date.now();
    this.hist = null; this.histN = 0; this.histT = 0;
    this.nearCache = new Map();
    this.lastSel = null; this.selDetailsSeen = null;
    this.lastFocus = null;
    this.goldChance = 1 / 140;
    this.cands = [];                // ids worth checking at 1 Hz (refreshed by sweep())
    this.sweepT = 0; this.sweepPos = null;
    this.saveQueued = false;
    this.timer = setInterval(() => this.tick(), 1000);
    const flush = () => { if (this.dirty) this.flush(); };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });
    // events from the main app's add-on API when available (polling below covers older builds)
    const api = R.api;
    if (api?.on) {
      try { api.on("focus", () => this.checkFocus()); api.on("select", () => setTimeout(() => this.tick(true), 50)); } catch { /* optional */ }
    }
    setTimeout(() => this.evaluate(true), 1500);
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type, data) { for (const fn of this.listeners) { try { fn(type, data); } catch (e) { console.error("[collection]", e); } } }

  touch() { this.dirty = true; this.version++; }
  flush() { save(this.book); this.dirty = false; this.lastSave = Date.now(); }
  get level() { return levelOf(this.book.xp); }

  addXp(n, why) {
    if (!n) return;
    const before = levelOf(this.book.xp).lvl;
    this.book.xp += n;
    const after = levelOf(this.book.xp);
    if (after.lvl > before) {
      this.logEvent("level", `Reached level ${after.lvl} — ${after.title}`);
      this.emit("level", after);
    }
    this.emit("xp", { n, why });
  }
  logEvent(k, txt) { this.book.log.push({ ts: Date.now(), k, txt }); }

  // ------------------------------------------------------------------ main loop
  tick(force) {
    const R = this.R, ctx = R?.ctx, layer = ctx?.layer;
    if (!layer?.entries) return;
    const B = this.book, st = R.state || {};
    if (!document.hidden) B.stats.sec++;
    this.checkFocus();
    const mode = ctx.camCtl?.mode;
    if (mode === "cockpit") this.flag("cockpit");
    if (mode === "tower") this.flag("tower");

    const now = Date.now();
    const sel = st.selected;
    if (sel !== this.lastSel) {
      this.lastSel = sel;
      if (sel) { B.stats.selects++; this.touch(); }
    }
    const entries = layer.entries;
    if (force || now - this.sweepT > SWEEP_MS || this.camMoved()) this.sweep(entries, now, sel);
    for (const id of this.cands) {
      const e = entries.get(id);
      if (!e?.ac?.meta) continue;
      if (e.model && this.goldIds.has(id)) this.paintGold(e);
      if (this.session.has(id)) continue;
      const close = !!e.model || e.d2 < SPOT_R2 || id === sel;
      if (close) this.spot(id, e, id === sel);
    }
    if (sel != null && !this.session.has(sel)) { const e = entries.get(sel); if (e?.ac?.meta) this.spot(sel, e, true); }
    // richer details (registration / photo) once the main app fetched them for the selection
    const d = st.selectedDetails;
    if (sel && d && d !== this.selDetailsSeen) { this.selDetailsSeen = d; this.enrich(sel, d); }
    if (new Date().getHours() === 0 && new Date().getMinutes() === 0) this.egg("midnight");
    this.evaluate();
    if (this.dirty && now - this.lastSave > SAVE_MS) this.queueSave();
  }

  camPos() { return this.R.viewer?.camera?.positionWC || null; }
  camMoved() {
    const p = this.camPos(), q = this.sweepPos;
    if (!p || !q) return !q;
    const dx = p.x - q.x, dy = p.y - q.y, dz = p.z - q.z;
    return dx * dx + dy * dy + dz * dz > SWEEP_MOVE2;
  }

  /** Full-fleet pass: emergency squawks, type histogram (every HIST_MS) and the candidate list. */
  sweep(entries, now, sel) {
    const B = this.book, cands = this.cands;
    const p = this.camPos();
    this.sweepT = now; this.sweepPos = p ? { x: p.x, y: p.y, z: p.z } : null;
    cands.length = 0;
    const wantSq = !B.flags.sq7700 || !B.flags.sq7600;
    const hist = now - this.histT > HIST_MS ? new Map() : null;
    let hn = 0;
    for (const [id, e] of entries) {
      const m = e.ac?.meta;
      if (!m) continue;
      if (wantSq && (m.sq === "7700" || m.sq === "7600")) {
        const f = m.sq === "7700" ? "sq7700" : "sq7600";
        if (!B.flags[f]) this.flag(f, `${m.cs || m.fl || id} squawking ${m.sq}`);
      }
      if (hist && m.type) { hist.set(m.type, (hist.get(m.type) || 0) + 1); hn++; }
      if (e.model || e.d2 < CAND_R2 || id === sel || this.goldIds.has(id)) cands.push(id);
    }
    if (hist) { this.hist = hist; this.histN = hn; this.histT = now; }
  }

  /** Persist on the next idle period, so stringify + the localStorage write stay off busy frames. */
  queueSave() {
    if (this.saveQueued) return;
    this.saveQueued = true;
    idle(() => { this.saveQueued = false; if (this.dirty) this.flush(); }, 5000);
  }

  nearestAirport(lat, lon) {
    const key = `${Math.round(lat * 20)}:${Math.round(lon * 20)}`;
    if (this.nearCache.has(key)) return this.nearCache.get(key);
    let code = null;
    try { code = this.R.ctx.airports?.nearest(lat, lon, 60000, 2)?.ap?.icao || null; } catch { /* db not loaded */ }
    if (!code) code = this.R.state?.focusAirport?.icao || null;
    if (this.nearCache.size > 400) this.nearCache.clear();
    this.nearCache.set(key, code);
    return code;
  }

  spot(id, e, selected) {
    const B = this.book, m = e.ac.meta, now = Date.now(), ctx = this.R.ctx;
    this.session.add(id);
    const cat = e.ac.category || "narrow";
    const ap = this.nearestAirport(e.lat, e.lon);
    B.stats.spots++;
    let xp = XP.aircraft;
    const news = [];
    if (e.gnd) B.stats.ground++;
    if (e.d2 < CLOSE_R2) B.stats.close++;
    const env = ctx.env;
    if (env) {
      if (env.night > 0.8) { B.stats.night++; this.flag("night"); }
      if (env.sunElev > -3 && env.sunElev < 7 && env.night < 0.6) this.flag("goldenHour");
    }
    const al = m.al && /^[A-Z]{3}$/.test(m.al) ? m.al : null;
    if (al) {
      const r = B.airlines[al];
      if (!r) { B.airlines[al] = { n: 1, first: now, ap, last: now }; xp += XP.airline; news.push({ k: "airline", code: al, name: AIRLINE_NAMES[al] || al }); this.logEvent("airline", `New livery: ${AIRLINE_NAMES[al] || al}`); }
      else { r.n++; r.last = now; }
      if (isCargo(al)) this.flag("cargo");
    }
    const t = m.type;
    if (t) {
      const r = B.types[t];
      if (!r) { B.types[t] = { n: 1, first: now, ap, cat }; xp += XP.type; news.push({ k: "type", code: t, name: TYPE_NAMES[t] || t }); this.logEvent("type", `New type: ${TYPE_NAMES[t] || t}`); }
      else r.n++;
      if (isHeavyType(t)) this.flag("heavy");
      if (this.hist && this.histN >= 400) {
        const c = this.hist.get(t) || 0;
        if (c > 0 && c / this.histN < 0.005) this.flag("rare", `${TYPE_NAMES[t] || t} — only ${c} in the sky`);
        if (c === 1 && this.histN >= 1000) this.flag("unicorn", `${TYPE_NAMES[t] || t} — the only one in the sky`);
      }
    }
    if (!B.cats[cat]) { B.cats[cat] = { n: 1, first: now }; xp += XP.cat; news.push({ k: "cat", code: cat, name: CATEGORY_INFO[cat]?.name || cat }); }
    else B.cats[cat].n++;
    const reg = (m.reg || "").trim().toUpperCase();
    if (reg) {
      const r = B.regs[reg];
      if (!r) { B.regs[reg] = { t: t || "", al: al || "", cs: m.cs || m.fl || "", n: 1, first: now, ap, last: now, live: e.ac.kind === "live" ? 1 : 0 }; xp += XP.reg; }
      else { r.n++; r.last = now; if (t && !r.t) r.t = t; if (al && !r.al) r.al = al; }
    }
    // rare special livery (easter egg): only for aircraft drawn as a 3D model
    if (e.model && !selected && Math.random() < this.goldChance) this.makeGolden(id, e);
    this.addXp(xp, "spot");
    this.touch();
    if (news.length) this.emit("new", news);
    this.emit("spot", { id, e });
  }

  enrich(id, d) {
    const B = this.book;
    const e = this.R.ctx.layer.entries.get(id);
    const reg = (d.reg || e?.ac?.meta?.reg || "").trim().toUpperCase();
    if (!reg) return;
    let r = B.regs[reg];
    if (!r) {
      const m = e?.ac?.meta || {};
      r = B.regs[reg] = { t: m.type || "", al: m.al || "", cs: m.cs || m.fl || "", n: 1, first: Date.now(), ap: e ? this.nearestAirport(e.lat, e.lon) : null, last: Date.now(), live: 1 };
      this.addXp(XP.reg, "reg");
    }
    if (d.model) r.model = String(d.model).slice(0, 60);
    if (d.image) { r.img = String(d.image).slice(0, 400); r.credit = String(d.imageCredit || "").slice(0, 80); }
    if (d.airline && r.al && B.airlines[r.al] && !AIRLINE_NAMES[r.al]) B.airlines[r.al].name = String(d.airline).slice(0, 60);
    this.touch();
  }

  checkFocus() {
    const ap = this.R.state?.focusAirport;
    if (!ap || ap === this.lastFocus) { if (!ap) this.lastFocus = null; return; }
    this.lastFocus = ap;
    const B = this.book;
    const r = B.airports[ap.icao];
    if (r) { r.n++; r.last = Date.now(); this.touch(); return; }
    const cont = continentOf(ap.country);
    B.airports[ap.icao] = { n: 1, first: Date.now(), last: Date.now(), name: ap.name, city: ap.city, cc: ap.country, cont, iata: ap.iata || "" };
    this.logEvent("airport", `Visited ${ap.icao} — ${ap.name}`);
    this.addXp(XP.airport, "airport");
    this.touch();
    this.emit("new", [{ k: "airport", code: ap.icao, name: ap.name }]);
  }

  flag(f, txt) {
    if (this.book.flags[f]) return;
    this.book.flags[f] = Date.now();
    if (txt) this.logEvent("flag", txt);
    this.touch();
  }

  // ------------------------------------------------------------------ achievements & eggs
  evaluate(silent) {
    const B = this.book;
    for (const a of ACHIEVEMENTS) {
      if (B.ach[a.id]) continue;
      let ok = false;
      try { ok = a.test(B, EGGS.length); } catch { ok = false; }
      if (!ok) continue;
      B.ach[a.id] = Date.now();
      this.logEvent("ach", `Achievement: ${a.name}`);
      this.touch();
      this.addXp(a.xp, "ach");
      this.emit("achievement", { ...a, silent });
    }
  }

  egg(id, extra) {
    const B = this.book;
    if (B.eggs[id]) { this.emit("egg-again", { id }); return false; }
    const def = EGGS.find(x => x.id === id);
    if (!def) return false;
    B.eggs[id] = Date.now();
    this.logEvent("egg", `Secret found: ${def.name}`);
    this.addXp(XP.egg, "egg");
    this.touch();
    this.emit("egg", { ...def, extra });
    this.evaluate();
    this.flush();
    return true;
  }

  // ------------------------------------------------------------------ special livery
  makeGolden(id, e) {
    this.goldIds.add(id);
    this.paintGold(e);
    const m = e.ac.meta;
    this.book.stats.golden++;
    this.book.special.push({ reg: m.reg || "", al: m.al || "", t: m.type || "", cs: m.cs || m.fl || "", ts: Date.now() });
    this.addXp(XP.golden, "golden");
    this.egg("golden", { cs: m.cs || m.fl || id, al: m.al, type: m.type });
    this.emit("golden", { id, meta: m });
  }
  paintGold(e) {
    const sh = e.model?._shader;
    if (!sh?.setUniform) return;
    try {
      sh.setUniform("u_tail", new Cartesian3(0.86, 0.66, 0.18));
      sh.setUniform("u_accent", new Cartesian3(1.0, 0.93, 0.62));
      // pooled models get their normal livery back from the layer when re-assigned to another aircraft
    } catch { /* custom shader without these uniforms */ }
  }

  // ------------------------------------------------------------------ import / export / reset
  exportJson() { this.flush(); return exportJson(this.book); }
  importJson(text) { mergeInto(this.book, text); this.touch(); this.evaluate(true); this.flush(); this.emit("reset"); }
  reset() { this.book = emptyBook(); this.session.clear(); this.touch(); this.flush(); this.emit("reset"); }
}
