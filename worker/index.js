// Cloudflare Worker for flightradar.<account>.workers.dev
//
// Serves the built site (static assets from dist/) and forwards the live-data API to the Node
// backend (server/index.js), which runs wherever Node can run continuously and is reached
// through a cloudflared tunnel:
//   /api/*  -> BACKEND_ORIGIN/api/*   (HTTP, passed through as-is)
//   /ws     -> BACKEND_ORIGIN/ws      (WebSocket upgrade passed through)
// BACKEND_ORIGIN is a Worker variable (dashboard: Settings -> Variables), e.g.
// https://radar-backend.example.com or a https://<random>.trycloudflare.com quick tunnel.

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS", "access-control-allow-headers": "*" };

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith("/api/") || url.pathname === "/ws";
    if (!isApi) return env.ASSETS.fetch(request);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-max-age": "86400" } });

    const origin = (env.BACKEND_ORIGIN || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(origin)) return json(503, { error: "backend not configured", hint: "set the BACKEND_ORIGIN variable on this Worker to the cloudflared tunnel URL" });

    const target = new URL(url.pathname + url.search, origin);
    // new Request(target, request) keeps method, headers (incl. Upgrade: websocket) and body,
    // so WebSocket handshakes pass straight through to the backend
    const upstream = new Request(target, request);
    try {
      const res = await fetch(upstream);
      if (res.status === 101) return res; // WebSocket: hand the upgraded socket back untouched
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
      return out;
    } catch (e) {
      return json(502, { error: "backend unreachable", detail: String(e && e.message || e) });
    }
  },
};
