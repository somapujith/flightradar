import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { promisify } from "node:util";

const cesium = "node_modules/cesium/Build/Cesium";
const api = `http://localhost:${process.env.PORT || 8787}`;

// Cesium's static folder is served at CESIUM_BASE_URL = /cesium/<version>. Its file names carry no
// content hash and server/index.js caches /cesium/* as immutable for a year, so the version in the
// path is what keeps a Cesium upgrade from mixing new code with year-old cached Workers / Assets.
// (index.html's inline window.CESIUM_BASE_URL is rewritten to match, see cesiumBase()).
const CESIUM_VERSION = JSON.parse(fs.readFileSync("node_modules/cesium/package.json", "utf8")).version;
const CESIUM_BASE = `/cesium/${CESIUM_VERSION}`;
function cesiumBase() {
  return {
    name: "aeroscope-cesium-base",
    transformIndexHtml: { order: "pre", handler: html => html.replace(/(window\.CESIUM_BASE_URL\s*=\s*)"\/cesium\/?"/, `$1${JSON.stringify(CESIUM_BASE)}`) },
  };
}

// Copied: everything Cesium may fetch at run time (Workers, IAU2006_XYS, approximateTerrainHeights,
// sky box / moon / water / lens-flare textures, draco + basis decoders for glTF / KTX2).
// Left out: files only reachable through features
// this app never uses: Widgets/ (BaseLayerPicker / NavigationHelpButton / InfoBox images + CSS: those
// widgets are disabled in core/viewer.js, and widgets.css is bundled from node_modules by main.js),
// the NaturalEarthII offline imagery (BaseLayerPicker / no-baseLayer fallback), maki icons + pin.svg
// (PinBuilder), waterNormals.jpg (unreferenced; the globe uses waterNormalsSmall.jpg), Google Earth
// Enterprise, zip.js (KMZ) and Gaussian-splat decoders.
const CESIUM_SKIP = [
  "Widgets/**",
  "Assets/Textures/NaturalEarthII/**",
  "Assets/Textures/maki/**",
  "Assets/Textures/pin.svg",
  "Assets/Textures/waterNormals.jpg",
  "ThirdParty/google-earth-dbroot-parser.js",
  "ThirdParty/zip-module.wasm",
  "ThirdParty/Workers/zip-web-worker.js",
  "ThirdParty/wasm_splats_bg.wasm",
];

