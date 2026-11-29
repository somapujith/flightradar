// AeroScope add-on: "Illustrated" mode — ink outlines, soft contact shading and a paper grade for
// close-up airport views (Tiny-SFO look). On by default; fades in automatically below ~6 km near
// a built airport. Toggle: dock button or the "Y" key.
// Automation / composition surface: window.__illustrate = { stage, setEnabled, params, ... }.
import { Illustrate } from "./illustrate.js";

const ICON = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
<path d="M4 20l1.2-4.6L15.6 5a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8z"/><path d="M13.8 6.8l3.4 3.4"/><path d="M4 20h7"/></svg>`;

const CSS = `
.ill-btn svg { display: block; }
.ill-btn.ill-fallback { position: fixed; right: 14px; bottom: 132px; z-index: 20; width: 38px; height: 38px; border-radius: 50%;
  border: 1px solid rgba(255,255,255,0.18); background: rgba(10,14,22,0.72); color: #9fb0c6; display: grid; place-items: center; cursor: pointer; }
.ill-btn.on { color: var(--accent, #5ee7ff); }
.ill-btn.on.active { box-shadow: 0 0 0 1px rgba(94,231,255,0.35), 0 0 14px rgba(94,231,255,0.22); }
`;

function mountButton(btn) {
  const dock = document.getElementById("addon-dock");
  if (dock) { dock.appendChild(btn); return; }
  btn.classList.add("ill-fallback");
  (document.getElementById("hud") || document.body).appendChild(btn);
  let n = 0;
  const t = setInterval(() => {
    const d = document.getElementById("addon-dock");
    if (d) { d.appendChild(btn); btn.classList.remove("ill-fallback"); clearInterval(t); }
    else if (++n > 40) clearInterval(t);
  }, 500);
}

let tries = 0;
function install() {
  const r = window.__radar;
  if (!r?.viewer || !r?.ctx) {
    if (++tries < 2000) setTimeout(install, 300);
    return;
  }
  if (window.__illustrate) return; // HMR / double import guard
  let ill;
  try { ill = new Illustrate(r); }
  catch (e) { console.error("[illustrate] install failed", e); return; }

  try {
    const st = document.createElement("style");
    st.textContent = CSS;
    document.head.appendChild(st);
    const btn = document.createElement("button");
    btn.className = "ill-btn";
    btn.title = "Illustrated mode — ink outlines near airports (Y)";
    btn.setAttribute("aria-label", "Illustrated mode");
    btn.innerHTML = ICON;
    const sync = on => { btn.classList.toggle("on", on); btn.setAttribute("aria-pressed", String(on)); };
    sync(ill.enabled);
    ill.listeners.add(sync);
    // "active" glow while the effect is actually visible
    setInterval(() => btn.classList.toggle("active", ill.strength > 0.5), 500);
    btn.addEventListener("click", () => {
      const on = ill.toggle();
      try { r.api?.toast?.(on ? "Illustrated mode on — visible below ~6 km near airports" : "Illustrated mode off", 2500); } catch { /* ignore */ }
    });
    mountButton(btn);
  } catch (e) { console.warn("[illustrate] button failed", e); }

  window.addEventListener("keydown", e => {
    try {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      for (const t of [e.target, document.activeElement]) {
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      }
      if (e.key !== "y" && e.key !== "Y") return;
      const on = ill.toggle();
      try { r.api?.toast?.(on ? "Illustrated mode on" : "Illustrated mode off", 2000); } catch { /* ignore */ }
    } catch { /* never break other handlers */ }
  });

  window.__illustrate = {
    instance: ill,
    stage: ill.stage,
    params: ill.params,
    setEnabled: v => ill.setEnabled(v),
    toggle: () => ill.toggle(),
    placeBefore: s => ill.placeBefore(s),
    get enabled() { return ill.enabled; },
    get strength() { return ill.strength; },
  };
}
if (typeof window !== "undefined") setTimeout(install, 300);
