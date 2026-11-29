// Per-airline branding assets for baked liveries: the real airline logo (fetched at runtime from
// /api/airline/:icao/logo -> FlightRadar24 CDN, never stored in the repo) split into its symbol (tail)
// and wordmark (fuselage title), upscaled with alpha re-thresholding so the small source bitmaps keep
// crisp edges, recoloured for contrast against the paint; canvas-text titles as the fallback.
import { schemeFor, hexToRgb } from "./liveryData.js";
import { AIRLINE_IATA } from "../data/aircraftTypes.js";

export const TITLE_ASPECT = 12.8; // title box length / height on the fuselage
const FONTS = {
  sans: px => `700 ${px}px "Helvetica Neue", Helvetica, Arial, sans-serif`,
  wide: px => `900 ${px}px "Arial Black", "Helvetica Neue", Arial, sans-serif`,
  serif: px => `700 ${px}px Georgia, "Times New Roman", serif`,
  italic: px => `italic 800 ${px}px "Helvetica Neue", Arial, sans-serif`,
  thin: px => `400 ${px}px "Segoe UI", "Helvetica Neue", Arial, sans-serif`,
  round: px => `700 ${px}px "Trebuchet MS", Verdana, sans-serif`,
};
export { FONTS };

const canvas = (w, h) => {
  const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  return c;
};

async function loadLogo(icao) {
  try {
    const iata = AIRLINE_IATA[icao] || "";
    const r = await fetch(`/api/airline/${icao}/logo${iata ? `?iata=${iata}` : ""}`);
    if (!r.ok) return null;
    const bmp = await createImageBitmap(await r.blob());
    const c = canvas(bmp.width, bmp.height);
    const g = c.getContext("2d");
    g.drawImage(bmp, 0, 0);
    bmp.close?.();
    return g.getImageData(0, 0, c.width, c.height);
  } catch { return null; }
}

/**
 * Finds the airline symbol inside a logotype (e.g. Delta's widget, Lufthansa's crane, United's globe,
 * Ryanair's harp): the first or last ink run that is roughly square, separated from the rest by a gap,
 * followed/preceded by a long wordmark. Runs in a different colour than the text win.
 * Returns { symbol, wordmark, full } pixel rects (wordmark: what to paint as the fuselage title).
 */
export function analyse(img) {
  const { width: W, height: H, data } = img;
  const col = new Float32Array(W);
  let top = H, bot = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = data[(y * W + x) * 4 + 3] / 255;
    if (a > 0.25) { col[x] += a; top = Math.min(top, y); bot = Math.max(bot, y); }
  }
  if (bot < 0) return null;
  const h = bot - top + 1;
  const segs = [];
  let s0 = -1;
  for (let x = 0; x <= W; x++) {
    const on = x < W && col[x] > 0.6;
    if (on && s0 < 0) s0 = x;
    if (!on && s0 >= 0) { segs.push([s0, x - 1]); s0 = -1; }
  }
  if (!segs.length) return null;
  const all = { x0: segs[0][0], x1: segs.at(-1)[1], y0: top, y1: bot };
  const rect = (x0, x1) => {
    let t = H, d = -1;
    for (let y = 0; y < H; y++) for (let x = x0; x <= x1; x++) if (data[(y * W + x) * 4 + 3] > 64) { t = Math.min(t, y); d = Math.max(d, y); }
    return { x0, x1, y0: t, y1: d };
  };
  const minGap = Math.max(2, h * 0.08);
  const cands = [];
  if (segs.length >= 2) {
    const f = segs[0], l = segs.at(-1);
    if (segs[1][0] - f[1] - 1 >= minGap) cands.push({ r: rect(f[0], f[1]), rest: rect(segs[1][0], all.x1), first: true });
    if (l[0] - segs.at(-2)[1] - 1 >= minGap) cands.push({ r: rect(l[0], l[1]), rest: rect(all.x0, segs.at(-2)[1]), first: false });
  }
  let best = null;
  for (const c of cands) {
    const w = c.r.x1 - c.r.x0 + 1, hh = c.r.y1 - c.r.y0 + 1, rw = c.rest.x1 - c.rest.x0 + 1;
    if (hh < h * 0.6 || w / hh < 0.55 || w / hh > 1.7 || rw < h * 1.5) continue;
    const ca = avgColor(img, c.r), cb = avgColor(img, c.rest);
    const score = w * hh + (Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]) > 0.25 ? 1e4 : 0);
    if (!best || score > best.score) best = { ...c, score };
  }
  let symbol = best?.r || null;
  // fuselage title: the logotype, minus a trailing symbol (United's globe is on the tail only)
  let wordmark = best && !best.first ? best.rest : all;
  if (!symbol && (all.x1 - all.x0 + 1) / h < 2.4) { symbol = all; wordmark = null; }
  if (wordmark && (wordmark.x1 - wordmark.x0 + 1) / h < 2.4) wordmark = null;
  return { symbol, wordmark, full: all };
}

