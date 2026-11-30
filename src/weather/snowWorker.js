// Snow-cover tiles off the main thread: fetch the satellite tile, classify ground, paint snow.
import { paintSnow } from "./snowTile.js";

let cv = null, cx = null;
self.onmessage = async ev => {
  const { id, url, x, y, level, cover } = ev.data;
  try {
    if (!cv) { cv = new OffscreenCanvas(256, 256); cx = cv.getContext("2d", { willReadFrequently: true }); }
    let px = null;
    if (url) {
      try {
        const r = await fetch(url, { mode: "cors", credentials: "omit" });
        if (r.ok) {
          const bmp = await createImageBitmap(await r.blob());
          cx.clearRect(0, 0, 256, 256);
          cx.drawImage(bmp, 0, 0, 256, 256);
          bmp.close?.();
          px = cx.getImageData(0, 0, 256, 256).data;
        }
      } catch { px = null; }
    }
    const out = new ImageData(256, 256);
    paintSnow(out.data, px, x, y, level, cover);
    const oc = new OffscreenCanvas(256, 256);
    oc.getContext("2d").putImageData(out, 0, 0);
    const bmp = oc.transferToImageBitmap();
    self.postMessage({ id, bmp }, [bmp]);
  } catch (e) {
    self.postMessage({ id, err: String(e?.message || e) });
  }
};
