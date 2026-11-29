// Sound toggle (mounted in #addon-dock, or a fixed fallback button) with a hover volume slider.
import "./audio.css";

const ICON_ON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 9.5h3.2L12 5.6v12.8l-4.8-3.9H4z" fill="currentColor"/><path d="M15.2 9a4.2 4.2 0 0 1 0 6M17.8 6.6a7.6 7.6 0 0 1 0 10.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const ICON_OFF = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 9.5h3.2L12 5.6v12.8l-4.8-3.9H4z" fill="currentColor"/><path d="M15.5 9.5l5 5M20.5 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;

export function mountToggle({ muted, volume, onToggle, onVolume }) {
  const wrap = document.createElement("div");
  wrap.className = "aud-wrap";
  wrap.innerHTML = `<div class="aud-pop" role="group" aria-label="Sound volume"><input type="range" min="0" max="100" step="1" aria-label="Volume"><span class="aud-val"></span></div>
<button type="button" class="aud-btn" aria-pressed="false"></button>`;
  const btn = wrap.querySelector(".aud-btn"), range = wrap.querySelector("input"), val = wrap.querySelector(".aud-val");
  let isMuted = muted;
  const paint = (armed) => {
    btn.innerHTML = isMuted ? ICON_OFF : ICON_ON;
    btn.classList.toggle("on", !isMuted);
    btn.classList.toggle("armed", !!armed && !isMuted);
    btn.setAttribute("aria-pressed", String(!isMuted));
    const tip = isMuted ? "Sound off - click to enable (M)" : armed ? "Sound on - click anywhere to start audio" : "Sound on - click to mute (M) - scroll for volume";
    btn.title = tip; btn.setAttribute("aria-label", tip);
  };
  const setVol = v => { range.value = String(Math.round(v * 100)); val.textContent = `${Math.round(v * 100)}`; };
  setVol(volume); paint(false);
  btn.addEventListener("click", e => { e.stopPropagation(); isMuted = !isMuted; paint(false); onToggle(isMuted); });
  range.addEventListener("input", () => { const v = +range.value / 100; val.textContent = range.value; onVolume(v); });
  wrap.addEventListener("wheel", e => {
    e.preventDefault(); e.stopPropagation();
    const v = Math.min(100, Math.max(0, +range.value + (e.deltaY < 0 ? 5 : -5)));
    setVol(v / 100); onVolume(v / 100);
  }, { passive: false });

  const place = () => {
    const dock = document.getElementById("addon-dock");
    if (dock) {
      if (wrap.parentElement !== dock) { dock.appendChild(wrap); wrap.classList.remove("aud-fixed"); }
      // the dock is owned by the HUD; if nobody has styled it yet, give it a minimal fallback stack
      const cs = getComputedStyle(dock);
      dock.classList.toggle("aud-dock-fallback", cs.position === "static" && !dock.classList.contains("styled"));
    } else if (!wrap.isConnected) { wrap.classList.add("aud-fixed"); document.body.appendChild(wrap); }
  };
  place();
  return {
    el: wrap,
    place,
    set(mutedNow, armed) { isMuted = mutedNow; paint(armed); },
    setVolume: setVol,
  };
}
