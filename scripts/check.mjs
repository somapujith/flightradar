#!/usr/bin/env node
// Fast, offline sanity checks (no network, no build). Exits non-zero on any failure.
//   node scripts/check.mjs            run all checks
//   node scripts/check.mjs --verbose  list every file checked
//
// 1. public/data/airports.json has the expected columnar shape
// 2. public/models/fleet.json (and public/models/web/manifest.json if present) reference
//    existing .glb files that carry a valid glTF 2.0 binary header
// 3. every server/**/*.js and scripts/*.mjs passes `node --check`; server imports resolve to
//    production dependencies (what the Docker runtime image installs)
// 4. every src/**/*.js (incl. src/<feature>/boot.js add-ons) parses as an ES module, its
//    relative imports exist and its bare imports are declared in package.json
//    (oxc parser shipped with Vite 8 via rolldown; falls back to esbuild, then `node --check`)
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERBOSE = process.argv.includes("--verbose");
const rel = p => path.relative(ROOT, p).split(path.sep).join("/");

let failures = 0, passes = 0;
const fail = (scope, msg) => { failures++; console.error(`  FAIL ${scope}: ${msg}`); };
const ok = (scope, msg = "") => { passes++; if (VERBOSE) console.log(`  ok   ${scope}${msg ? ` ${msg}` : ""}`); };
const section = name => console.log(`\n[${name}]`);

function walk(dir, filter, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, filter, out);
    else if (filter(p)) out.push(p);
  }
  return out;
}

function readJson(file, scope) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { fail(scope, `cannot read/parse JSON: ${e.message}`); return null; }
}

// ---------------------------------------------------------------- airports.json
function checkAirports() {
  section("airports");
  const file = path.join(ROOT, "public/data/airports.json");
  const scope = rel(file);
  if (!fs.existsSync(file)) return fail(scope, "missing (run `npm run data`)");
  const db = readJson(file, scope);
  if (!db) return;
  const { fields, runwayFields, airports } = db;
  if (!Array.isArray(fields) || !Array.isArray(runwayFields) || !Array.isArray(airports))
    return fail(scope, "expected { fields: [], runwayFields: [], airports: [] }");
  const idx = Object.fromEntries(fields.map((f, i) => [f, i]));
  for (const k of ["icao", "name", "lat", "lon", "runways"])
    if (!(k in idx)) return fail(scope, `fields[] is missing "${k}"`);
  if (airports.length < 100) return fail(scope, `only ${airports.length} airports (expected thousands)`);

  const seen = new Set();
  let bad = 0, runways = 0;
  const badRow = (i, why) => { if (bad++ < 10) fail(scope, `airports[${i}] ${why}`); };
  airports.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== fields.length) return badRow(i, `expected array of ${fields.length} values`);
    const icao = row[idx.icao], lat = row[idx.lat], lon = row[idx.lon], rwys = row[idx.runways];
    if (typeof icao !== "string" || !icao) return badRow(i, "icao is not a non-empty string");
    if (seen.has(icao)) return badRow(i, `duplicate icao ${icao}`);
    seen.add(icao);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180)
      return badRow(i, `${icao} has invalid lat/lon (${lat}, ${lon})`);
    if (!Array.isArray(rwys)) return badRow(i, `${icao} runways is not an array`);
    for (const r of rwys) {
      runways++;
      if (!Array.isArray(r) || r.length !== runwayFields.length) return badRow(i, `${icao} runway row should have ${runwayFields.length} values`);
    }
  });
  if (bad > 10) fail(scope, `... and ${bad - 10} more bad rows`);
  if (!bad) ok(scope, `${airports.length} airports, ${runways} runways`);
  console.log(`  ${airports.length} airports, ${runways} runways${bad ? `, ${bad} bad rows` : ""}`);
}

// ---------------------------------------------------------------- .glb models
function checkGlb(file, scope) {
  if (!fs.existsSync(file)) return fail(scope, `missing model ${rel(file)}`);
  const buf = fs.readFileSync(file);
  const name = rel(file);
  if (buf.length < 20) return fail(scope, `${name} is too small to be a glb (${buf.length} B)`);
  const magic = buf.readUInt32LE(0), version = buf.readUInt32LE(4), length = buf.readUInt32LE(8);
  if (magic !== 0x46546c67) return fail(scope, `${name} bad magic (not "glTF")`);
  if (version !== 2) return fail(scope, `${name} glTF version ${version} (expected 2)`);
  if (length !== buf.length) return fail(scope, `${name} header length ${length} != file size ${buf.length}`);
  const chunkLen = buf.readUInt32LE(12), chunkType = buf.readUInt32LE(16);
  if (chunkType !== 0x4e4f534a) return fail(scope, `${name} first chunk is not JSON`);
  if (20 + chunkLen > buf.length) return fail(scope, `${name} JSON chunk overruns file`);
  try {
    const gltf = JSON.parse(buf.subarray(20, 20 + chunkLen).toString("utf8"));
    if (!gltf.asset?.version?.startsWith("2")) return fail(scope, `${name} asset.version is not 2.x`);
    if (!Array.isArray(gltf.meshes) || !gltf.meshes.length) return fail(scope, `${name} has no meshes`);
  } catch (e) { return fail(scope, `${name} JSON chunk does not parse: ${e.message}`); }
  ok(scope, `${name} (${(buf.length / 1024).toFixed(0)} KiB)`);
  return true;
}

