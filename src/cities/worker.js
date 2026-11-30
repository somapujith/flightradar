// City tile worker: fetch (with abort) -> decode the MVT `building` layer -> build packed geometry
// (build.js) -> transfer the buffers back. Fetches overlap; the CPU-bound builds run one at a time
// (latest-requested last: the main thread already orders requests nearest-first).
import { decodeLayer } from "./mvt.js";
import { buildTile } from "./build.js";

const jobs = new Map(); // id -> AbortController
let chain = Promise.resolve();

self.onmessage = e => {
  const m = e.data;
  if (m.t === "cancel") { jobs.get(m.id)?.abort(); jobs.delete(m.id); return; }
  if (m.t !== "tile") return;
  const ac = new AbortController();
  jobs.set(m.id, ac);
  const t0 = performance.now();
  let notFound = false;
  const net = (async () => {
    const r = await fetch(m.url, { signal: ac.signal, mode: "cors", credentials: "omit" });
    if (r.status === 204 || r.status === 404) { notFound = r.status === 404; return null; } // empty tile (sea / no data)
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.arrayBuffer();
  })();
  net.then(buf => {
    const tNet = performance.now() - t0;
    chain = chain.then(() => {
      if (ac.signal.aborted) return;
      const t1 = performance.now();
      let res = null;
      if (buf && buf.byteLength) {
        const layer = decodeLayer(buf, "building");
        if (layer && layer.features.length) res = buildTile(layer, { z: m.z, x: m.x, y: m.y });
        if (res && !res.nv) res = null; // nothing drawable (only degenerate / hidden footprints)
      }
      jobs.delete(m.id);
      if (!res) { self.postMessage({ t: "tile", id: m.id, empty: true, notFound, bytes: buf?.byteLength || 0, net: tNet }); return; }
      res.stats.net = Math.round(tNet);
      res.stats.cpu = Math.round(performance.now() - t1);
      res.stats.kb = Math.round((buf.byteLength || 0) / 1024);
      self.postMessage({ t: "tile", id: m.id, res }, [res.verts, res.idx.buffer, res.meta.buffer, res.ranges.buffer]);
    }).catch(err => { jobs.delete(m.id); self.postMessage({ t: "tile", id: m.id, error: String(err?.message || err) }); });
  }, err => {
    jobs.delete(m.id);
    if (ac.signal.aborted) return;
    self.postMessage({ t: "tile", id: m.id, error: String(err?.message || err), net: true });
  });
};
