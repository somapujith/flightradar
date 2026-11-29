import "../core/apiBase.js"; // worker scope: route /api to VITE_API_URL on split deploys
// terrainfx worker: fetches the airport's OSM area context and computes every rock, shrub, tree,
// reed tuft, fence post and the fence / seawall mesh off the main thread (see place.js).
import { placeAll } from "./place.js";

self.onmessage = async e => {
  const m = e.data;
  if (!m || m.t !== "build") return;
  try {
    const r = await fetch(`/api/airport/${encodeURIComponent(m.icao)}/area?bbox=${m.bbox.join(",")}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const raw = await r.json();
    if (!raw || raw.error || !Array.isArray(raw.landuse)) throw new Error(raw?.error || "bad area payload");
    const res = placeAll(raw, m.job);
    const tr = [];
    for (const t of Object.values(res.types)) tr.push(t.buf);
    tr.push(res.mesh.pos, res.mesh.col, res.mesh.uvm, res.mesh.idx);
    self.postMessage({ t: "built", id: m.id, res }, tr);
  } catch (err) {
    self.postMessage({ t: "err", id: m.id, err: String(err?.message || err) });
  }
};
