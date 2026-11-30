// Night-lights worker: fetches + decodes OpenFreeMap vector tiles (LRU, de-duplicated), builds the
// smooth Black Marble radiance field for a tile (cubic B-spline over the texel window the main
// thread sends) and paints the tile on OffscreenCanvas (paint.js). Replies with a straight-alpha
// RGBA buffer (transferred, zero-copy).
import { decodeTile } from "./mvt.js";
import { WANTED, prepare, paintTile, vzFor } from "./paint.js";

const TILEJSON = "https://tiles.openfreemap.org/planet";
const MAX_CACHE = 36;

let tpl = null;
function template() {
  if (!tpl) {
    tpl = fetch(TILEJSON).then(r => (r.ok ? r.json() : Promise.reject(new Error("tilejson " + r.status)))).then(j => j.tiles[0]);
    tpl.catch(() => { setTimeout(() => { tpl = null; }, 5000); });
  }
  return tpl;
}

const cache = new Map(); // "z/x/y" -> Promise<prepared | null>
function vtile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  let p = cache.get(key);
  if (p) { cache.delete(key); cache.set(key, p); return p; }
  p = template()
    .then(t => fetch(t.replace("{z}", z).replace("{x}", x).replace("{y}", y)))
    .then(r => {
      if (r.status === 404 || r.status === 204) return null;
      if (!r.ok) throw new Error("tile HTTP " + r.status);
      return r.arrayBuffer();
    })
    .then(buf => (buf && buf.byteLength ? prepare(decodeTile(buf, WANTED), z, x, y) : null));
  p.catch(() => cache.delete(key));
  cache.set(key, p);
  while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return p;
}

/** cubic B-spline (C2-smooth, never overshoots) resampling of the radiance window -> n x n, 0..1 */
function radianceField(bm) {
  const { win, ww, u0, v0, du, n } = bm;
  const out = new Float32Array(n * n);
  const wx = new Float32Array(n * 4), ix = new Int32Array(n);
  const wy = new Float32Array(n * 4), iy = new Int32Array(n);
  const weights = (t, w, o) => {
    const t2 = t * t, t3 = t2 * t, s = 1 - t;
    w[o] = (s * s * s) / 6;
    w[o + 1] = (3 * t3 - 6 * t2 + 4) / 6;
    w[o + 2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
    w[o + 3] = t3 / 6;
  };
  for (let i = 0; i < n; i++) {
    const u = u0 + i * du, b = Math.floor(u);
    ix[i] = b - 1; weights(u - b, wx, i * 4);
    const v = v0 + i * du, c = Math.floor(v);
    iy[i] = c - 1; weights(v - c, wy, i * 4);
  }
  for (let j = 0; j < n; j++) {
    const r0 = iy[j] * ww;
    const y0 = wy[j * 4], y1 = wy[j * 4 + 1], y2 = wy[j * 4 + 2], y3 = wy[j * 4 + 3];
    for (let i = 0; i < n; i++) {
      const c = r0 + ix[i];
      const x0 = wx[i * 4], x1 = wx[i * 4 + 1], x2 = wx[i * 4 + 2], x3 = wx[i * 4 + 3];
      const a = c, b = c + ww, d = c + 2 * ww, f = c + 3 * ww;
      const s =
        y0 * (x0 * win[a] + x1 * win[a + 1] + x2 * win[a + 2] + x3 * win[a + 3]) +
        y1 * (x0 * win[b] + x1 * win[b + 1] + x2 * win[b + 2] + x3 * win[b + 3]) +
        y2 * (x0 * win[d] + x1 * win[d + 1] + x2 * win[d + 2] + x3 * win[d + 3]) +
        y3 * (x0 * win[f] + x1 * win[f + 1] + x2 * win[f + 2] + x3 * win[f + 3]);
      out[j * n + i] = s / 255;
    }
  }
  return out;
}

self.onmessage = async e => {
  const m = e.data;
  const req = m.req;
  try {
    if (m.t !== "tile") return;
    const t0 = performance.now();
    const vz = vzFor(m.L);
    const k = m.L - vz;
    const P = await vtile(vz, m.x >> k, m.y >> k);
    const t1 = performance.now();
    const field = m.bm ? radianceField(m.bm) : null;
    const t2 = performance.now();
    if (!P || !P.n) {
      // no vector features (sea, desert...): nothing lit
      self.postMessage({ req, empty: true, fetchMs: t1 - t0, fieldMs: t2 - t1, paintMs: 0 });
      return;
    }
    const r = paintTile(P, m.x, m.y, m.L, m.S, { q: m.q, field, skip: m.skip });
    const t3 = performance.now();
    if (!r.data) { self.postMessage({ req, empty: true, fetchMs: t1 - t0, fieldMs: t2 - t1, paintMs: t3 - t2 }); return; }
    const buf = r.data.buffer;
    self.postMessage({ req, buf, w: m.S, h: m.S, fetchMs: t1 - t0, fieldMs: t2 - t1, paintMs: t3 - t2 }, [buf]);
  } catch (err) {
    self.postMessage({ req, err: String(err?.message || err) });
  }
};
