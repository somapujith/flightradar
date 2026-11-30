// AeroScope service worker (registered by src/addons.js in production builds, scope "/").
// Repeat visits load the app from Cache Storage instead of the network:
//  - files of the build (hashed /assets/*, the Cesium static folder, fonts, sky, models, data,
//    brand ...): cache-first. The build injects a manifest below (path -> content hash, see
//    vite.config.js). A stored copy is verified against it (SHA-256) before it is cached and is only
//    served while its hash matches, so a deploy refetches exactly the files whose content changed.
//  - navigations to "/" (index.html): network-first; the cached copy is used when the network fails
//    or takes longer than NAV_TIMEOUT_MS (e.g. a sleeping backend that also serves the page).
//    Other navigations go to the network untouched. Navigation preload is on, so the page request
//    never waits for this worker to boot.
//  - NASA Black Marble 2016 night-light tiles (a fixed-date layer that GIBS sends with no-store, so
//    the HTTP cache never keeps it): cache-first, capped at TILE_MAX entries.
//  - never: /api/*, /ws, /terrain/*, any other cross-origin request, non-GET, range requests,
//    requests made with cache: "no-store" / "reload".
// Updates: every deploy that changes a file changes this script (the manifest), so the browser
// installs the new worker; it takes over at once (skipWaiting + clients.claim) and its activate
// step deletes entries the new build no longer references (the previous build's hashed /assets are
// kept one generation for tabs still running it) and every cache of another scheme version.
// Kill switch: localStorage.sw = "off" (src/addons.js then unregisters), or deploy a worker that
// calls self.registration.unregister().
const M = /*__AEROSCOPE_MANIFEST__*/ { build: "dev", base: "/", files: {}, precache: [] } /*__END__*/;
const SCHEME = "v1"; // bump to drop every cache of this worker
const FILES = `aeroscope-files-${SCHEME}`, PAGES = `aeroscope-pages-${SCHEME}`, TILES = `aeroscope-tiles-${SCHEME}`;
const PREV = "/__sw/previous-assets"; // JSON list of the previous build's hashed /assets (kept one generation)
const NAV_TIMEOUT_MS = 4000;
const TILE_MAX = 800;
const BLACK_MARBLE = /^https:\/\/gibs\.earthdata\.nasa\.gov\/wmts\/[^?]*\/VIIRS_Black_Marble\/default\/\d{4}-\d{2}-\d{2}\//;
const ORIGIN = self.location.origin;
const BASE = (M.base || "/").replace(/\/$/, "");
const NEVER = new RegExp(`^${BASE}/(api|ws|terrain)(/|$)`);
const HASHED = new RegExp(`^${BASE}/assets/`);

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const digest = async buf => hex(await crypto.subtle.digest("SHA-256", buf)).slice(0, 12);
const keyOf = p => new Request(ORIGIN + p);
const foreign = new Set(); // client ids whose page belongs to another build (served from network)

/** store body (verified against the manifest hash) under the bare path; returns the stored Response or null */
async function store(cache, p, res) {
  if (!res || res.status !== 200 || res.type !== "basic") return null;
  const want = M.files[p];
  if (!want) return null;
  const type = res.headers.get("content-type") || "";
  if (/text\/html/.test(type) && !/\.html$/.test(p)) return null; // SPA fallback page for a missing file
  const body = await res.arrayBuffer();
  if ((await digest(body)) !== want) return null;
  const out = new Response(body, { status: 200, headers: { "content-type": type, "x-aeroscope-hash": want } });
  await cache.put(keyOf(p), out.clone());
  return out;
}

/** fetch from the HTTP cache only (no network): used to fill the cache with what the page already loaded */
async function adopt(cache, p) {
  if (!M.files[p] || (await cache.match(keyOf(p)))?.headers.get("x-aeroscope-hash") === M.files[p]) return;
  try { await store(cache, p, await fetch(ORIGIN + p, { cache: "only-if-cached", mode: "same-origin" })); } catch { /* not in the HTTP cache */ }
}

