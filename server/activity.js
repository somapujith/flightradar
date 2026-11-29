// Viewer activity: lets the pollers know when nobody is watching.
//
// index.js reports WebSocket connects / disconnects. Once no client has been connected
// for IDLE_AFTER_SECONDS (default 60 s) the server is "polling idle": FR24 should drop to
// a slow keep-warm rate (the store stays warm, nothing is computed for nobody), and
// resume full speed on the first connect.
//
// Hook for the providers (they read this, nothing is pushed into them):
//   import { pollingIdle, onIdleChange } from "../activity.js";
//   pollingIdle()            -> boolean, cheap, call it every loop iteration
//   onIdleChange(fn)         -> fn(idle) on every transition (e.g. to wake a sleeping loop)
//   KEEP_WARM_SWEEP_SECONDS  -> suggested per-tile revisit interval while idle
// FR24Provider.pickTile uses max(sweepSeconds, KEEP_WARM_SWEEP_SECONDS) as the tile revisit
// interval while pollingIdle(); its sweep loop re-picks every 2 s, so it resumes within ~2 s.
// (Community ADS-B fill has its own idle pause: config.adsb.idleSeconds.)

const num = (v, d) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
export const IDLE_AFTER_MS = num(process.env.IDLE_AFTER_SECONDS, 60) * 1000;
export const KEEP_WARM_SWEEP_SECONDS = num(process.env.FR24_IDLE_SWEEP_SECONDS, 240);

let clients = 0;
let lastClientAt = Date.now(); // server start counts as activity: fill the store first
let idle = false;
const listeners = new Set();

export const connectedClients = () => clients;
/** last moment a client was connected (now while one is) */
export const lastClientSeen = () => (clients > 0 ? Date.now() : lastClientAt);
/** true once zero clients have been connected for more than IDLE_AFTER_MS */
export const pollingIdle = () => idle;
export function onIdleChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function clientConnected() {
  clients++;
  lastClientAt = Date.now();
  update();
}
export function clientDisconnected() {
  clients = Math.max(0, clients - 1);
  lastClientAt = Date.now();
}

function update() {
  const next = clients === 0 && Date.now() - lastClientAt > IDLE_AFTER_MS;
  if (next === idle) return;
  idle = next;
  console.log(idle
    ? `[activity] no clients for ${Math.round(IDLE_AFTER_MS / 1000)} s: FR24 keep-warm (tile revisit >= ${KEEP_WARM_SWEEP_SECONDS} s)`
    : "[activity] client connected: full-rate polling");
  for (const fn of listeners) { try { fn(idle); } catch (e) { console.warn("[activity] listener:", e.message); } }
}
setInterval(update, 5000).unref();