function collectGlbRefs(node, out = []) {
  if (typeof node === "string") { if (/\.glb(\?.*)?$/i.test(node)) out.push(node.replace(/\?.*$/, "")); }
  else if (Array.isArray(node)) node.forEach(n => collectGlbRefs(n, out));
  else if (node && typeof node === "object") Object.values(node).forEach(n => collectGlbRefs(n, out));
  return out;
}

function checkModels() {
  section("models");
  const publicDir = path.join(ROOT, "public");
  const fleetFile = path.join(publicDir, "models/fleet.json");
  const scope = rel(fleetFile);
  if (!fs.existsSync(fleetFile)) return fail(scope, "missing (run `npm run data`)");
  const fleet = readJson(fleetFile, scope);
  if (!fleet) return;
  const types = Object.keys(fleet);
  if (!types.length) return fail(scope, "no aircraft types");
  let good = 0;
  for (const t of types) {
    const m = fleet[t];
    for (const k of ["groundOffset", "length", "span", "radius"])
      if (!Number.isFinite(m?.[k])) fail(scope, `${t}.${k} is not a number`);
    // the client loads /models/<type>.glb for each fleet entry (src/render/aircraftLayer.js)
    if (checkGlb(path.join(publicDir, "models", `${t}.glb`), scope)) good++;
  }
  console.log(`  fleet.json: ${good}/${types.length} glb models valid`);

  const manFile = path.join(publicDir, "models/web/manifest.json");
  if (!fs.existsSync(manFile)) return console.log("  models/web/manifest.json: not present (skipped)");
  const mScope = rel(manFile);
  const man = readJson(manFile, mScope);
  if (!man) return;
  const refs = [...new Set(collectGlbRefs(man))];
  if (!refs.length) return fail(mScope, "references no .glb files");
  let mGood = 0;
  for (const r of refs) {
    // the app loads manifest paths from the site root ("/" + file), so resolve against public/;
    // fall back to the manifest's folder for paths written relative to it
    if (/^[a-z]+:\/\//i.test(r)) { ok(mScope, `${r} (remote, not checked)`); mGood++; continue; }
    const fromRoot = path.join(publicDir, r.replace(/^\//, ""));
    const file = fs.existsSync(fromRoot) ? fromRoot : path.join(path.dirname(manFile), r);
    if (checkGlb(file, mScope)) mGood++;
  }
  console.log(`  web/manifest.json: ${mGood}/${refs.length} glb models valid`);
}

// ---------------------------------------------------------------- node --check (server + scripts)
function nodeCheck(file) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  return r.status === 0 ? null : (r.stderr || r.stdout || `exit ${r.status}`).trim().split("\n").slice(0, 6).join("\n    ");
}

function checkNodeFiles(parser) {
  section("server + scripts (node --check)");
  const serverFiles = walk(path.join(ROOT, "server"), p => /\.(m?js|cjs)$/.test(p));
  const files = [...serverFiles, ...walk(path.join(ROOT, "scripts"), p => /\.(m?js|cjs)$/.test(p))];
  if (!files.some(f => rel(f) === "server/index.js")) fail("server", "server/index.js not found");
  let good = 0;
  for (const f of files) {
    const err = nodeCheck(f);
    if (err) { fail(rel(f), `\n    ${err}`); continue; }
    // the Docker runtime only has production deps (minus cesium): server imports must resolve there
    if (serverFiles.includes(f) && !checkImports(f, parser.parse(f, fs.readFileSync(f, "utf8")).specifiers, "server")) continue;
    ok(rel(f)); good++;
  }
  console.log(`  ${good}/${files.length} files OK`);
}

// ---------------------------------------------------------------- ES-module parse + import resolution
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const PROD_DEPS = new Set(Object.keys(PKG.dependencies || {}));
const ALL_DEPS = new Set([...PROD_DEPS, ...Object.keys(PKG.devDependencies || {})]);
const BUILD_ONLY = new Set(["cesium"]); // pruned from the Docker runtime image (see Dockerfile)
const BUILTINS = new Set(builtinModules);

// regex fallback (used when the oxc parser is unavailable); block/line comments stripped naively
function regexSpecifiers(code) {
  const src = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const re = /(?:^|[;\s])(?:import|export)\s[^'"`;]*?\bfrom\s*["']([^"']+)["']|(?:^|[;\s])import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;
  return [...src.matchAll(re)].map(m => m[1] || m[2] || m[3]);
}

async function loadParser() {
  try {
    const { parseSync } = await import("rolldown/utils");
    if (typeof parseSync === "function") return {
      name: "oxc (rolldown/utils)",
      parse(file, code) {
        const r = parseSync(path.basename(file), code, { sourceType: "module", lang: "js" });
        const error = r.errors?.length ? r.errors.slice(0, 3).map(e => {
          const start = e.labels?.[0]?.start;
          if (start === undefined) return e.message;
          const before = code.slice(0, start).split("\n");
          return `${e.message} (line ${before.length}, col ${before.at(-1).length + 1})`;
        }).join("; ") : null;
        const mod = r.module || {};
        const specifiers = [
          ...(mod.staticImports || []).map(i => i.moduleRequest?.value),
          ...(mod.staticExports || []).flatMap(e => e.entries.map(x => x.moduleRequest?.value)),
          // dynamic import(): only string-literal specifiers can be checked
          ...(mod.dynamicImports || []).map(d => /^\s*(["'])([^"'`]+)\1\s*$/.exec(code.slice(d.moduleRequest.start, d.moduleRequest.end))?.[2]),
        ].filter(Boolean);
        return { error, specifiers };
      },
    };
  } catch {}
  try {
    const { transformSync } = await import("esbuild");
    return {
      name: "esbuild",
      parse(file, code) {
        let error = null;
        try { transformSync(code, { loader: "js", format: "esm", sourcefile: file, logLevel: "silent" }); }
        catch (e) { error = (e.errors || []).map(x => `${x.text} (line ${x.location?.line})`).join("; ") || e.message; }
        return { error, specifiers: regexSpecifiers(code) };
      },
    };
  } catch {}
  // `node --check` only parses (it does not resolve bare imports); src/*.js are ESM via "type":"module"
  return { name: "node --check", parse: (file, code) => ({ error: nodeCheck(file), specifiers: regexSpecifiers(code) }) };
}

const pkgName = s => s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0];

// true when every import of `file` resolves; kind = "src" (bundled by Vite) | "server" (Node runtime)
function checkImports(file, specifiers, kind) {
  let good = true;
  const bad = msg => { fail(rel(file), msg); good = false; };
  for (const raw of new Set(specifiers)) {
    const spec = raw.replace(/[?#].*$/, "");
    if (spec.startsWith(".")) {
      const base = path.resolve(path.dirname(file), spec);
      const found = [base, `${base}.js`, `${base}.mjs`, path.join(base, "index.js")].some(p => fs.existsSync(p) && fs.statSync(p).isFile());
      if (!found) bad(`cannot resolve import "${raw}"`);
      continue;
    }
    if (spec.startsWith("/") || (/^[a-z][\w+.-]*:/i.test(spec) && !spec.startsWith("node:"))) continue; // public/ URLs, virtual:, https:
    const name = pkgName(spec);
    const isBuiltin = spec.startsWith("node:") || BUILTINS.has(name);
    if (kind === "server") {
      if (isBuiltin) continue;
      if (!PROD_DEPS.has(name)) bad(`imports "${raw}" but "${name}" is not in package.json "dependencies" (devDependencies are not installed in production)`);
      else if (BUILD_ONLY.has(name)) bad(`imports "${raw}", but "${name}" is pruned from the Docker runtime image`);
    } else if (isBuiltin) {
      console.warn(`  warn ${rel(file)}: imports Node builtin "${raw}" in browser code`);
    } else if (!ALL_DEPS.has(name)) {
      bad(`imports "${raw}" but "${name}" is not in package.json`);
    }
  }
  return good;
}

function checkSrc(parser) {
  section(`src (${parser.name})`);
  const files = walk(path.join(ROOT, "src"), p => /\.m?js$/.test(p));
  if (!files.length) return fail("src", "no source files found");
  for (const must of ["src/main.js", "src/addons.js"])
    if (!files.some(f => rel(f) === must)) fail("src", `${must} not found`);
  const boots = files.filter(f => /^src\/[^/]+\/boot\.js$/.test(rel(f)));
  let good = 0;
  for (const f of files) {
    const { error, specifiers } = parser.parse(f, fs.readFileSync(f, "utf8"));
    if (error) { fail(rel(f), error); continue; }
    if (!checkImports(f, specifiers, "src")) continue;
    ok(rel(f)); good++;
  }
  console.log(`  ${good}/${files.length} files parse + resolve imports; add-ons: ${boots.length ? boots.map(b => rel(b).split("/")[1]).join(", ") : "none"}`);
}

// ---------------------------------------------------------------- misc
function checkMisc() {
  section("project");
  for (const f of ["index.html", "vite.config.js", "package.json", "package-lock.json"])
    fs.existsSync(path.join(ROOT, f)) ? ok(f) : fail(f, "missing");
  const pkg = readJson(path.join(ROOT, "package.json"), "package.json");
  if (pkg) for (const s of ["build", "start"]) pkg.scripts?.[s] ? ok(`script ${s}`) : fail("package.json", `scripts.${s} missing`);
  console.log("  project files OK" + (failures ? " (see failures above)" : ""));
}

const t0 = performance.now();
checkMisc();
checkAirports();
checkModels();
const parser = await loadParser();
checkNodeFiles(parser);
checkSrc(parser);
const ms = (performance.now() - t0).toFixed(0);
if (failures) {
  console.error(`\ncheck: ${failures} failure(s), ${passes} ok (${ms} ms)`);
  process.exit(1);
}
console.log(`\ncheck: all ${passes} checks passed (${ms} ms)`);
