// Builds the starfield sky box (public/sky/<size>/<face>.<avif|webp>) from NASA SVS "Deep Star Maps 2020".
//
// Source: NASA/Goddard Space Flight Center Scientific Visualization Studio, "Deep Star Maps 2020"
//   https://svs.gsfc.nasa.gov/4851  (public domain; star data ESA/Gaia/DPAC, Hipparcos, Tycho-2)
//   file: starmap_2020_8k.exr - 8192x4096 plate carrée, ICRF/J2000 RA/Dec, centred on RA 0h with
//   RA increasing to the LEFT, linear-light half-float RGB, ZIP compressed scanlines.
//
// usage: node scripts/build-sky.mjs <starmap.exr> [outDir=public/sky] [--sizes 2048,1024]
//        [--formats avif,webp] [--avif-quality 62] [--webp-quality 85] [--jpeg-quality 85]
//        [--exposure 0.75] [--saturation 0.85] [--preview <png>] [--test-pattern] [--raw <dir>]
//   (the shipped set: node scripts/build-sky.mjs starmap_2020_8k.exr - defaults reproduce it)
//
// Output: per size, six cube faces for Cesium.SkyBox in each format. src/core/viewer.js loads them
// after the globe's first tiles (plain black sky until then, then a short fade-in): AVIF where the
// browser decodes it, else WebP; 1024 px faces on phones and the low tier (~25 MB of GPU memory
// instead of ~100 MB, and a fraction of the bytes), 2048 px elsewhere (about 1:1 texels to screen
// pixels on a 1440 px wide desktop view).
// Encodings are matched to the previous JPEG set (mozjpeg q85 4:4:4, 2.98 MB at 2048), measured
// against the raw 8-bit faces (py + px, 2048): JPEG PSNR 39.2 dB, 31.2 dB on star peaks, faint stars
// (peak luma 16-40) kept at >= 80 % brightness 80 / 59 %, mid stars 72 / 69 %. AVIF q62 4:4:4:
// 40.5 dB / 33.7 dB, faint 80 / 74 %, mid 94 / 97 % at 2.23 MB (q58 = 1.96 MB already loses faint
// stars, 76 %; effort 9 gains nothing). WebP q85 (sharp YUV): 39.8 / 34.0 dB, faint 87 / 79 % at
// 2.55 MB. AVIF stays 4:4:4 (stars are single coloured texels; 4:2:0 smears their colour); lossy
// WebP is always 4:2:0. 1024 px: AVIF 0.56 MB, WebP 0.69 MB.
// --raw <dir>: also write / reuse the raw 8-bit RGB faces (<dir>/<size>-<face>.rgb) - skips the EXR
// decode when they exist (for encoder experiments).
//
// Cesium draws the sky box in its TEME frame
// (x -> vernal equinox / RA 0h, z -> celestial north pole, y -> RA 6h) and samples the cube
// with the raw direction, after uploading every face with UNPACK_FLIP_Y. So, for face pixel
// (column i, row j counted from the TOP of the image): s = (i+.5)/N, t = 1 - (j+.5)/N,
// sc = 2s-1, tc = 2t-1 and the direction follows the OpenGL cube-map face table below.
// (TEME vs J2000 differ by < 0.4 deg of precession - far below a pixel's worth of concern.)
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import sharp from "sharp";

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const SIZES = String(opt("sizes", opt("size", "2048,1024"))).split(",").map(Number).filter(n => n >= 16 && n <= 8192);
const FORMATS = String(opt("formats", "avif,webp")).split(",").filter(f => ["avif", "webp", "jpg"].includes(f));
const AVIF_Q = +opt("avif-quality", 62);
const WEBP_Q = +opt("webp-quality", 85);
const JPEG_Q = +opt("jpeg-quality", opt("quality", 85));
const RAW = opt("raw", null);
const EXPOSURE = +opt("exposure", 0.75); // < 1: calmer sky, Milky Way a faint veil
const SATURATION = +opt("saturation", 0.85); // tame the dust lanes' brown cast a little
const PREVIEW = opt("preview", null);
// --test-pattern: ignore the star map and colour every texel with its intended direction
// (rgb = (dir+1)/2) to check the cube-face orientation in the app (screen centre colour)
const TEST = args.includes("--test-pattern") && args.splice(args.indexOf("--test-pattern"), 1);
const [inFile, outDir = "public/sky"] = args;
if (!inFile) { console.error("usage: node scripts/build-sky.mjs <starmap.exr> [outDir]"); process.exit(1); }

