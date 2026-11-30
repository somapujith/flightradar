// Replay scrubber: one compact bar, shown only while an airport is open (or a replay runs).
//  live:    [replay icon REPLAY last 60 min] [-60 ............................ now] [* LIVE]
//  replay:  [REPLAY -12:30 (pause) (4x)    ] [-60 ......o........ now] [LIVE]   (UTC flag over the knob)
// The left cluster has a fixed width in both states, so the timeline never moves under the pointer.
// The track carries a traffic histogram (moving aircraft per minute around the airport) once the
// history is loaded; it is prefetched when the pointer first comes near the bar.
// Keys: Home = back to the start of the window, End = live (while the bar is shown); on the
// focused track: arrows +-15 s (Shift +-1 min), PageUp / PageDown +-5 min, Space = pause.
import { SPEEDS } from "./controller.js";

const WINDOW_MS = 60 * 60e3;
const pad2 = n => String(n).padStart(2, "0");
const set0 = (c, k, v, fn) => { if (c[k] !== v) { c[k] = v; fn(v); } };
const fmtLag = ms => { const s = Math.round(ms / 1000); return `−${Math.floor(s / 60)}:${pad2(s % 60)}`; };
const fmtUtc = ms => { const d = new Date(ms); return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`; };
const ICON = {
  pause: `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="6.5" y="5" width="3.6" height="14" rx="1" fill="currentColor"/><rect x="13.9" y="5" width="3.6" height="14" rx="1" fill="currentColor"/></svg>`,
  play: `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" fill="currentColor"/></svg>`,
  back: `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M4 4.5v3.8h3.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 8v4.3l2.8 1.7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
};

export class ReplayBar {
  constructor(R, replay) {
    this.R = R;
    this.rp = replay;
    this.drag = null;
    this.cache = {};
    this.mount();
    replay.on(() => this.render());
    this.timer = setInterval(() => this.render(), 250);
    R.api?.on?.("focus", () => this.render());
    document.addEventListener("keydown", e => this.onKey(e));
  }

  mount() {
    const el = document.createElement("div");
    el.id = "replay-bar";
    el.className = "rp is-live";
    el.hidden = true;
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", "Traffic replay");
    el.innerHTML = `
<div class="rp-left">
  <div class="rp-badge" aria-live="polite"><span class="rp-ico">${ICON.back}</span><b class="rp-mode">REPLAY</b><span class="rp-sub">last 60 min</span><span class="rp-lag"></span></div>
  <button type="button" class="rp-btn rp-play" aria-label="Pause replay" data-tip="Pause / play (Space on the timeline)">${ICON.pause}</button>
  <button type="button" class="rp-btn rp-speed" aria-label="Replay speed" data-tip="Replay speed">1×</button>
</div>
<div class="rp-track" role="slider" tabindex="0" aria-label="Replay time" aria-valuemin="-60" aria-valuemax="0" aria-valuenow="0" aria-valuetext="Live" data-tip="Drag back to replay the last hour (Home / End)">
  <svg class="rp-hist" viewBox="0 0 60 10" preserveAspectRatio="none" aria-hidden="true"><path d=""/></svg>
  <div class="rp-na" aria-hidden="true"></div>
  <div class="rp-rail" aria-hidden="true"><div class="rp-fill"></div></div>
  <div class="rp-knob" aria-hidden="true"></div>
  <div class="rp-ticks" aria-hidden="true"><i style="left:0%">−60</i><i style="left:25%">−45</i><i style="left:50%">−30</i><i style="left:75%">−15</i><i style="left:100%">now</i></div>
  <div class="rp-clock" aria-hidden="true"><span class="rp-fl"></span><span class="rp-ft"></span></div>
  <div class="rp-hover" aria-hidden="true"></div>
</div>
<button type="button" class="rp-live" aria-label="Back to live" data-tip="Back to live (End)"><span class="rp-ldot"></span>LIVE</button>`;
    (document.getElementById("hud") || document.body).appendChild(el);
    this.el = el;
    const $ = s => el.querySelector(s);
    this.$ = { badge: $(".rp-badge"), mode: $(".rp-mode"), lag: $(".rp-lag"), clock: $(".rp-clock"), flagLag: $(".rp-fl"), flagTime: $(".rp-ft"), play: $(".rp-play"), speed: $(".rp-speed"),
      track: $(".rp-track"), hist: $(".rp-hist path"), na: $(".rp-na"), fill: $(".rp-fill"), knob: $(".rp-knob"), hover: $(".rp-hover"), live: $(".rp-live") };
    const { play, speed, live, track } = this.$;
    play.addEventListener("click", () => { if (this.rp.active) this.rp.setPaused(!this.rp.paused); });
    speed.addEventListener("click", () => this.rp.cycleSpeed());
    live.addEventListener("click", () => this.rp.goLive(this.rp.lagMs() < 20e3));
    // prefetch the history when the pointer comes near (the drag then starts on loaded data)
    el.addEventListener("pointerenter", () => this.prefetch());
    track.addEventListener("focus", () => this.prefetch());
    track.addEventListener("pointerdown", e => this.onDown(e));
    track.addEventListener("pointermove", e => this.onMove(e));
    track.addEventListener("pointerup", e => this.onUp(e));
    track.addEventListener("pointercancel", e => this.onUp(e));
    track.addEventListener("pointerleave", () => { if (!this.drag) { this.$.hover.classList.remove("show"); this.el.classList.remove("is-hover"); } });
    track.addEventListener("keydown", e => this.onTrackKey(e));
  }

  prefetch() {
    const ap = this.R.state.focusAirport;
    if (ap && !this.rp.active) this.rp.ensure(ap);
  }

  // ---------------------------------------------------------------- pointer scrubbing
  /** server time at a client x on the track (fixed 60 min scale, live at the right end) */
  timeAt(x) {
    const r = this.$.track.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (x - r.left) / Math.max(1, r.width)));
    return { T: this.rp.serverNow() - (1 - f) * WINDOW_MS, f };
  }
  onDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    try { this.$.track.setPointerCapture(e.pointerId); } catch { /* synthetic / already released */ }
    this.$.track.focus({ preventScroll: true });
    this.drag = { id: e.pointerId };
    this.scrub(e.clientX, true);
  }
  onMove(e) {
    const { T, f } = this.timeAt(e.clientX);
    this.hoverAt(f, T);
    if (this.drag && e.pointerId === this.drag.id) this.scrub(e.clientX, false);
  }
  onUp(e) {
    if (!this.drag || e.pointerId !== this.drag.id) return;
    this.drag = null;
    try { this.$.track.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    this.$.hover.classList.remove("show");
    this.el.classList.remove("is-hover");
  }
  scrub(x, first) {
    const { T, f } = this.timeAt(x);
    if (f > 0.995) { if (this.rp.active) this.rp.goLive(false); this.render(); return; }
    if (this.rp.active) this.rp.seek(T);
    else if (first || !this.rp.loading) this.rp.enter(T);
    else this.rp.wantT = T; // still loading: the latest position wins
    this.render();
  }
  hoverAt(f, T) {
    const h = this.$.hover;
    const lag = (1 - f) * WINDOW_MS;
    h.textContent = f > 0.995 ? "Live" : `${fmtLag(lag)} · ${fmtUtc(T).slice(0, 5)}Z`;
    h.style.left = `${(f * 100).toFixed(2)}%`;
    h.classList.add("show");
    this.el.classList.add("is-hover");
  }

  // ---------------------------------------------------------------- keys
  visible() { return !this.el.hidden; }
  onKey(e) {
    if (!this.visible() || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || ""))) return;
    if (t?.closest?.("#addon-dock, [role=menu], [role=listbox], .rp-track")) return; // their own Home / End
    if (e.key === "Home") { e.preventDefault(); this.rp.enter(this.rp.availFrom); }
    else if (e.key === "End" && this.rp.active) { e.preventDefault(); this.rp.goLive(this.rp.lagMs() < 20e3); }
  }
  onTrackKey(e) {
    const rp = this.rp, now = rp.serverNow();
    const cur = rp.active ? rp.T() : now;
    let T = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") T = cur - (e.shiftKey ? 60e3 : 15e3);
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") T = cur + (e.shiftKey ? 60e3 : 15e3);
    else if (e.key === "PageDown") T = cur - 5 * 60e3;
    else if (e.key === "PageUp") T = cur + 5 * 60e3;
    else if (e.key === "Home") T = rp.availFrom;
    else if (e.key === "End") { e.preventDefault(); rp.goLive(rp.lagMs() < 20e3); return; }
    else if ((e.key === " " || e.key === "Enter") && rp.active) { e.preventDefault(); rp.setPaused(!rp.paused); return; }
    if (T === null) return;
    e.preventDefault();
    e.stopPropagation();
    if (T >= now - 1500) { if (rp.active) rp.goLive(true); return; }
    if (rp.active) rp.seek(T); else rp.enter(T);
  }

  // ---------------------------------------------------------------- render (4 Hz + on events)
  render() {
    const rp = this.rp, R = this.R, $ = this.$, c = this.cache;
    const show = !rp.disabled && !!(R.state.focusAirport || rp.active || this.drag);
    if (this.el.hidden === show) this.el.hidden = !show;
    set0(c, "replaying", rp.active, a => document.documentElement.classList.toggle("rp-replay", a));
    if (!show) return;
    // the drone cam's info panel (tour add-on) sits at the bottom centre too: stay above it. On the
    // compact layout (html[data-m], src/ui/sheet.js) the bottom stack positions both: hands off.
    const dr = !document.documentElement.hasAttribute("data-m") && document.querySelector("#tour-root .tr-drone.live");
    let lift = "";
    if (dr) { const r = dr.getBoundingClientRect(); if (r.height > 0 && r.top < innerHeight) lift = `${Math.round(innerHeight - r.top + 8)}px`; }
    set0(c, "lift", lift, v => { this.el.style.bottom = v; });
    const now = Date.now(), edge = rp.serverNow(now);
    const active = rp.active;
    const lag = active ? rp.lagMs(now) : 0;
    const set = (k, v, fn) => { if (c[k] !== v) { c[k] = v; fn(v); } };
    set("mode", active ? "replay" : rp.loading ? "loading" : "live", m => {
      this.el.classList.toggle("is-live", m !== "replay");
      this.el.classList.toggle("is-loading", m === "loading");
      $.mode.textContent = m === "loading" ? "LOADING…" : "REPLAY";
      $.live.disabled = m !== "replay";
    });
    set("lag", active ? fmtLag(lag) : "", v => { $.lag.textContent = v; });
    set("clock", active ? fmtUtc(rp.T(now)) : "", v => { $.flagTime.textContent = v; });
    set("flagLag", active ? fmtLag(lag) : "", v => { $.flagLag.textContent = v; }); // shown in the flag on compact layouts
    set("paused", active && rp.paused, p => {
      $.play.innerHTML = p ? ICON.play : ICON.pause;
      $.play.setAttribute("aria-label", p ? "Play replay" : "Pause replay");
      this.el.classList.toggle("is-paused", p);
    });
    set("speed", rp.speed, s => { $.speed.textContent = `${s}×`; $.speed.setAttribute("aria-label", `Replay speed ${s}× (next ${SPEEDS[(SPEEDS.indexOf(s) + 1) % SPEEDS.length]}×)`); });
    const f = active ? Math.max(0, 1 - lag / WINDOW_MS) : 1;
    set("f", Math.round(f * 1000), v => {
      const p = `${(v / 10).toFixed(1)}%`;
      $.knob.style.left = p; $.fill.style.width = p; $.clock.style.left = p;
      $.track.setAttribute("aria-valuenow", String(Math.round(-lag / 60e3)));
      $.track.setAttribute("aria-valuetext", active ? `${fmtLag(lag)} behind live, ${fmtUtc(rp.T(now))}` : "Live");
    });
    // only with history loaded for the airport on screen (not one visited earlier): the hatched
    // "not recorded yet" part and the traffic histogram (redrawn on new data and every 30 s)
    const dataOk = !!rp.data && (active || rp.coversAirport(R.state.focusAirport));
    const naF = dataOk ? Math.max(0, Math.min(1, 1 - (edge - rp.availFrom) / WINDOW_MS)) : 0;
    set("na", Math.round(naF * 1000), v => { $.na.style.width = `${(v / 10).toFixed(1)}%`; });
    set("hist", dataOk ? `${rp.area.icao}:${rp.data.to}:${rp.tracks.size}:${Math.floor(edge / 30e3)}` : "", v => this.drawHist(!!v));
  }

  drawHist(on = true) {
    const rp = this.rp, h = rp.hist;
    if (!on || !rp.data || !rp.histEnd) { this.$.hist.setAttribute("d", ""); return; }
    // bins are fixed to the time the histogram was computed; shift to the current scale
    const shift = (rp.serverNow() - rp.histEnd) / 60e3;
    let d = `M${(-shift).toFixed(2)},10`;
    for (let i = 0; i < h.length; i++) {
      const y = (10 - h[i] * 9).toFixed(2);
      d += `L${(i - shift).toFixed(2)},${y}L${(i + 1 - shift).toFixed(2)},${y}`;
    }
    d += `L${(h.length - shift).toFixed(2)},10Z`;
    this.$.hist.setAttribute("d", d);
  }
}
