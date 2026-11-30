import { apiUrl } from "../core/apiBase.js";

const screen = () => document.getElementById("loading");
// Backend wake-up (free Render instances sleep after ~15 min without visitors and take ~30-60 s
// to start): "checking" -> "ok", or "checking" -> "waking" -> "ok". While waking, the screen
// stays up (with an elapsed timer) until the server answers and the first flights arrive.
const PROBE_FIRST_MS = 3500, PROBE_MS = 25000, PROBE_EVERY_MS = 3000, WAKE_GIVE_UP_MS = 180000, FIRST_TRAFFIC_WAIT_MS = 20000;
let backend = "checking", wakeStartedAt = 0, wakeTicker, pendingFinish = null, trafficWait;
let probeController, probeTimeout, probeDelay, resolveProbeDelay, watchStopped = false;
const stages = { airports: "Preflight check: loading airports and runways…", traffic: "Establishing the live flight data link…", globe: "Bringing your 3D airspace into view…" };
let initialized = false, failed = false, finishing = false;
let startedAt = 0, finishTimer, exitTimer, watchdog, disposeAircraft;
let traffic = "pending";
let backgroundObserver;
const backgroundNodes = new Set();

function holdBackground(node) {
  if (!(node instanceof HTMLElement) || node.id === "loading" || /^(SCRIPT|STYLE|LINK|NOSCRIPT)$/.test(node.tagName)) return;
  if (!node.inert || ["cesium", "hud"].includes(node.id)) {
    backgroundNodes.add(node);
    node.inert = true;
  }
}

function markStage(stage, state) {
  const el = screen()?.querySelector(`[data-stage="${stage}"]`);
  if (!el) return;
  el.dataset.state = state;
  el.setAttribute("aria-label", `${el.textContent.trim()}: ${state === "done" ? "ready" : state === "active" ? "connecting" : state}`);
}

function releaseBackground() {
  backgroundObserver?.disconnect();
  for (const node of backgroundNodes) node.inert = false;
  backgroundNodes.clear();
  document.removeEventListener("keydown", shieldKeys, true);
}

function shieldKeys(event) {
  // The HUD and add-ons register document shortcuts before startup is complete.
  // Keep native button/summary/Tab behavior but stop shortcuts behind the screen.
  if (event.target === document || event.target === document.body || !screen()?.contains(event.target)) {
    event.stopImmediatePropagation();
  }
}

export function initStartup() {
  if (initialized || !screen()) return;
  initialized = true;
  startedAt = performance.now();
  const el = screen();
  Array.from(document.body.children).forEach(holdBackground);
  backgroundObserver = new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(holdBackground)));
  backgroundObserver.observe(document.body, { childList: true });
  // Prevent document-level radar shortcuts even when a startup control has focus.
  el.addEventListener("keydown", event => event.stopPropagation());
  document.addEventListener("keydown", shieldKeys, true);
  el.querySelector("#startup-retry").addEventListener("click", () => location.reload());
  markStage("airports", "active");
  watchdog = setTimeout(() => setStartupLoading("Startup is taking longer than expected. Please check your connection and try again.", true), 45000);
  watchBackend();
  // the 3D aircraft (plain WebGL, ~6 kB) mounts after the screen's first paint, never before it
  const painted = new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
  Promise.all([import("./startAircraft.js"), painted]).then(([{ mountStartupAircraft }]) => {
    if (screen() && !failed && !screen().classList.contains("done")) {
      disposeAircraft = mountStartupAircraft(el.querySelector(".startup-aircraft"));
      if (el.classList.contains("departing")) disposeAircraft.depart?.();
    }
  }).catch(error => {
    console.warn("[startup] Using static aircraft", error);
    const aircraft = screen()?.querySelector(".startup-aircraft");
    if (aircraft) {
      aircraft.disabled = true;
      aircraft.setAttribute("aria-label", "Aircraft illustration");
      screen().querySelector(".startup-interaction-hint").hidden = true;
    }
  });
}

