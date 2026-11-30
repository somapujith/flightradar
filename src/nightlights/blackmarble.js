// NASA GIBS VIIRS Black Marble 2016 tiles (max level 8, ~500 m texels): fetched + decoded once
// (GIBS sends no-cache headers) and shared by the orbit layer, the keyed regional layer and the
// radiance windows that modulate the procedural lights. No Cesium dependency.
export const BM_URL = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png";
export const bmStats = { fetch: 0, fail: 0 };

const bmCache = new Map(); // "z/x/y" -> Promise<{ blob: Blob, rad: Uint8Array } | null>
const BM_MAX = 192; // ~100 KB each (PNG + radiance bytes)
let bmCanvas = null;
/** decoded Black Marble tile: the PNG (for imagery layers) + radiance bytes 0..255 (for fields) */
export function bmTile(z, x, y) {
  const n = 1 << z;
  x = ((x % n) + n) % n;
  if (y < 0 || y >= n) return Promise.resolve(null);
  const key = `${z}/${x}/${y}`;
  let p = bmCache.get(key);
  if (p) { bmCache.delete(key); bmCache.set(key, p); return p; }
  bmStats.fetch++;
  p = fetch(BM_URL.replace("{z}", z).replace("{y}", y).replace("{x}", x))
    .then(r => (r.ok ? r.blob() : null))
    .then(async blob => {
      if (!blob) return null;
      const rgba = await decode(blob);
      // radiance: the navy "moonlit land" (~0.09 luminance) and oceans are 0; cores stay brighter
      // than suburbs (VIIRS saturates in city centres)
      const rad = new Uint8Array(65536);
      for (let i = 0, j = 0; j < 65536; i += 4, j++) {
        const l = (0.3 * rgba[i] + 0.59 * rgba[i + 1] + 0.11 * rgba[i + 2]) / 255;
        rad[j] = 255 * Math.min(1, Math.max(0, (l - 0.1) / 0.85));
      }
      return { blob, rad };
    })
    .catch(() => { bmStats.fail++; return null; });
  p.then(v => { if (!v) setTimeout(() => bmCache.get(key) === p && bmCache.delete(key), 30000); });
  bmCache.set(key, p);
  while (bmCache.size > BM_MAX) bmCache.delete(bmCache.keys().next().value);
  return p;
}

/** PNG blob -> RGBA bytes (256 x 256) */
export async function decode(blob) {
  const bmp = await createImageBitmap(blob);
  bmCanvas ||= new OffscreenCanvas(256, 256);
  const c = bmCanvas.getContext("2d", { willReadFrequently: true });
  c.clearRect(0, 0, 256, 256);
  c.drawImage(bmp, 0, 0, 256, 256);
  bmp.close?.();
  return c.getImageData(0, 0, 256, 256).data;
}

/** radiance window for an imagery tile: the Black Marble texels a smooth (B-spline) field over the
 *  painted tile needs. Level L-1 (capped at 8) already resolves the quarter-res field, and one
 *  Black Marble tile then serves 2x2 imagery tiles (fewer fetches) */
export async function bmWindow(L, x, y, S) {
  const bz = Math.max(0, Math.min(L - 1, 8));
  const W = S + S / 16, n = W / 4; // painted width incl. margin, field resolution
  const f = 256 / S / 2 ** (L - bz); // Black Marble texels per painted texel
  const M = S / 32;
  const u0 = (x * S - M + 2) * f - 0.5, v0 = (y * S - M + 2) * f - 0.5, du = 4 * f;
  const ix0 = Math.floor(u0) - 1, iy0 = Math.floor(v0) - 1;
  const ix1 = Math.floor(u0 + (n - 1) * du) + 2, iy1 = Math.floor(v0 + (n - 1) * du) + 2;
  const ww = ix1 - ix0 + 1, wh = iy1 - iy0 + 1;
  const rows = (1 << bz) * 256;
  const cy = v => Math.max(0, Math.min(rows - 1, v)); // clamp rows at the poles
  const tx0 = Math.floor(ix0 / 256), tx1 = Math.floor(ix1 / 256), ty0 = Math.floor(cy(iy0) / 256), ty1 = Math.floor(cy(iy1) / 256);
  const tiles = new Map();
  const waits = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) waits.push(bmTile(bz, tx, ty).then(t => tiles.set(`${tx},${ty}`, t)));
  await Promise.all(waits);
  if (![...tiles.values()].some(Boolean)) return null;
  const win = new Uint8Array(ww * wh);
  for (let j = 0; j < wh; j++) {
    const iy = cy(iy0 + j), ty = Math.floor(iy / 256), ry = iy - ty * 256;
    for (let i = 0; i < ww; i++) {
      const ix = ix0 + i, tx = Math.floor(ix / 256);
      const t = tiles.get(`${tx},${ty}`);
      win[j * ww + i] = t ? t.rad[ry * 256 + (ix - tx * 256)] : 0;
    }
  }
  return { win, ww, wh, u0: u0 - ix0, v0: v0 - iy0, du, n };
}

