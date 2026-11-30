// Touch input helpers (self-installing; mouse input is never affected).
//
// Fat-finger picking: a fingertip covers ~40 px while an aircraft icon is ~14 px. While a touch /
// pen tap is being dispatched (window capture pointerup -> Cesium's LEFT_CLICK handlers on the
// canvas -> window bubble pointerup), scene.pick(position) with the default 3 px box keeps an exact
// aircraft / airport hit and otherwise returns the aircraft (else airport) nearest to the finger
// within TOUCH_R px, falling back to the exact hit. Every LEFT_CLICK consumer (selection in
// main.js, the drone cam's "tap on empty sky" exit, add-ons) therefore agrees on what was tapped,
// and the result is memoised per tap: the 4-5 consumers cost one or two GPU picks instead of one each.
//
// Page gestures: iOS Safari ignores user-scalable=no, so its proprietary pinch gesture events are
// cancelled (CSS touch-action handles every other browser, see mobile.css).

export const TOUCH_R = 22; // CSS px around the fingertip

const isAircraft = p => p?.id?.type === "aircraft";
const isAirport = p => p?.id?.type === "airport";
const isTarget = p => isAircraft(p) || isAirport(p);

let tap = null; // { memo: Map } while a touch tap is being dispatched

function fatPick(scene, pick, pos) {
  const exact = pick(pos);
  if (isTarget(exact)) return exact;
  const px = Math.max(9, Math.round(2 * TOUCH_R * (scene.pixelRatio || 1))); // pick box is in canvas px
  const wide = pick(pos, px, px); // nearest pickable object to the finger
  if (isTarget(wide)) return wide;
  if (!wide) return exact;
  // something else (a building, a vehicle) is nearer the fingertip: look past it
  let hits = [];
  try { hits = scene.drillPick(pos, 6, px, px); } catch { /* keep the exact hit */ }
  return hits.find(isAircraft) || hits.find(isAirport) || exact;
}

function install(scene) {
  if (scene.__touchPick) return;
  scene.__touchPick = true;
  const pick = scene.pick.bind(scene);
  scene.pick = function (pos, width, height) {
    if (!tap || width !== undefined || height !== undefined || !pos) return pick(pos, width, height);
    const k = `${Math.round(pos.x)},${Math.round(pos.y)}`;
    if (!tap.memo.has(k)) tap.memo.set(k, fatPick(scene, pick, pos));
    return tap.memo.get(k);
  };
  const canvas = scene.canvas;
  addEventListener("pointerup", e => {
    if (e.pointerType !== "mouse" && e.target === canvas) { tap = { memo: new Map() }; setTimeout(done, 0); }
  }, true);
  function done() { tap = null; }
  addEventListener("pointerup", done);
  addEventListener("pointercancel", done, true);
}

if (typeof window !== "undefined") {
  // iOS Safari: no page pinch-zoom (the globe and the drone cam handle their own pinch)
  for (const t of ["gesturestart", "gesturechange"]) document.addEventListener(t, e => e.preventDefault(), { passive: false });
  const t = setInterval(() => {
    const scene = window.__radar?.viewer?.scene;
    if (!scene) return;
    clearInterval(t);
    install(scene);
  }, 200);
}