export function updateStartupTraffic(connected, count) {
  if (!screen() || failed) return;
  traffic = connected ? (count > 0 ? "done" : "waiting") : "active";
  if (backend === "waking") return; // the wake-up view owns the live-feeds stage until the server answers
  markStage("traffic", traffic);
  if (traffic === "done" && trafficWait) { clearTimeout(trafficWait); trafficWait = null; releasePendingFinish(); }
}

// ------------------------------------------------------------------ backend wake-up
async function probeBackend(timeoutMs) {
  const controller = new AbortController();
  probeController = controller;
  probeTimeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl("/api/health"), { cache: "no-store", signal: controller.signal });
    if (!res.ok || !(res.headers.get("content-type") || "").includes("json")) return false;
    const j = await res.json();
    return !!j && typeof j === "object" && "counts" in j;
  } catch { return false; }
  finally {
    clearTimeout(probeTimeout);
    if (probeController === controller) probeController = null;
  }
}

async function watchBackend() {
  const awake = await probeBackend(PROBE_FIRST_MS);
  if (failed || watchStopped || !screen()) return;
  if (awake) { backend = "ok"; releasePendingFinish(); return; }
  enterWaking();
  while (!failed && !watchStopped && screen() && backend === "waking") {
    if (performance.now() - wakeStartedAt > WAKE_GIVE_UP_MS) {
      clearInterval(wakeTicker);
      setStartupLoading("The live flight server didn’t wake up. Please try again in a minute.", true);
      return;
    }
    const awake = await probeBackend(PROBE_MS);
    if (failed || watchStopped || !screen()) return;
    if (awake) { leaveWaking(); return; }
    await new Promise(resolve => {
      resolveProbeDelay = resolve;
      probeDelay = setTimeout(() => { resolveProbeDelay = null; resolve(); }, PROBE_EVERY_MS);
    });
  }
}

function stopBackendWatch() {
  watchStopped = true;
  clearInterval(wakeTicker);
  clearTimeout(trafficWait);
  clearTimeout(probeTimeout);
  clearTimeout(probeDelay);
  probeController?.abort();
  probeController = null;
  resolveProbeDelay?.();
  resolveProbeDelay = null;
  trafficWait = null;
  pendingFinish = null;
}

function enterWaking() {
  const el = screen();
  if (!el) return;
  backend = "waking";
  wakeStartedAt = performance.now();
  clearTimeout(watchdog); // the generic 45 s watchdog would fire mid-wake; WAKE_GIVE_UP_MS covers it
  el.classList.add("waking");
  el.querySelector("#startup-title").textContent = "Waking up the flight server";
  el.querySelector(".startup-callsign").firstChild.textContent = "AEROSCOPE, STAND BY";
  el.querySelector("#startup-detail").textContent = "Our live-data server rests when nobody is watching. It’s starting up now and will begin streaming flights from around the world in about a minute. You don’t need to do anything.";
  const st = el.querySelector('[data-stage="traffic"]');
  if (st) { st.dataset.label ??= st.lastChild.textContent; st.lastChild.textContent = "Waking server"; }
  markStage("traffic", "active");
  const tick = () => {
    if (backend !== "waking" || failed || watchStopped || !screen()) return;
    const s = Math.round((performance.now() - wakeStartedAt) / 1000);
    el.querySelector("#loading-text").textContent = s < 50
      ? `Starting the live flight server… ${s} s (usually under a minute)`
      : `The live flight server is still starting… ${s} s.`;
  };
  tick();
  wakeTicker = setInterval(tick, 1000);
}

function leaveWaking() {
  if (failed || watchStopped || !screen()) return;
  backend = "ok";
  clearInterval(wakeTicker);
  const el = screen();
  if (!el) return;
  el.classList.remove("waking");
  const st = el.querySelector('[data-stage="traffic"]');
  if (st?.dataset.label) st.lastChild.textContent = st.dataset.label;
  el.querySelector("#startup-title").textContent = "Connecting to the skies";
  el.querySelector("#startup-detail").textContent = "The flight server is online. We’re waiting for live flight positions before opening your radar. If the feed takes longer, it will keep connecting in the background.";
  el.querySelector("#loading-text").textContent = "Server is up. Receiving the first live flights…";
  markStage("traffic", traffic === "done" ? "done" : "active");
  if (traffic === "done") { releasePendingFinish(); return; }
  // give the live feed a moment to deliver its first snapshot before opening the radar
  trafficWait = setTimeout(() => { trafficWait = null; releasePendingFinish(); }, FIRST_TRAFFIC_WAIT_MS);
}