// Build-time precompression: writes <file>.br and <file>.gz next to every compressible output file
// (hashed assets, the copied Cesium static folder, public/data, ...) so server/index.js can serve them
// with zero per-request CPU. A variant is only kept when it saves >= 10%.
const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);
const COMPRESSIBLE = /\.(js|mjs|css|html|json|svg|wasm|xml|txt|map|glb|ktx2|gltf|bin|csv|geojson)$/i;
const walkFiles = (d, out = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkFiles(p, out); else out.push(p); } return out; };
function precompress() {
  let outDir = "dist";
  return {
    name: "aeroscope-precompress",
    apply: "build",
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    closeBundle: {
      order: "post",
      sequential: true,
      async handler() {
        const t0 = Date.now();
        const files = walkFiles(outDir).filter(p => COMPRESSIBLE.test(p) && !p.endsWith(".map"));
        let raw = 0, br = 0, gz = 0, n = 0;
        // bounded concurrency (zlib async runs on the libuv threadpool); biggest files first
        const size = new Map(files.map(f => [f, fs.statSync(f).size]));
        const queue = files.slice().sort((a, b) => size.get(b) - size.get(a));
        const worker = async () => {
          for (let f; (f = queue.shift());) {
            const buf = await fs.promises.readFile(f);
            if (buf.length < 1024) continue;
            const text = !/\.(glb|ktx2|bin|wasm)$/i.test(f);
            const [b, g] = await Promise.all([
              brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11,[zlib.constants.BROTLI_PARAM_MODE]: text ? zlib.constants.BROTLI_MODE_TEXT : zlib.constants.BROTLI_MODE_GENERIC, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }),
              gzip(buf, { level: 9 }),
            ]);
            raw += buf.length;
            if (b.length < buf.length * 0.9) { await fs.promises.writeFile(f + ".br", b); br += b.length; n++; } else br += buf.length;
            if (g.length < buf.length * 0.9) await fs.promises.writeFile(f + ".gz", g), gz += g.length; else gz += buf.length;
          }
        };
        await Promise.all(Array.from({ length: 6 }, worker));
        const mb = v => (v / 1048576).toFixed(2);
        console.log(`[precompress] ${n} files: ${mb(raw)} MB -> br ${mb(br)} MB / gz ${mb(gz)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      },
    },
  };
}

// The globe's first tiles need Cesium's terrain-mesh web worker (an ES module + its chunks, ~120 kB
// brotli), which Cesium only requests at the first frame - together with the ~3 MB star-field sky box
// (core/viewer.js), so on a slow link the worker (and every globe tile behind it) waited for the sky.
// Preloading the worker's module closure from index.html puts it in the HTTP cache early; the
// worker's own fetches then hit the cache (Node: immutable) or revalidate with a 304 (Workers).
const STARTUP_WORKERS = ["createVerticesFromHeightmap.js", "transferTypedArrayTest.js"];
function cesiumWorkerPreloads() {
  const dir = path.join(cesium, "Workers"), seen = new Set();
  const visit = f => {
    if (seen.has(f) || !fs.existsSync(path.join(dir, f))) return;
    seen.add(f);
    for (const m of fs.readFileSync(path.join(dir, f), "utf8").matchAll(/(?:from|import)\s*["']\.\/([\w.-]+\.js)["']/g)) visit(m[1]);
  };
  STARTUP_WORKERS.forEach(visit);
  return [...seen].map(f => `${CESIUM_BASE}/Workers/${f}`);
}

// Startup critical path. The entry (src/startup.js + src/addons.js) only shows the startup screen;
// it imports main.js (Cesium + the globe) dynamically. index.html only gets low-priority preloads of
// the Cesium terrain worker's modules (see cesiumWorkerPreloads). Measured and left out on purpose:
//  - the main.js graph (~1.2 MB brotli): requested together with the startup screen's CSS / entry /
//    fonts it slowed those down; it starts anyway as soon as the ~5 kB entry runs
//  - the startup screen's 3D aircraft chunk (three.js): when it is already there as the entry runs,
//    its ~1.5 s WebGL / three.js set-up runs before the first paint and the startup screen shows later
// The public fonts.css (8 @font-face rules) is inlined: one render-blocking request less.
// Link previews: og:image / twitter:image are root-relative in index.html (the site is served from
// more than one origin). Building with VITE_SITE_URL=https://example.com makes them absolute and
// adds og:url, which Facebook / X / LinkedIn require.
function startupHints() {
  let root = process.cwd(), site = "";
  return {
    name: "aeroscope-startup-hints",
    apply: "build",
    configResolved(c) { root = c.root; site = String(c.env?.VITE_SITE_URL || "").trim().replace(/\/+$/, ""); },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        let out = html;
        if (/^https?:\/\//.test(site)) {
          out = out.replace(/(<meta (?:property|name)="(?:og|twitter):image" content=")\//g, `$1${site}/`)
            .replace(/(<meta property="og:type"[^>]*>)/, `$1\n    <meta property="og:url" content="${site}/" />`);
        }
        const fontsCss = path.join(root, "public/fonts/fonts.css");
        const linkRe = /<link rel="stylesheet" href="\/fonts\/fonts\.css"\s*\/?>/;
        if (fs.existsSync(fontsCss) && linkRe.test(out)) out = out.replace(linkRe, () => `<style>${fs.readFileSync(fontsCss, "utf8").replace(/\/\*[\s\S]*?\*\/\s*/g, "").trim()}</style>`);
        // fetchpriority=low: they must not delay the startup screen's own CSS / entry / aircraft, only
        // beat the sky box (they are needed at the first globe frame)
        const hrefs = cesiumWorkerPreloads().filter(h => !out.includes(`"${h}"`));
        if (!hrefs.length) return out;
        const tags = hrefs.map(h => `<link rel="modulepreload" fetchpriority="low" crossorigin href="${h}">`).join("\n    ");
        return out.replace(/\s*<\/head>/, () => `\n    ${tags}\n  </head>`);
      },
    },
  };
}

// Service worker (public/sw.js): the build injects a manifest of every servable file in dist with a
// content hash (path -> sha256 prefix) plus the startup-critical list, so the worker can serve
// repeat visits from Cache Storage, verify what it stores, keep unchanged files across deploys and
// drop the rest. The manifest also changes sw.js bytes on every deploy that changes any file, which
// is what makes browsers install the new worker. Runs before precompress (same hook, earlier plugin).
function serviceWorkerManifest() {
  let outDir = "dist", base = "/";
  let critical = [];
  return {
    name: "aeroscope-sw-manifest",
    apply: "build",
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); base = c.base || "/"; },
    generateBundle(_, bundle) {
      // startup-critical build output: entry graph + main.js graph + their CSS + the startup
      // aircraft chunk (precached at install from the HTTP cache, so V8 can code-cache them)
      const chunks = Object.values(bundle).filter(c => c.type === "chunk");
      const pick = new Set();
      const visit = c => {
        if (!c || pick.has(c.fileName)) return;
        pick.add(c.fileName);
        for (const f of c.viteMetadata?.importedCss || []) pick.add(f);
        for (const i of c.imports) visit(bundle[i]);
      };
      for (const c of chunks) if (c.isEntry || (c.facadeModuleId && /[\\/]src[\\/](main|ui[\\/]startAircraft)\.js$/.test(c.facadeModuleId))) visit(c);
      critical = [...pick].map(f => base + f);
    },
    closeBundle: {
      order: "post",
      sequential: true,
      async handler() {
        const swPath = path.join(outDir, "sw.js");
        if (!fs.existsSync(swPath)) return;
        const files = {};
        for (const p of walkFiles(outDir)) {
          const rel = "/" + path.relative(outDir, p).split(path.sep).join("/");
          if (/\.(br|gz|map)$/.test(rel) || rel === "/sw.js" || rel === "/index.html" || rel === "/_headers") continue;
          files[base.replace(/\/$/, "") + rel] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 12);
        }
        const fonts = Object.keys(files).filter(f => /\/fonts\/.+\.woff2$/.test(f));
        const boot = ["/data/airports.json", "/models/fleet.json", "/models/web/manifest.json", `${CESIUM_BASE}/Assets/approximateTerrainHeights.json`, "/brand/flight.svg", "/favicon.ico"].map(f => base.replace(/\/$/, "") + f);
        const precache = [...new Set([...critical, ...fonts, ...boot])].filter(f => files[f]);
        const index = fs.readFileSync(path.join(outDir, "index.html"));
        const build = crypto.createHash("sha256").update(index).update(JSON.stringify(files)).digest("hex").slice(0, 12);
        const manifest = JSON.stringify({ build, base, files, precache });
        const src = fs.readFileSync(swPath, "utf8");
        const re = /\/\*__AEROSCOPE_MANIFEST__\*\/[\s\S]*?\/\*__END__\*\//;
        if (!re.test(src)) throw new Error("public/sw.js: manifest placeholder not found");
        fs.writeFileSync(swPath, src.replace(re, () => manifest));
        console.log(`[sw] build ${build}: ${Object.keys(files).length} files in the manifest, ${precache.length} precached at install`);
      },
    },
  };
}

export default defineConfig({
  define: { CESIUM_BASE_URL: JSON.stringify(CESIUM_BASE) },
  plugins: [
    viteStaticCopy({
      targets: [{
        src: ["Workers", "ThirdParty", "Assets"].map(d => `${cesium}/${d}/**/*`).concat(CESIUM_SKIP.map(p => `!${cesium}/${p}`)),
        dest: CESIUM_BASE.slice(1),
        rename: { stripBase: 4 },
      }],
    }),
    cesiumBase(),
    startupHints(),
    serviceWorkerManifest(),
    precompress(),
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": api,
      "/terrain": api, // terrain tiles (server/terrainProxy.js; the Worker serves them on the edge)
      "/ws": { target: api.replace("http", "ws"), ws: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 8000,
    target: "es2022",
    rolldownOptions: {
      output: {
        // Cesium (+ its own dependencies) in a separate vendor chunk: it only changes on a Cesium
        // upgrade, so app deploys don't invalidate ~4 MB of cached JS. Add-ons are lazy chunks
        // (src/addons.js). Vite's dynamic-import preload helper is shared by the entry and Cesium's
        // own dynamic imports: it gets a tiny chunk of its own, otherwise the cesium group captures
        // it as a dependency and the startup-screen entry would statically import (and wait for the
        // download + evaluation of) the whole Cesium chunk before it could run.
        codeSplitting: {
          groups: [
            { name: "preload", test: id => id.includes("vite/preload-helper"), priority: 20 },
            { name: "cesium", test: /[\\/]node_modules[\\/](cesium|@cesium)[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
});
