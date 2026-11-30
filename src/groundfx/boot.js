// AeroScope add-on: airside ground life (pushback tugs, turnaround services, jet bridges,
// follow-me cars, ground crew). Self-installs once the radar context exists.
// Debug handle: window.__groundfx (stats, CFG, setEnabled).
import "./groundfx.css";
import { ScreenSpaceEventHandler, ScreenSpaceEventType } from "cesium";
import { GroundFX, CFG } from "./system.js";

const KEY = "aeroscope.groundfx.enabled";
const store = {
  get() { try { return localStorage.getItem(KEY); } catch { return null; } },
  set(v) { try { localStorage.setItem(KEY, v); } catch { /* storage unavailable */ } },
};

const ICON = `<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path d="M2.5 15.5V11l2.2-3.6h6.1v8.1M10.8 9.2h5.6l2.6 3v3.3h-8.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="6.2" cy="16.4" r="1.7" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="16" cy="16.4" r="1.7" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M6.6 4.2h1.6" stroke="#ffb000" stroke-width="2" stroke-linecap="round"/><path d="M20 19.5h2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;

const poll = setInterval(() => {
  const R = window.__radar;
  if (R?.ctx?.sim && R.ctx.apMgr && R.viewer) { clearInterval(poll); install(R); }
}, 300);

function install(R) {
  let fx;
  try { fx = new GroundFX(R); } catch (e) { console.error("[groundfx] init failed", e); return; }
  const on = store.get() !== "0";
  fx.setEnabled(on);
  R.viewer.scene.preUpdate.addEventListener(() => {
    if (!fx.enabled) return;
    try { fx.update(Date.now()); } catch (e) {
      // unexpected error outside the guarded sub-features: switch the add-on off, report once
      console.warn("[groundfx] disabled after error:", String(e?.stack || e));
      try { fx.setEnabled(false); } catch { /* ignore */ }
      paint?.();
    }
  });
  let paint = null;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "gfx-btn";
  btn.innerHTML = ICON;
  paint = () => {
    btn.classList.toggle("on", fx.enabled);
    btn.setAttribute("aria-pressed", String(fx.enabled));
    const tip = fx.enabled ? "Ground operations on — tugs, turnaround vehicles, jet bridges, crew (G)" : "Ground operations off (G)";
    btn.title = tip; btn.setAttribute("aria-label", tip);
  };
  const toggle = () => { fx.setEnabled(!fx.enabled); store.set(fx.enabled ? "1" : "0"); paint(); };
  btn.addEventListener("click", e => { e.stopPropagation(); toggle(); });
  document.addEventListener("keydown", e => {
    if (e.key !== "g" && e.key !== "G") return;
    if (e.ctrlKey || e.metaKey || e.altKey || /input|textarea|select/i.test(e.target?.tagName || "") || e.target?.isContentEditable) return;
    toggle();
  });
  paint();
  // click a vehicle / crew member / jet bridge: small status card at the cursor
  const tip = document.createElement("div");
  tip.className = "gfx-tip";
  tip.hidden = true;
  document.body.appendChild(tip);
  let tipTimer = 0;
  const handler = new ScreenSpaceEventHandler(R.viewer.scene.canvas);
  handler.setInputAction(click => {
    if (!fx.enabled) return;
    let picked;
    try { picked = R.viewer.scene.pick(click.position); } catch { return; }
    const id = picked?.id;
    if (id?.type !== "groundfx" || !id.slot) return;
    const msg = fx.describe(id.slot);
    if (!msg) return;
    const [title, ...rest] = msg.split(" · ");
    tip.innerHTML = "";
    const b = document.createElement("b"); b.textContent = title; tip.appendChild(b);
    if (rest.length) { const sp = document.createElement("span"); sp.textContent = rest.join(" · "); tip.appendChild(sp); }
    const r = R.viewer.scene.canvas.getBoundingClientRect();
    tip.style.left = `${Math.min(r.left + click.position.x + 14, window.innerWidth - 300)}px`;
    tip.style.top = `${Math.max(8, r.top + click.position.y - 18)}px`;
    tip.hidden = false;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { tip.hidden = true; }, 5000);
  }, ScreenSpaceEventType.LEFT_CLICK);
  const place = () => {
    const dock = document.getElementById("addon-dock");
    if (dock) { if (btn.parentElement !== dock) { dock.appendChild(btn); btn.classList.remove("gfx-fixed"); } }
    else if (!btn.isConnected) { btn.classList.add("gfx-fixed"); document.body.appendChild(btn); }
  };
  place();
  let n = 0; const re = setInterval(() => { place(); if (++n > 10) clearInterval(re); }, 1500);
  window.__groundfx = { fx, CFG, get stats() { return fx.stats; }, setEnabled: v => { fx.setEnabled(!!v); paint(); } };
}
