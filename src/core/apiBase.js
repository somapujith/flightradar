// Backend location. By default the API and WebSocket are same-origin (the Node server also serves
// the site). For a split deploy (static frontend on Vercel / Cloudflare, Node backend elsewhere)
// build with VITE_API_URL=https://backend.example.com - then every `/api/...` request (main thread
// and workers) and the /ws socket go to that origin. The server already sends CORS headers.
// Imported first by main.js so the fetch shim is in place before anything requests /api.

const raw = (import.meta.env.VITE_API_URL || "").trim().replace(/\/+$/, "");
export const API_BASE = /^https?:\/\//.test(raw) ? raw : "";

/** absolute URL for an /api path (unchanged when same-origin) */
export const apiUrl = path => (API_BASE && path.startsWith("/api/") ? API_BASE + path : path);

/** WebSocket URL of the live feed */
export function wsUrl() {
  if (API_BASE) return API_BASE.replace(/^http/, "ws") + "/ws";
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}

// Route relative /api requests to the backend without touching every caller.
if (API_BASE && typeof globalThis.fetch === "function" && !globalThis.fetch.__apiBase) {
  const orig = globalThis.fetch.bind(globalThis);
  const patched = (input, init) => {
    if (typeof input === "string") input = apiUrl(input);
    else if (input instanceof URL && input.origin === location.origin && input.pathname.startsWith("/api/")) input = new URL(API_BASE + input.pathname + input.search);
    return orig(input, init);
  };
  patched.__apiBase = true;
  globalThis.fetch = patched;
}