const lumOf = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Upscales a logo region with alpha re-thresholding (crisp edges); optional solid recolour. */
function crisp(img, r, targetH, recolor) {
  const w = r.x1 - r.x0 + 1, h = r.y1 - r.y0 + 1;
  const k = Math.max(1, targetH / h);
  const pad = 2;
  const src = canvas(w + pad * 2, h + pad * 2);
  const sg = src.getContext("2d");
  const id = sg.createImageData(w + pad * 2, h + pad * 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = ((r.y0 + y) * img.width + r.x0 + x) * 4, q = ((y + pad) * (w + pad * 2) + x + pad) * 4;
    id.data[q] = img.data[o]; id.data[q + 1] = img.data[o + 1]; id.data[q + 2] = img.data[o + 2]; id.data[q + 3] = img.data[o + 3];
  }
  sg.putImageData(id, 0, 0);
  const W2 = Math.round((w + pad * 2) * k), H2 = Math.round((h + pad * 2) * k);
  const out = canvas(W2, H2);
  const g = out.getContext("2d");
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, W2, H2);
  const d = g.getImageData(0, 0, W2, H2);
  for (let i = 0; i < d.data.length; i += 4) {
    const a = d.data[i + 3] / 255;
    const t = Math.min(1, Math.max(0, (a - 0.3) / 0.4));
    d.data[i + 3] = Math.round(t * t * (3 - 2 * t) * 255);
    if (recolor) { d.data[i] = recolor[0] * 255; d.data[i + 1] = recolor[1] * 255; d.data[i + 2] = recolor[2] * 255; }
  }
  g.putImageData(d, 0, 0);
  return out;
}

function avgColor(img, r) {
  let s = [0, 0, 0], n = 0;
  for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) {
    const o = (y * img.width + x) * 4, a = img.data[o + 3] / 255;
    if (a < 0.5) continue;
    s[0] += img.data[o] / 255 * a; s[1] += img.data[o + 1] / 255 * a; s[2] += img.data[o + 2] / 255 * a; n += a;
  }
  return n ? s.map(v => v / n) : [0, 0, 0];
}

function contrastColor(fg, bg, alt) {
  const d = Math.abs(lumOf(fg) - lumOf(bg)) + 0.35 * Math.hypot(fg[0] - bg[0], fg[1] - bg[1], fg[2] - bg[2]);
  if (d > 0.3) return null; // readable as is
  const white = [1, 1, 1];
  if (Math.abs(lumOf(white) - lumOf(bg)) > 0.35) return white;
  return alt || [0.05, 0.1, 0.2];
}

function textTitle(s) {
  const H = 96, W = Math.round(H * TITLE_ASPECT);
  const c = canvas(W, H);
  const g = c.getContext("2d");
  const font = FONTS[s.nf] || FONTS.sans;
  let px = Math.round(H * 0.72);
  g.font = font(px);
  if ("letterSpacing" in g) g.letterSpacing = s.nf === "thin" ? "6px" : "0px";
  const mw = g.measureText(s.n).width;
  if (mw > W - 24) { px = Math.floor(px * (W - 24) / mw); g.font = font(px); }
  g.fillStyle = s.nc; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(s.n, W / 2, H / 2 + px * 0.04);
  return c;
}

function fitInto(img, W, H) {
  const c = canvas(W, H);
  const g = c.getContext("2d");
  const k = Math.min((W - 8) / img.width, (H - 4) / img.height);
  const w = img.width * k, h = img.height * k;
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
  g.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
  return c;
}

const cache = new Map();
/**
 * Branding for an airline: { title: canvas|null (aspect TITLE_ASPECT), logo: canvas|null, logoAspect, real }
 */
export function airlineAssets(icao) {
  if (!icao) return Promise.resolve({ title: null, logo: null, real: false });
  let p = cache.get(icao);
  if (p) return p;
  p = (async () => {
    const s = schemeFor(icao);
    const img = await loadLogo(icao);
    let title = null, logo = null, logoAspect = 1;
    const tail = hexToRgb(s.t), crown = hexToRgb(s.f);
    if (img) {
      const A = analyse(img);
      if (A?.symbol && s.lg !== 0) {
        const fg = avgColor(img, A.symbol);
        const recolor = contrastColor(fg, tail, hexToRgb(s.t2));
        logo = crisp(img, A.symbol, 320, recolor);
        logoAspect = logo.width / logo.height;
      }
      if (A?.wordmark) {
        const fg = avgColor(img, A.wordmark);
        const wm = crisp(img, A.wordmark, 160, contrastColor(fg, crown, hexToRgb(s.nc)));
        title = fitInto(wm, Math.round(96 * TITLE_ASPECT), 96);
      }
    }
    if (!title && s.n) title = textTitle(s);
    return { title, logo, logoAspect, real: !!img };
  })();
  cache.set(icao, p);
  return p;
}