function releasePendingFinish() {
  if (pendingFinish === null || failed || finishing) return;
  const ready = pendingFinish;
  pendingFinish = null;
  finishStartup(ready);
}

export function setStartupLoading(text, error = false, stage = "airports") {
  const el = screen();
  if (!el) return;
  if (!initialized) initStartup();
  if (error) {
    failed = true;
    finishing = false;
    clearTimeout(watchdog); clearTimeout(finishTimer); clearTimeout(exitTimer);
    stopBackendWatch();
    disposeAircraft?.cancelDeparture?.();
    disposeAircraft?.();
    disposeAircraft = null;
    el.classList.remove("done", "ready", "departing", "waking");
    el.classList.add("error");
    el.querySelector("#startup-title").textContent = "Let’s try that again";
    el.querySelector(".startup-callsign").firstChild.textContent = "CONNECTION ON HOLD";
    el.querySelector("#loading-text").textContent = text;
    el.querySelector("#startup-detail").textContent = "The radar couldn’t finish starting. Check your connection, then reload to reconnect.";
    el.querySelector("#startup-retry").hidden = false;
    const aircraft = el.querySelector(".startup-aircraft");
    aircraft.disabled = true;
    aircraft.removeAttribute("aria-disabled");
    aircraft.setAttribute("aria-label", "Aircraft illustration");
    el.querySelector(".startup-interaction-hint").hidden = true;
    el.querySelectorAll('[data-state="active"], [data-state="waiting"]').forEach(item => markStage(item.dataset.stage, "error"));
    return;
  }
  if (failed || finishing) return;
  if (!text) {
    // the globe is ready; hold the screen while the backend is still being checked / woken,
    // or (after a wake-up) until the first flights arrive
    if (backend !== "ok" || trafficWait) { pendingFinish = stage !== "globe-pending"; return; }
    finishStartup(stage !== "globe-pending");
    return;
  }
  if (backend !== "waking") el.querySelector("#loading-text").textContent = stages[stage] || text;
  if (stage !== "airports") markStage("airports", "done");
  if (stage === "traffic") markStage("traffic", traffic === "done" ? "done" : "active");
  if (stage === "globe") markStage("globe", "active");
}

function finishStartup(globeReady) {
  finishing = true;
  clearTimeout(watchdog);
  markStage("airports", "done");
  markStage("globe", globeReady ? "done" : "waiting");
  finishTimer = setTimeout(() => {
    const el = screen();
    if (!el || failed) return;
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.classList.add("ready", "departing");
    el.querySelector(".startup-aircraft").setAttribute("aria-disabled", "true");
    disposeAircraft?.depart?.();
    el.querySelector("#startup-title").textContent = globeReady ? "AeroScope, cleared to explore" : "Your radar is opening";
    el.querySelector(".startup-callsign").firstChild.textContent = globeReady ? "RADAR HANDOFF" : "RADAR STANDING BY";
    el.querySelector("#loading-text").textContent = !globeReady ? "Map imagery is still loading in the background…" : traffic === "done" ? "Your live flight radar is ready." : "Radar ready. Listening for live flights…";
    exitTimer = setTimeout(() => {
      const focused = el.contains(document.activeElement);
      el.classList.add("done");
      exitTimer = setTimeout(() => {
        el.remove();
        disposeAircraft?.();
        disposeAircraft = null;
        stopBackendWatch();
        releaseBackground();
        if (focused) document.getElementById("search")?.focus({ preventScroll: true });
      }, reduceMotion ? 180 : 260);
    }, reduceMotion ? 200 : 650);
  }, Math.max(0, 2200 - (performance.now() - startedAt)));
}
