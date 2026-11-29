// Paint worker: keeps the prepared areas (with Path2D caches) and paints map tiles / water masks
// on OffscreenCanvas so the main thread (and the 3D frame rate) never waits for the brushes.
import { hydrate, paintTile, paintMask } from "./paintCore.js";

const areas = new Map();

self.onmessage = e => {
  const m = e.data;
  try {
    if (m.t === "area") { areas.set(m.id, hydrate(m.area)); return; }
    if (m.t === "drop") { areas.delete(m.id); return; }
    const A = areas.get(m.id);
    if (!A) { self.postMessage({ req: m.req, err: "no area" }); return; }
    if (m.t === "tile") {
      const t0 = performance.now();
      const bmp = paintTile(A, m.style, { x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1 }, m.shadow);
      self.postMessage({ req: m.req, bmp, ms: performance.now() - t0 }, [bmp]);
    } else if (m.t === "mask") {
      const bmp = paintMask(A, m.size);
      self.postMessage({ req: m.req, bmp }, [bmp]);
    }
  } catch (err) {
    self.postMessage({ req: m.req, err: String(err?.message || err) });
  }
};