// ---------------------------------------------------------------- minimal OpenEXR reader
// Supports what the SVS maps use: single-part scanline images, HALF channels, NO/ZIP/ZIPS
// compression. Anything else is rejected (the file is untrusted input: every length is checked).
function readExr(buf) {
  if (buf.readUInt32LE(0) !== 20000630) throw new Error("not an OpenEXR file");
  const flags = buf.readUInt32LE(4);
  if (flags & 0x200) throw new Error("tiled EXR not supported");
  if (flags & 0x1000) throw new Error("multi-part EXR not supported");
  let p = 8;
  const cstr = () => { const e = buf.indexOf(0, p); if (e < 0 || e - p > 255) throw new Error("bad header"); const s = buf.toString("latin1", p, e); p = e + 1; return s; };
  const hdr = {};
  for (;;) {
    const name = cstr();
    if (!name) break;
    const type = cstr();
    const size = buf.readInt32LE(p); p += 4;
    if (size < 0 || p + size > buf.length) throw new Error("bad attribute size");
    const v = buf.subarray(p, p + size); p += size;
    if (type === "chlist") {
      const ch = []; let q = 0;
      while (q < v.length && v[q] !== 0) {
        const e = v.indexOf(0, q); const n = v.toString("latin1", q, e); q = e + 1;
        ch.push({ name: n, type: v.readInt32LE(q), xs: v.readInt32LE(q + 8), ys: v.readInt32LE(q + 12) }); q += 16;
      }
      hdr[name] = ch;
    } else if (type === "box2i") hdr[name] = [0, 1, 2, 3].map(i => v.readInt32LE(i * 4));
    else if (type === "compression") hdr[name] = v[0];
    else hdr[name] = v;
  }
  const [x0, y0, x1, y1] = hdr.dataWindow;
  const W = x1 - x0 + 1, H = y1 - y0 + 1;
  if (!(W > 0 && H > 0 && W <= 65536 && H <= 32768)) throw new Error("bad data window");
  const ch = hdr.channels;
  if (!ch?.length || ch.some(c => c.type !== 1 || c.xs !== 1 || c.ys !== 1)) throw new Error("only full-res HALF channels supported");
  const comp = hdr.compression;
  const linesPer = comp === 0 || comp === 2 ? 1 : comp === 3 ? 16 : 0;
  if (!linesPer) throw new Error(`compression ${comp} not supported`);
  const nChunks = Math.ceil(H / linesPer);
  const planes = Object.fromEntries(ch.map(c => [c.name, new Uint16Array(W * H)]));
  const lineBytes = W * 2 * ch.length;
  for (let k = 0; k < nChunks; k++) {
    const off = Number(buf.readBigUInt64LE(p + k * 8));
    if (off + 8 > buf.length) throw new Error("bad chunk offset");
    const y = buf.readInt32LE(off) - y0;
    const size = buf.readInt32LE(off + 4);
    if (y < 0 || y >= H || size < 0 || off + 8 + size > buf.length) throw new Error("bad chunk");
    const lines = Math.min(linesPer, H - y);
    const expect = lines * lineBytes;
    let raw = buf.subarray(off + 8, off + 8 + size);
    if (comp !== 0 && size < expect) {
      const t = zlib.inflateSync(raw, { maxOutputLength: expect });
      if (t.length !== expect) throw new Error("bad chunk length");
      for (let i = 1; i < t.length; i++) t[i] = (t[i - 1] + t[i] - 128) & 255; // predictor
      raw = Buffer.allocUnsafe(expect); // de-interleave the two byte halves
      const half = (expect + 1) >> 1;
      for (let i = 0, a = 0, b = half; i < expect; i += 2) { raw[i] = t[a++]; if (i + 1 < expect) raw[i + 1] = t[b++]; }
    } else if (size !== expect) throw new Error("bad raw chunk");
    for (let l = 0; l < lines; l++) {
      let q = l * lineBytes;
      for (const c of ch) { // channels are stored in alphabetical order, one full line each
        const dst = planes[c.name], row = (y + l) * W;
        for (let x = 0; x < W; x++, q += 2) dst[row + x] = raw[q] | (raw[q + 1] << 8);
      }
    }
  }
  return { W, H, planes };
}

const HALF = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  HALF[h] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? 0 : s * 65504) : s * (1 + m / 1024) * 2 ** (e - 15);
}

