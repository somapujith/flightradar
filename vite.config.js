import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";

const cesium = "node_modules/cesium/Build/Cesium";
const api = `http://localhost:${process.env.PORT || 8787}`;

// Build-time precompression: writes <file>.br and <file>.gz next to every compressible output file
// (hashed assets, the copied Cesium static folder, public/data, ...) so server/index.js can serve them
// with zero per-request CPU. A variant is only kept when it saves >= 10%.
const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);
const COMPRESSIBLE = /\.(js|mjs|css|html|json|svg|wasm|xml|txt|map|glb|ktx2|gltf|bin|csv|geojson)$/i;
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
        const files = [];
        const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (COMPRESSIBLE.test(e.name) && !e.name.endsWith(".map")) files.push(p); } };
        walk(outDir);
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

export default defineConfig({
  define: { CESIUM_BASE_URL: JSON.stringify("/cesium") },
  plugins: [
    viteStaticCopy({
      targets: ["Workers", "ThirdParty", "Assets", "Widgets"].map(d => ({ src: `${cesium}/${d}`, dest: "cesium", rename: { stripBase: 4 } })),
    }),
    precompress(),
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": api,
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
        // (src/addons.js).
        codeSplitting: {
          groups: [{ name: "cesium", test: /[\\/]node_modules[\\/](cesium|@cesium)[\\/]/, priority: 10 }],
        },
      },
    },
  },
});
