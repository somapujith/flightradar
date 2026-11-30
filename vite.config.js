import { defineConfig, parseAst } from "vite";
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

// Cesium tree-shaking. `import * as Cesium from "cesium"` only lets the bundler drop the Cesium
// exports the app never reads while every use of the namespace is a static `Cesium.X`. Any value use
// (destructuring it, a `const C = Cesium` alias that crosses a chunk boundary, passing it to a
// function, putting it on window) keeps every export: measured +0.73 MB raw / +175 kB brotli in the
// Cesium chunk (Cesium 1.147). This rewrites the two value patterns that are pure syntax, at build only:
//   const { A, B: b } = Cesium     ->  const A = Cesium.A, b = Cesium.B
//   const C = Cesium; ... C.X      ->  const C = Cesium; ... Cesium.X   (the alias is then unused)
// and warns, with file:line, about every value use that is left (fix those in the source).
const SCOPE_FUNCS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const SCOPE_BLOCKS = new Set(["Program", "BlockStatement", "StaticBlock"]);
const boundNames = (p, out = []) => {
  if (!p) return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "AssignmentPattern") boundNames(p.left, out);
  else if (p.type === "RestElement") boundNames(p.argument, out);
  else if (p.type === "ArrayPattern") for (const e of p.elements) boundNames(e, out);
  else if (p.type === "ObjectPattern") for (const q of p.properties) boundNames(q.type === "RestElement" ? q.argument : q.value, out);
  return out;
};
function shakeCesiumNamespace(code) {
  const ast = parseAst(code);
  const top = new Map(); // in-scope name -> the namespace it stands for
  for (const s of ast.body) {
    if (s.type === "ImportDeclaration" && s.source.value === "cesium") for (const sp of s.specifiers) if (sp.type === "ImportNamespaceSpecifier") top.set(sp.local.name, sp.local.name);
  }
  if (!top.size) return null;
  const edits = [], escapes = [];
  const fork = (names, drop) => { const m = new Map(names); for (const n of drop) m.delete(n); return m; };
  const classify = (id, parent, key, names) => {
    const t = parent?.type, ns = names.get(id.name);
    if (t === "ImportNamespaceSpecifier" || (t === "VariableDeclarator" && key === "id")) return;
    if (t === "MemberExpression" && key === "property" && !parent.computed) return; // x.Cesium
    if ((t === "Property" || t === "MethodDefinition" || t === "PropertyDefinition") && key === "key" && !parent.computed && !parent.shorthand) return;
    if (t === "Property" && parent.shorthand && key === "key") return; // { Cesium }: checked once, as the value
    if (t === "MemberExpression" && key === "object" && (!parent.computed || parent.property.type === "Literal")) { // Cesium.X, C.X
      if (ns === id.name) return;
      if (names.get(ns) === ns) { edits.push([id.start, id.end, ns]); return; } // (not where `Cesium` itself is shadowed)
    }
    if (t === "VariableDeclarator" && key === "init") {
      if (parent.id.type === "Identifier" && names.get(parent.id.name) === ns) return; // the `const C = Cesium` alias itself
      const ps = parent.id.type === "ObjectPattern" ? parent.id.properties : [];
      if (ps.length && ps.every(p => p.type === "Property" && !p.computed && p.key.type === "Identifier" && p.value.type === "Identifier")) {
        edits.push([parent.start, parent.end, ps.map(p => `${p.value.name} = ${ns}.${p.key.name}`).join(", ")]);
        return;
      }
    }
    const from = code.lastIndexOf("\n", id.start) + 1, to = code.indexOf("\n", id.start);
    escapes.push({ line: code.slice(0, id.start).split("\n").length, text: code.slice(from, to < 0 ? code.length : to).trim().slice(0, 140) });
  };
  const walk = (node, parent, key, names) => {
    // scopes: parameters / catch / for bindings and block-level declarations shadow the namespace and
    // its aliases; a block's `const C = <namespace or alias>` makes C an alias for that block
    if (SCOPE_FUNCS.has(node.type)) names = fork(names, node.params.flatMap(p => boundNames(p)).concat(node.type === "FunctionExpression" && node.id ? [node.id.name] : []));
    else if (node.type === "CatchClause" && node.param) names = fork(names, boundNames(node.param));
    else if (node.type === "ForStatement" && node.init?.type === "VariableDeclaration") names = fork(names, node.init.declarations.flatMap(d => boundNames(d.id)));
    else if ((node.type === "ForOfStatement" || node.type === "ForInStatement") && node.left.type === "VariableDeclaration") names = fork(names, node.left.declarations.flatMap(d => boundNames(d.id)));
    else if (SCOPE_BLOCKS.has(node.type)) {
      for (const s of node.body) {
        const decls = s.type === "VariableDeclaration" ? s.declarations : (s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id ? [{ id: s.id }] : [];
        for (const d of decls) {
          const alias = s.kind === "const" && d.id.type === "Identifier" && d.init?.type === "Identifier" && names.has(d.init.name);
          if (alias) { names = new Map(names); names.set(d.id.name, names.get(d.init.name)); }
          else if (boundNames(d.id).some(n => names.has(n))) names = fork(names, boundNames(d.id));
        }
      }
    }
    if (node.type === "Identifier") { if (names.has(node.name)) classify(node, parent, key, names); return; }
    for (const k in node) {
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") walk(c, node, k, names); }
      else if (v && typeof v.type === "string" && k !== "type") walk(v, node, k, names);
    }
  };
  walk(ast, null, null, top);
  let out = code; // keeps the line count (stack traces / later warnings point at the source lines)
  for (const [s, e, text] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + text + "\n".repeat(code.slice(s, e).split("\n").length - 1) + out.slice(e);
  return { code: out, edits: edits.length, escapes };
}
function cesiumShake() {
  const found = new Map();
  let root = process.cwd();
  return {
    name: "aeroscope-cesium-shake",
    apply: "build",
    enforce: "pre",
    configResolved(c) { root = c.root; },
    transform(code, id) {
      if (id.includes("node_modules") || !/\.[cm]?js$/.test(id.split("?")[0]) || !/import\s*\*\s*as\s+[\w$]+\s+from\s*["']cesium["']/.test(code)) return null;
      const r = shakeCesiumNamespace(code);
      if (!r) return null;
      const rel = path.relative(root, id).split(path.sep).join("/");
      if (r.escapes.length) found.set(rel, r.escapes); else found.delete(rel);
      return r.edits ? { code: r.code, map: null } : null;
    },
    buildEnd() {
      if (!found.size) return;
      const list = [...found].flatMap(([f, es]) => es.map(e => `  ${f}:${e.line}  ${e.text}`)).join("\n");
      this.warn(`the "cesium" namespace is used as a value, so every Cesium export is bundled (+0.7 MB). Use Cesium.X / import { X } instead:\n${list}`);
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
    cesiumShake(),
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