self.addEventListener("install", event => {
  self.skipWaiting();
  event.waitUntil((async () => {
    const cache = await caches.open(FILES);
    // startup-critical files, from the HTTP cache only (never competes with the page for bandwidth);
    // whatever is missing is cached on its first request through the fetch handler
    for (const p of M.precache || []) await adopt(cache, p);
  })().catch(() => {}));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("aeroscope-") && ![FILES, PAGES, TILES].includes(k)) await caches.delete(k);
    await caches.delete(PAGES); // a cached index.html may reference a previous build
    const cache = await caches.open(FILES);
    const retained = new Set(await cache.match(keyOf(PREV)).then(r => (r ? r.json() : []), () => []));
    const retain = [];
    for (const req of await cache.keys()) {
      const p = new URL(req.url).pathname;
      if (p === PREV) continue;
      if (M.files[p]) {
        // still part of the build: keep it if the content is unchanged
        if ((await cache.match(req))?.headers.get("x-aeroscope-hash") !== M.files[p]) await cache.delete(req);
      } else if (HASHED.test(p) && !retained.has(p)) retain.push(p); // previous build's chunk: keep one more generation
      else await cache.delete(req);
    }
    await cache.put(keyOf(PREV), new Response(JSON.stringify(retain), { headers: { "content-type": "application/json" } }));
    // navigation preload: the page request starts in parallel with booting this worker
    try { await self.registration.navigationPreload?.enable(); } catch { /* unsupported */ }
    await self.clients.claim();
  })());
});

self.addEventListener("message", event => {
  const d = event.data;
  if (d?.type === "version") { event.ports?.[0]?.postMessage({ build: M.build, scheme: SCHEME }); return; } // diagnostics
  if (d?.type !== "seen" || !Array.isArray(d.urls)) return;
  // the page reports what it loaded before this worker controlled it: copy those from the HTTP cache
  event.waitUntil((async () => {
    const cache = await caches.open(FILES);
    for (const u of d.urls.slice(0, 2000)) {
      let url;
      try { url = new URL(u); } catch { continue; }
      if (url.origin === ORIGIN) await adopt(cache, url.pathname);
    }
  })().catch(() => {}));
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range") || req.cache === "no-store" || req.cache === "reload") return;
  const url = new URL(req.url);
  if (url.origin !== ORIGIN) {
    if (BLACK_MARBLE.test(req.url) && req.mode === "cors") event.respondWith(tile(req));
    return;
  }
  const p = url.pathname;
  if (req.mode === "navigate") {
    if (p === `${BASE}/` || p === `${BASE}/index.html`) event.respondWith(page(event));
    else event.respondWith(Promise.resolve(event.preloadResponse).then(pre => pre || fetch(req))); // network as is (uses the preload)
    return;
  }
  if (NEVER.test(p)) return;
  // a page of another build (newer deploy, this worker not yet updated): only content-addressed
  // /assets may come from the cache; anything else is revalidated with the server, so the page
  // never gets this build's (or a max-age HTTP-cache) copy of a file its own build changed
  if (!HASHED.test(p) && event.clientId && foreign.has(event.clientId)) { event.respondWith(fetch(revalidate(req))); return; }
  if (!M.files[p] && !HASHED.test(p)) return;
  event.respondWith(file(event, p));
});

// unhashed paths are fetched with a conditional request (cheap 304 when unchanged): the server's
// max-age (1 h on the Node server) could otherwise hand back a copy from before the last deploy
const revalidate = req => new Request(req, { cache: "no-cache" });

async function file(event, p) {
  const cache = await caches.open(FILES);
  const hit = await cache.match(keyOf(p));
  if (hit && (HASHED.test(p) || hit.headers.get("x-aeroscope-hash") === M.files[p])) return hit;
  const res = await fetch(HASHED.test(p) ? event.request : revalidate(event.request));
  if (M.files[p] && res.status === 200) event.waitUntil(store(cache, p, res.clone()).catch(() => {}));
  return res;
}

async function page(event) {
  const cache = await caches.open(PAGES);
  const net = Promise.resolve(event.preloadResponse).then(pre => pre || fetch(event.request)).then(async res => {
    if (res.status === 200 && (res.headers.get("content-type") || "").includes("text/html")) {
      const html = await res.clone().text();
      // the page's entry chunk tells which build it is
      const entry = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1] || "";
      const ours = !!M.files[new URL(entry, ORIGIN).pathname];
      if (ours) await cache.put(keyOf(`${BASE}/`), res.clone());
      else {
        if (event.resultingClientId) foreign.add(event.resultingClientId);
        self.registration.update().catch(() => {});
      }
    }
    return res;
  });
  event.waitUntil(net.catch(() => {}));
  const cached = await cache.match(keyOf(`${BASE}/`));
  if (!cached) return net;
  let timer;
  const slow = new Promise(resolve => { timer = setTimeout(() => resolve(cached), NAV_TIMEOUT_MS); });
  try { return await Promise.race([net, slow]); }
  catch { return cached; }
  finally { clearTimeout(timer); }
}

async function tile(req) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(req, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.status === 200 && res.type === "cors") {
    const copy = res.clone();
    (async () => {
      await cache.put(req, copy);
      const keys = await cache.keys();
      for (let i = 0; i < keys.length - TILE_MAX; i++) await cache.delete(keys[i]);
    })().catch(() => {});
  }
  return res;
}