// ---------------------------------------------------------------- tone curve
// Linear radiance -> display. The SVS maps are calibrated so the faint Milky Way glow sits around
// 1e-3..1e-2 and stars span many magnitudes. Google Earth's sky is a calm black with fine points:
// a soft-knee curve keeps the background black, makes the Milky Way a faint veil and stops bright
// stars from blooming into blobs; a small black clip removes the noise floor.
function tone(v) {
  v = Math.max(0, v * EXPOSURE);
  const k = 1 - Math.exp(-v * 2.2); // soft shoulder
  const g = Math.pow(k, 1 / 2.0); // to display gamma-ish
  return Math.max(0, (g - 0.035) / 0.965);
}
const LUT_N = 4096, LUT_MAX = 8;
const TONE = new Float32Array(LUT_N + 1);
for (let i = 0; i <= LUT_N; i++) TONE[i] = tone((i / LUT_N) ** 2 * LUT_MAX);
const toneFast = v => { if (v <= 0) return 0; if (v >= LUT_MAX) return tone(v); const f = Math.sqrt(v / LUT_MAX) * LUT_N; const i = f | 0; return TONE[i] + (TONE[i + 1] - TONE[i]) * (f - i); };

// ---------------------------------------------------------------- sampling
const t0 = Date.now();
const SHORT = { positiveX: "px", negativeX: "nx", positiveY: "py", negativeY: "ny", positiveZ: "pz", negativeZ: "nz" };
const rawFile = (size, face) => path.join(RAW, `${size}-${SHORT[face]}.rgb`);
// the EXR decode (130 MB, ~10 s) is skipped when every raw face already exists (--raw)
const needExr = TEST || !RAW || PREVIEW || SIZES.some(sz => Object.keys(SHORT).some(f => !fs.existsSync(rawFile(sz, f))));
let W = 0, H = 0, R = null, G = null, B = null;
if (needExr) {
  const exr = TEST ? { W: 8192, H: 4096, planes: { R: 1, G: 1, B: 1 } } : readExr(fs.readFileSync(inFile));
  ({ W, H } = exr);
  console.log(`decoded ${W}x${H} (${Object.keys(exr.planes).join("")}) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  ({ R, G, B } = exr.planes);
  if (!R || !G || !B) throw new Error("need R, G, B channels");
  if (!TEST) { // luminance percentiles (for tuning the tone curve)
    const n = 400000, L = new Float32Array(n);
    for (let k = 0; k < n; k++) { const i = Math.floor(Math.random() * W * H); L[k] = 0.2126 * HALF[R[i]] + 0.7152 * HALF[G[i]] + 0.0722 * HALF[B[i]]; }
    L.sort();
    console.log("luminance percentiles", [0.1, 0.5, 0.9, 0.99, 0.999, 0.9999].map(q => `${q * 100}%=${L[Math.floor(q * (n - 1))].toExponential(2)}`).join(" "));
  }
}

// bilinear sample at equirect pixel coords (x wraps, y clamps)
function sample(fx, fy, out) {
  if (TEST) { // documented source convention: RA 0h at the centre, increasing to the left
    const ra = 2 * Math.PI * (0.5 - fx / W), dec = Math.PI * (0.5 - fy / H);
    out[0] += (Math.cos(dec) * Math.cos(ra) + 1) / 2; out[1] += (Math.cos(dec) * Math.sin(ra) + 1) / 2; out[2] += (Math.sin(dec) + 1) / 2;
    return;
  }
  fx -= 0.5; fy -= 0.5;
  let x0 = Math.floor(fx); const ax = fx - x0;
  let y0 = Math.floor(fy); const ay = fy - y0;
  let y1 = y0 + 1;
  if (y0 < 0) y0 = 0; if (y1 > H - 1) y1 = H - 1; if (y0 > H - 1) y0 = H - 1;
  x0 = ((x0 % W) + W) % W; const x1 = (x0 + 1) % W;
  const i00 = y0 * W + x0, i10 = y0 * W + x1, i01 = y1 * W + x0, i11 = y1 * W + x1;
  const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
  out[0] += HALF[R[i00]] * w00 + HALF[R[i10]] * w10 + HALF[R[i01]] * w01 + HALF[R[i11]] * w11;
  out[1] += HALF[G[i00]] * w00 + HALF[G[i10]] * w10 + HALF[G[i01]] * w01 + HALF[G[i11]] * w11;
  out[2] += HALF[B[i00]] * w00 + HALF[B[i10]] * w10 + HALF[B[i01]] * w01 + HALF[B[i11]] * w11;
}

// direction (TEME/ICRF unit vector) -> equirect pixel coordinates
// RA increases to the left with RA 0h at the centre column; Dec +90 at the top row.
function dirToPix(x, y, z) {
  const ra = Math.atan2(y, x); // radians, -pi..pi
  const dec = Math.asin(Math.max(-1, Math.min(1, z)));
  let u = 0.5 - ra / (2 * Math.PI); // ra=0 -> 0.5, ra=+90deg -> 0.25 (left)
  u -= Math.floor(u);
  return [u * W, (0.5 - dec / Math.PI) * H];
}

// OpenGL cube-map face table: (sc, tc) -> direction for each face
const FACES = {
  positiveX: (sc, tc) => [1, -tc, -sc],
  negativeX: (sc, tc) => [-1, -tc, sc],
  positiveY: (sc, tc) => [sc, 1, tc],
  negativeY: (sc, tc) => [sc, -1, -tc],
  positiveZ: (sc, tc) => [sc, -tc, 1],
  negativeZ: (sc, tc) => [-sc, -tc, -1],
};

// supersampling per axis: area-average so fine stars neither alias nor vanish (3 x 3 per texel at
// 2048, i.e. the same source footprint per sample at every face size)
const ssFor = size => Math.min(8, Math.max(3, Math.round(3 * 2048 / size)));
/** raw 8-bit RGB face (tone-mapped, saturation-adjusted) */
function renderFace(size, face) {
  if (RAW && !TEST && fs.existsSync(rawFile(size, face))) return fs.readFileSync(rawFile(size, face));
  const fn = FACES[face], SS = ssFor(size), acc = new Float64Array(3);
  const px = Buffer.alloc(size * size * 3);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      acc[0] = acc[1] = acc[2] = 0;
      for (let b = 0; b < SS; b++) {
        const t = 1 - (j + (b + 0.5) / SS) / size;
        for (let a = 0; a < SS; a++) {
          const s = (i + (a + 0.5) / SS) / size;
          const d = fn(2 * s - 1, 2 * t - 1);
          const n = Math.hypot(d[0], d[1], d[2]);
          const [fx, fy] = dirToPix(d[0] / n, d[1] / n, d[2] / n);
          sample(fx, fy, acc);
        }
      }
      const k = 1 / (SS * SS), o = (j * size + i) * 3;
      if (TEST) { for (let c = 0; c < 3; c++) px[o + c] = Math.round(255 * acc[c] * k); continue; }
      const r = toneFast(acc[0] * k), g = toneFast(acc[1] * k), b = toneFast(acc[2] * k);
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      px[o] = Math.round(255 * Math.min(1, y + (r - y) * SATURATION));
      px[o + 1] = Math.round(255 * Math.min(1, y + (g - y) * SATURATION));
      px[o + 2] = Math.round(255 * Math.min(1, y + (b - y) * SATURATION));
    }
  }
  if (RAW && !TEST) { fs.mkdirSync(RAW, { recursive: true }); fs.writeFileSync(rawFile(size, face), px); }
  return px;
}

/** encoder settings (matched-quality choices: see the header) */
const ENCODE = {
  avif: (img, q = AVIF_Q) => img.avif({ quality: q, chromaSubsampling: "4:4:4", effort: 7 }),
  webp: (img, q = WEBP_Q) => img.webp({ quality: q, smartSubsample: true, effort: 6 }),
  jpg: (img, q = JPEG_Q) => img.jpeg({ quality: q, chromaSubsampling: "4:4:4", mozjpeg: true }),
};

const totals = {};
for (const size of SIZES) {
  const dir = path.join(outDir, String(size));
  fs.mkdirSync(dir, { recursive: true });
  for (const face of Object.keys(FACES)) {
    const px = renderFace(size, face);
    for (const fmt of FORMATS) {
      const file = path.join(dir, `${SHORT[face]}.${fmt}`);
      await ENCODE[fmt](sharp(px, { raw: { width: size, height: size, channels: 3 } })).toFile(file);
      const sz = fs.statSync(file).size;
      totals[`${size} ${fmt}`] = (totals[`${size} ${fmt}`] || 0) + sz;
      console.log(`${size} ${face} -> ${file} ${(sz / 1024).toFixed(0)} KB`);
    }
  }
}
for (const [k, v] of Object.entries(totals)) console.log(`total ${k}: ${(v / 1048576).toFixed(2)} MB`);
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

if (PREVIEW) { // small tone-mapped equirect preview for checking orientation
  const pw = 2048, ph = 1024, px = Buffer.alloc(pw * ph * 3), acc = new Float64Array(3);
  for (let j = 0; j < ph; j++) for (let i = 0; i < pw; i++) {
    acc[0] = acc[1] = acc[2] = 0;
    sample((i + 0.5) * W / pw, (j + 0.5) * H / ph, acc);
    const o = (j * pw + i) * 3;
    for (let c = 0; c < 3; c++) px[o + c] = Math.round(255 * Math.min(1, toneFast(acc[c])));
  }
  await sharp(px, { raw: { width: pw, height: ph, channels: 3 } }).png().toFile(PREVIEW);
}
