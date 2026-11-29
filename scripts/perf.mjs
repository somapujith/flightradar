// Performance harness: drives the built app in headless Chrome (GPU via ANGLE/D3D11) in SIM mode
// and records per-scenario frame stats, per-listener / rAF / timer costs, CDP CPU profiles
// (self + inclusive time mapped through the bundle's sourcemap), allocation sampling, heap growth,
// first-load network payload and server CPU/RSS.
//
// usage: node scripts/perf.mjs [outDir] [--quick]
//   env: APP_PORT (default 8817), DIST_DIR (default .agent-tmp/perf/dist, must contain assets/*.js.map),
//        SERVER_PID (optional, Windows PID of the node server for CPU/RSS), SWIFTSHADER=1 to force CPU GL
// Build first:  npx vite build --config .agent-tmp/perf/vite.perf.config.mjs   (sourcemaps on)
// Server:       PORT=8817 DIST_DIR=.agent-tmp/perf/dist FR24_ENABLED=false ADSB_ENABLED=false node server/index.js
import puppeteer from "puppeteer-core";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { SourceMapConsumer } = require("source-map-js");

const OUT = path.resolve(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : ".agent-tmp/perf/run");
const QUICK = process.argv.includes("--quick");
// --only=A,L,B,C,D,L2,E runs a subset of scenarios (default: all)
const ONLY = (process.argv.find(a => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean);
const want = k => !ONLY.length || ONLY.includes(k);
const PORT = process.env.APP_PORT || 8817;
const DIST = path.resolve(process.env.DIST_DIR || ".agent-tmp/perf/dist");
const MEASURE_S = QUICK ? 10 : 30;
const HEAP_S = QUICK ? 40 : 180;
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => { const s = a.join(" "); console.log(s); fs.appendFileSync(path.join(OUT, "log.txt"), s + "\n"); };

// ------------------------------------------------------------------ sourcemaps
const maps = new Map(); // bundle basename -> SourceMapConsumer
for (const f of fs.readdirSync(path.join(DIST, "assets"))) {
  if (f.endsWith(".js.map")) maps.set(f.slice(0, -4), new SourceMapConsumer(JSON.parse(fs.readFileSync(path.join(DIST, "assets", f), "utf8"))));
}
const posCache = new Map();
function orig(url, line, col) {
  const base = (url || "").split("/").pop().split("?")[0];
  const smc = maps.get(base);
  if (!smc) return null;
  const k = `${base}:${line}:${col}`;
  if (posCache.has(k)) return posCache.get(k);
  const p = smc.originalPositionFor({ line: line + 1, column: col });
  const r = p.source ? { file: shortSrc(p.source), line: p.line, name: p.name } : null;
  posCache.set(k, r);
  return r;
}
function shortSrc(s) {
  s = s.replace(/\\/g, "/");
  const nm = s.lastIndexOf("node_modules/");
  if (nm >= 0) return s.slice(nm + 13).replace(/^@cesium\/engine\/Source\//, "cesium:").replace(/^@cesium\/widgets\/Source\//, "cesium-widgets:");
  const i = s.indexOf("src/");
  return i >= 0 ? s.slice(i) : s;
}

// ------------------------------------------------------------------ page instrumentation
const INSTRUMENT = () => {
  try { localStorage.setItem("mode", "sim"); } catch { /* */ }
  const P = (window.__perf = { raf: new Map(), timers: new Map(), listeners: [], frames: [], renders: [], picks: [], longTasks: [], fnSamples: [] });
  const keyOf = new WeakMap();
  const sig = fn => { let k = keyOf.get(fn); if (!k) { k = String(fn).slice(0, 160); keyOf.set(fn, k); } return k; };
  const bump = (map, fn, ms) => {
    const k = sig(fn);
    let r = map.get(k);
    if (!r) { r = { ms: 0, n: 0, max: 0, fnIdx: P.fnSamples.push(fn) - 1 }; map.set(k, r); }
    r.ms += ms; r.n++; if (ms > r.max) r.max = ms;
  };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = cb => raf(t => { const t0 = performance.now(); try { cb(t); } finally { bump(P.raf, cb, performance.now() - t0); } });
  let lastRaf = 0;
  const tickFrames = t => { if (lastRaf) P.frames.push(t - lastRaf); lastRaf = t; raf(tickFrames); };
  raf(tickFrames);
  for (const name of ["setInterval", "setTimeout"]) {
    const orig = window[name].bind(window);
    window[name] = (cb, ms, ...rest) => {
      if (typeof cb !== "function") return orig(cb, ms, ...rest);
      const w = (...a) => { const t0 = performance.now(); try { return cb(...a); } finally { bump(P.timers, cb, performance.now() - t0); } };
      return orig(w, ms, ...rest);
    };
  }
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) P.longTasks.push(e.duration); }).observe({ type: "longtask", buffered: false }); } catch { /* */ }
  let stored;
  Object.defineProperty(window, "__radar", {
    configurable: true,
    get() { return stored; },
    set(v) {
      stored = v;
      try {
        const scene = v.viewer.scene, Ev = v.Cesium.Event.prototype;
        const evs = new Map([[scene.preUpdate, "preUpdate"], [scene.postUpdate, "postUpdate"], [scene.preRender, "preRender"], [scene.postRender, "postRender"]]);
        const wrapOf = new WeakMap();
        const wrap = (ev, fn) => {
          if (fn.__perfWrapped) return fn;
          const rec = { ev: evs.get(ev), ms: 0, n: 0, max: 0, fnIdx: P.fnSamples.push(fn) - 1, sig: String(fn).slice(0, 120) };
          P.listeners.push(rec);
          const w = function (...a) { const t0 = performance.now(); try { return fn.apply(this, a); } finally { const d = performance.now() - t0; rec.ms += d; rec.n++; if (d > rec.max) rec.max = d; } };
          w.__perfWrapped = true;
          wrapOf.set(fn, w);
          return w;
        };
        const add = Ev.addEventListener, rem = Ev.removeEventListener;
        Ev.addEventListener = function (fn, scope) { return evs.has(this) ? add.call(this, wrap(this, fn), scope) : add.call(this, fn, scope); };
        Ev.removeEventListener = function (fn, scope) { return rem.call(this, (evs.has(this) && wrapOf.get(fn)) || fn, scope); };
        for (const ev of evs.keys()) ev._listeners.forEach((fn, i) => { if (fn) ev._listeners[i] = wrap(ev, fn); });
        const render = scene.render;
        scene.render = function (t) { const t0 = performance.now(); try { return render.call(this, t); } finally { P.renders.push(performance.now() - t0); } };
        const pick = scene.pick;
        scene.pick = function (...a) { const t0 = performance.now(); try { return pick.apply(this, a); } finally { P.picks.push(performance.now() - t0); } };
      } catch (e) { console.error("[perf] instrument failed", e); }
    },
  });
};

// ------------------------------------------------------------------ CPU profile aggregation
function aggregateProfile(profile, label) {
  const nodes = new Map(profile.nodes.map(n => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const selfMs = new Map();
  const { samples, timeDeltas } = profile;
  for (let i = 0; i < samples.length; i++) {
    const dt = (timeDeltas[i + 1] ?? timeDeltas[i] ?? 0) / 1000;
    selfMs.set(samples[i], (selfMs.get(samples[i]) || 0) + dt);
  }
  const total = [...selfMs.values()].reduce((a, b) => a + b, 0);
  const keyFor = n => {
    const cf = n.callFrame;
    if (!cf.url) { const nm = (cf.functionName || "native").replace(/^\((.*)\)$/, "$1"); return { file: `(${nm})`, fn: nm, key: `(${nm})` }; }
    const o = orig(cf.url, cf.lineNumber, cf.columnNumber);
    if (!o) return { file: cf.url.split("/").pop(), fn: cf.functionName, key: `${cf.url.split("/").pop()}:${cf.functionName}` };
    return { file: o.file, fn: cf.functionName || o.name || "(anon)", key: `${o.file}:${o.line} ${cf.functionName || o.name || "(anon)"}` };
  };
  const kcache = new Map();
  const K = id => { let k = kcache.get(id); if (!k) { k = keyFor(nodes.get(id)); kcache.set(id, k); } return k; };
  const byFile = new Map(), byFn = new Map(), inclFn = new Map(), inclFile = new Map();
  for (const [id, ms] of selfMs) {
    const k = K(id);
    byFile.set(k.file, (byFile.get(k.file) || 0) + ms);
    byFn.set(k.key, (byFn.get(k.key) || 0) + ms);
    // inclusive: every distinct app (src/) frame and file on the stack
    const seenF = new Set(), seenFile = new Set();
    for (let cur = id; cur != null; cur = parent.get(cur)) {
      const kk = K(cur);
      if (!kk.file.startsWith("src/")) continue;
      if (!seenF.has(kk.key)) { seenF.add(kk.key); inclFn.set(kk.key, (inclFn.get(kk.key) || 0) + ms); }
      if (!seenFile.has(kk.file)) { seenFile.add(kk.file); inclFile.set(kk.file, (inclFile.get(kk.file) || 0) + ms); }
    }
  }
  // long main-thread runs: contiguous non-idle samples (a proxy for one long task / hitch)
  const longRuns = [];
  {
    let t = profile.startTime, runStart = null, runSamples = [];
    const isIdle = id => { const fn = nodes.get(id).callFrame.functionName; return fn === "(idle)" || fn === "(program)"; };
    const flush = tEnd => {
      if (runStart != null && (tEnd - runStart) / 1000 > 250) {
        const self = new Map(), incl = new Map();
        for (const [id, ms] of runSamples) {
          const k = K(id); self.set(k.key, (self.get(k.key) || 0) + ms);
          const seen = new Set();
          for (let cur = id; cur != null; cur = parent.get(cur)) { const kk = K(cur); if (seen.has(kk.key)) continue; seen.add(kk.key); if (kk.file.startsWith("src/") || /cesium:Scene\/(Primitive|Model|GltfLoader|BillboardCollection|LabelCollection)\.js|cesium:Renderer\/(ShaderProgram|ShaderCache|Texture|Buffer|VertexArray)|cesium:Core\/(GeometryPipeline|PolygonGeometry|PolylineGeometry)/.test(kk.file)) incl.set(kk.key, (incl.get(kk.key) || 0) + ms); }
        }
        const tp = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${v.toFixed(0)}ms ${k}`);
        longRuns.push({ atS: +((runStart - profile.startTime) / 1e6).toFixed(1), ms: +((tEnd - runStart) / 1000).toFixed(0), topSelf: tp(self, 8), topIncl: tp(incl, 18) });
      }
      runStart = null; runSamples = [];
    };
    for (let i = 0; i < samples.length; i++) {
      t += timeDeltas[i] || 0;
      const id = samples[i];
      const dt = (timeDeltas[i + 1] ?? 0) / 1000;
      if (isIdle(id)) { flush(t); continue; }
      if (runStart == null) runStart = t;
      runSamples.push([id, dt]);
    }
    flush(t);
  }
  longRuns.sort((a, b) => b.ms - a.ms);
  const dur = (profile.endTime - profile.startTime) / 1e6;
  const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, ms: +v.toFixed(1), pct: +(100 * v / Math.max(1e-9, dur * 1000)).toFixed(2) }));
  const idle = (byFile.get("(idle)") || 0);
  const res = {
    label, durationS: +dur.toFixed(1), sampledMs: +total.toFixed(0), busyPct: +(100 * (total - idle) / Math.max(1, total)).toFixed(1),
    gcMs: +((byFile.get("(garbage collector)") || 0)).toFixed(0),
    longRuns: longRuns.slice(0, 10), longRunsOver500ms: longRuns.filter(r => r.ms > 500).length, longRunsTotalMs: longRuns.reduce((a, r) => a + r.ms, 0),
    topFilesSelf: top(byFile, 30), topFnSelf: top(byFn, 40), topAppFilesIncl: top(inclFile, 25), topAppFnIncl: top(inclFn, 40),
  };
  return res;
}

function aggregateAlloc(profile) {
  const byKey = new Map(), byFile = new Map();
  const walk = n => {
    const cf = n.callFrame;
    const o = cf.url ? orig(cf.url, cf.lineNumber, cf.columnNumber) : null;
    const file = o ? o.file : cf.url ? cf.url.split("/").pop() : `(${cf.functionName || "root"})`;
    const key = o ? `${o.file}:${o.line} ${cf.functionName || o.name || "(anon)"}` : `${file} ${cf.functionName}`;
    byKey.set(key, (byKey.get(key) || 0) + n.selfSize);
    byFile.set(file, (byFile.get(file) || 0) + n.selfSize);
    for (const c of n.children || []) walk(c);
  };
  walk(profile.head);
  const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, MB: +(v / 1048576).toFixed(2) }));
  const total = [...byFile.values()].reduce((a, b) => a + b, 0);
  return { totalMB: +(total / 1048576).toFixed(1), topFiles: top(byFile, 20), topFns: top(byKey, 30) };
}

// ------------------------------------------------------------------ helpers
const serverPid = () => {
  if (process.env.SERVER_PID) return process.env.SERVER_PID;
  try {
    const out = execSync("netstat -ano", { encoding: "utf8" });
    const line = out.split(/\r?\n/).find(l => l.includes(`:${PORT} `) && /LISTENING/.test(l));
    return line?.trim().split(/\s+/).pop();
  } catch { return null; }
};
const procStats = pid => {
  try {
    const o = execSync(`powershell -NoProfile -Command "$p=Get-Process -Id ${pid}; '{0} {1} {2}' -f $p.TotalProcessorTime.TotalSeconds,$p.WorkingSet64,$p.PrivateMemorySize64"`, { encoding: "utf8" }).trim().split(/\s+/).map(Number);
    return { cpuS: o[0], wsMB: +(o[1] / 1048576).toFixed(1), privMB: +(o[2] / 1048576).toFixed(1) };
  } catch { return null; }
};
const machineLoad = () => {
  try { return Number(execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average"`, { encoding: "utf8" }).trim()); } catch { return null; }
};

// ------------------------------------------------------------------ main
const gpuArgs = process.env.SWIFTSHADER ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : ["--use-angle=d3d11", "--enable-gpu", "--force_high_performance_gpu"];
const browser = await puppeteer.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: "new",
  protocolTimeout: 600000,
  args: [...gpuArgs, "--ignore-gpu-blocklist", "--window-size=1440,860", "--enable-precise-memory-info", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 860 });
const errors = [];
page.on("console", m => { if (m.type() === "error") errors.push(m.text().slice(0, 300)); });
page.on("pageerror", e => errors.push(`[pageerror] ${e.message}`));
page.on("error", e => { errors.push(`[page crashed] ${e.message}`); log("PAGE CRASHED:", e.message); fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 1)); process.exit(3); });
const cdp = await page.createCDPSession();
await cdp.send("Performance.enable");
await cdp.send("Profiler.enable");
await cdp.send("Network.enable");
await cdp.send("HeapProfiler.enable");
await page.evaluateOnNewDocument(INSTRUMENT);

// first-load network payload
const reqs = new Map();
cdp.on("Network.responseReceived", e => reqs.set(e.requestId, { url: e.response.url, type: e.type, mime: e.response.mimeType, enc: e.response.headers["content-encoding"] || e.response.headers["Content-Encoding"] || "" }));
cdp.on("Network.loadingFinished", e => { const r = reqs.get(e.requestId); if (r) r.bytes = e.encodedDataLength; });
const results = { startedAt: new Date().toISOString(), gpu: null, scenarios: [], load: {}, errors };
const srvPid = serverPid();
const srv0 = srvPid && procStats(srvPid);
log(`server pid ${srvPid}`, JSON.stringify(srv0));

const tNav = Date.now();
await page.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 120000 });
results.load.loadEventS = (Date.now() - tNav) / 1000;
await page.waitForFunction(() => window.__radar?.ctx?.layer && window.__radar.ctx.sim?.count > 1000, { timeout: 120000, polling: 500 }).catch(() => log("WARN sim not populated"));
results.load.readyS = (Date.now() - tNav) / 1000;
results.gpu = await page.evaluate(() => {
  const gl = window.__radar.viewer.scene.context._gl;
  const d = gl.getExtension("WEBGL_debug_renderer_info");
  return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
});
log("GPU:", results.gpu, "ready in", results.load.readyS, "s");
// wait for the globe to settle, then snapshot network
await sleep(QUICK ? 5000 : 15000);
const byType = {};
let totalBytes = 0;
for (const r of reqs.values()) {
  const t = /\/assets\/.*\.js$/.test(r.url) ? "app-js" : /\/cesium\//.test(r.url) ? "cesium-static" : /\/models\//.test(r.url) ? "models" : /\/api\//.test(r.url) ? "api" : /^https?:\/\/localhost/.test(r.url) ? (r.type || "other") : "external-tiles";
  const b = r.bytes || 0;
  byType[t] = byType[t] || { n: 0, KB: 0 };
  byType[t].n++; byType[t].KB += b / 1024;
  totalBytes += b;
}
for (const v of Object.values(byType)) v.KB = +v.KB.toFixed(0);
results.load.network = { totalMB: +(totalBytes / 1048576).toFixed(2), byType, biggest: [...reqs.values()].sort((a, b) => (b.bytes || 0) - (a.bytes || 0)).slice(0, 15).map(r => ({ url: r.url.replace(/^https?:\/\/localhost:\d+/, "").slice(0, 110), KB: +((r.bytes || 0) / 1024).toFixed(0), enc: r.enc })) };
log("network", JSON.stringify(results.load.network.byType));

const fnLocations = async () => {
  // resolve [[FunctionLocation]] of every sampled callback through the sourcemap
  const n = await page.evaluate(() => window.__perf.fnSamples.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    try {
      const { result } = await cdp.send("Runtime.evaluate", { expression: `(f => (f && f.__perfTarget) || f)(window.__perf.fnSamples[${i}])` });
      let objectId = result.objectId, loc = null;
      for (let hop = 0; hop < 3 && objectId && !loc; hop++) {
        const { internalProperties = [] } = await cdp.send("Runtime.getProperties", { objectId, ownProperties: true });
        const fl = internalProperties.find(p => p.name === "[[FunctionLocation]]");
        const tf = internalProperties.find(p => p.name === "[[TargetFunction]]");
        if (fl) {
          const v = fl.value.value;
          loc = { scriptId: v.scriptId, line: v.lineNumber, col: v.columnNumber };
        } else objectId = tf?.value?.objectId;
      }
      out[i] = loc;
    } catch { out[i] = null; }
  }
  return out;
};
const scriptUrls = new Map();
cdp.on("Debugger.scriptParsed", e => scriptUrls.set(e.scriptId, e.url));
await cdp.send("Debugger.enable"); // replays scriptParsed for existing scripts
await sleep(500);
await cdp.send("Debugger.disable");

const where = loc => {
  if (!loc) return "?";
  const url = scriptUrls.get(loc.scriptId) || "";
  const o = orig(url, loc.line, loc.col);
  return o ? `${o.file}:${o.line}` : `${url.split("/").pop()}:${loc.line + 1}`;
};

async function measure(label, seconds, extra = {}) {
  log(`== measuring ${label} (${seconds}s)`);
  await page.evaluate(() => {
    const P = window.__perf;
    P.frames.length = 0; P.renders.length = 0; P.picks.length = 0; P.longTasks.length = 0;
    for (const m of [P.raf, P.timers]) for (const r of m.values()) { r.ms = 0; r.n = 0; r.max = 0; }
    for (const r of P.listeners) { r.ms = 0; r.n = 0; r.max = 0; }
  });
  const m0 = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
  const load0 = machineLoad();
  await cdp.send("Profiler.setSamplingInterval", { interval: 250 });
  await cdp.send("Profiler.start");
  const t0 = Date.now();
  if (extra.during) await extra.during(seconds);
  else await sleep(seconds * 1000);
  const { profile } = await cdp.send("Profiler.stop");
  const wall = (Date.now() - t0) / 1000;
  const m1 = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
  const load1 = machineLoad();
  fs.writeFileSync(path.join(OUT, `${label}.cpuprofile`), JSON.stringify(profile));
  const page_ = await page.evaluate(() => {
    const P = window.__perf, R = window.__radar, ctx = R.ctx, scene = R.viewer.scene;
    const stat = a => { const s = [...a].sort((x, y) => x - y); const q = p => +(s[Math.min(s.length - 1, Math.floor(p * s.length))] || 0).toFixed(2); const sum = s.reduce((x, y) => x + y, 0); return { n: s.length, mean: +(sum / Math.max(1, s.length)).toFixed(2), p50: q(0.5), p95: q(0.95), p99: q(0.99), max: +(s.at(-1) || 0).toFixed(1) }; };
    const n = Math.max(1, P.renders.length);
    let prims = 0; const countPrims = c => { for (let i = 0; i < c.length; i++) { const p = c.get(i); prims++; if (p instanceof R.Cesium.PrimitiveCollection) countPrims(p); } };
    try { countPrims(scene.primitives); } catch { /* */ }
    return {
      frameInterval: stat(P.frames), renderCpu: stat(P.renders), worstRenders: [...P.renders].sort((a, b) => b - a).slice(0, 8).map(v => Math.round(v)),
      fps: +(1000 / (P.frames.reduce((a, b) => a + b, 0) / Math.max(1, P.frames.length))).toFixed(1),
      picks: stat(P.picks), longTasks: { n: P.longTasks.length, totalMs: +P.longTasks.reduce((a, b) => a + b, 0).toFixed(0) },
      listeners: P.listeners.filter(r => r.n).map(r => ({ ev: r.ev, msPerFrame: +(r.ms / n).toFixed(3), totalMs: +r.ms.toFixed(0), max: +r.max.toFixed(1), calls: r.n, fnIdx: r.fnIdx, sig: r.sig.replace(/\s+/g, " ").slice(0, 70) })).sort((a, b) => b.totalMs - a.totalMs),
      raf: [...P.raf.entries()].map(([k, r]) => ({ totalMs: +r.ms.toFixed(0), calls: r.n, max: +r.max.toFixed(1), fnIdx: r.fnIdx, sig: k.replace(/\s+/g, " ").slice(0, 70) })).sort((a, b) => b.totalMs - a.totalMs).slice(0, 10),
      timers: [...P.timers.entries()].map(([k, r]) => ({ totalMs: +r.ms.toFixed(0), calls: r.n, max: +r.max.toFixed(1), fnIdx: r.fnIdx, sig: k.replace(/\s+/g, " ").slice(0, 70) })).sort((a, b) => b.totalMs - a.totalMs).slice(0, 15),
      state: {
        camH: Math.round(scene.camera.positionCartographic.height), aircraft: ctx.layer.entries.size, models: ctx.layer.stats.models, sim: ctx.sim.count,
        airportScenes: ctx.apMgr.scenes?.size, focus: R.api.focusAirport?.icao || null, primitivesTotal: prims,
        shadows: scene.shadowMap.enabled, postStages: scene.postProcessStages.length, dom: document.getElementsByTagName("*").length,
        heapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1),
      },
    };
  });
  const locs = await fnLocations();
  for (const arr of [page_.listeners, page_.raf, page_.timers]) for (const r of arr) { r.at = where(locs[r.fnIdx]); delete r.fnIdx; }
  const d = k => (m1[k] ?? 0) - (m0[k] ?? 0);
  const res = {
    label, wallS: wall, machineLoadPct: [load0, load1], ...page_,
    metrics: {
      scriptMsPerS: +(d("ScriptDuration") * 1000 / wall).toFixed(1), taskMsPerS: +(d("TaskDuration") * 1000 / wall).toFixed(1),
      layoutsPerS: +(d("LayoutCount") / wall).toFixed(1), layoutMsPerS: +(d("LayoutDuration") * 1000 / wall).toFixed(1),
      styleRecalcsPerS: +(d("RecalcStyleCount") / wall).toFixed(1), styleMsPerS: +(d("RecalcStyleDuration") * 1000 / wall).toFixed(1),
      heapDeltaMB: +(d("JSHeapUsedSize") / 1048576).toFixed(1), nodesDelta: d("Nodes"), jsListenersDelta: d("JSEventListeners"),
    },
    profile: aggregateProfile(profile, label),
  };
  results.scenarios.push(res);
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 1));
  log(`   fps ${res.fps} renderCpu mean ${res.renderCpu.mean} p95 ${res.renderCpu.p95} | script ${res.metrics.scriptMsPerS} ms/s | busy ${res.profile.busyPct}% gc ${res.profile.gcMs}ms | load ${res.machineLoadPct}`);
  return res;
}

const ev = (fn, ...a) => page.evaluate(fn, ...a).catch(e => log("eval error", e.message));
const setDay = icaoLonDeg => ev(lon => {
  // put local solar noon at the focus longitude so shadows / day lighting are on (worst case)
  const R = window.__radar, nowH = new Date().getUTCHours() + new Date().getUTCMinutes() / 60;
  const solarNoonUtc = 12 - lon / 15;
  let off = solarNoonUtc - nowH; off = ((off + 36) % 24) - 12;
  R.state.timeOffset = off; R.ctx.env.offsetHours = off;
  return off;
}, icaoLonDeg);
const waitAirport = async (icao, maxS) => {
  const t0 = Date.now();
  while ((Date.now() - t0) / 1000 < maxS) {
    const s = await ev(ic => { const sc = window.__radar.ctx.apMgr.scenes?.get(ic); return { has: !!sc, layout: !!sc?.scene?.layout, focus: window.__radar.api.focusAirport?.icao, camH: Math.round(window.__radar.viewer.scene.camera.positionCartographic.height) }; }, icao);
    if (s?.layout && s.focus === icao && (Date.now() - t0) > 25000) { log(`   ${icao} ready`, JSON.stringify(s), `${((Date.now() - t0) / 1000).toFixed(0)}s`); return; }
    await sleep(2000);
  }
  log(`   ${icao} wait timeout`);
};

// A. globe
if (want("A")) await measure("A_globe", MEASURE_S);

// B. EGLL airport (all add-ons default), daytime
await setDay(-0.46);
const detailStats = () => ev(() => [...window.__radar.ctx.apMgr.scenes.entries()].map(([icao, sc]) => ({ icao, hasLayout: !!sc.scene.layout, job: !!sc.scene.job, detailStats: sc.scene.detailStats || null, signStats: sc.scene.signStats || null })));
// L. cold airport load (flyTo + layout fetch + scene build), profiled
if (want("L")) {
await measure("L_egll_load", QUICK ? 30 : 50, { during: async s => { await ev(() => window.__radar.api.flyToAirport("EGLL")); await sleep(s * 1000); } });
results.detailEgll = await detailStats();
log("detail", JSON.stringify(results.detailEgll).slice(0, 800));
}
if (want("B") || want("C")) {
if (!want("L")) await ev(() => window.__radar.api.flyToAirport("EGLL"));
await waitAirport("EGLL", 60);
await sleep(QUICK ? 3000 : 10000);
}
if (want("B")) {
await measure("B_egll", MEASURE_S);

// probe: materials whose image uniform is a string (Cesium re-parses it as a Resource every frame)
results.probeEgll = await ev(() => {
  const R = window.__radar, C = R.Cesium, out = { stringImageUniforms: [], billboards: 0, labels: 0, collections: {} };
  const walk = c => {
    for (let i = 0; i < c.length; i++) {
      const p = c.get(i);
      if (!p) continue;
      if (p instanceof C.PrimitiveCollection) { walk(p); continue; }
      const nm = p.constructor?.name || "?";
      out.collections[nm] = (out.collections[nm] || 0) + 1;
      if (p instanceof C.BillboardCollection) out.billboards += p.length;
      if (p instanceof C.LabelCollection) out.labels += p.length;
      const mats = [p.appearance?.material, p.material].filter(Boolean);
      for (const m of mats) for (const [k, v] of Object.entries(m.uniforms || {})) if (typeof v === "string" && v !== C.Material.DefaultImageId) out.stringImageUniforms.push({ prim: nm, uniform: k, len: v.length, head: v.slice(0, 30) });
    }
  };
  walk(R.viewer.scene.primitives);
  return out;
});
log("probe", JSON.stringify(results.probeEgll).slice(0, 600));

// B2. mouse sweep over EGLL (MOUSE_MOVE -> scene.pick per event in main.js)
await measure("B2_egll_mousemove", Math.min(15, MEASURE_S), {
  during: async s => {
    const t0 = Date.now();
    let i = 0;
    while (Date.now() - t0 < s * 1000) { i++; await page.mouse.move(300 + ((i * 37) % 900), 200 + ((i * 53) % 500)); await sleep(16); }
  },
});

// B3. allocation sampling at EGLL
{
  await cdp.send("HeapProfiler.startSampling", { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  await sleep((QUICK ? 8 : 20) * 1000);
  const { profile } = await cdp.send("HeapProfiler.stopSampling");
  results.alloc = { label: "B_egll", seconds: QUICK ? 8 : 20, ...aggregateAlloc(profile) };
  results.alloc.MBperS = +(results.alloc.totalMB / results.alloc.seconds).toFixed(2);
  log("alloc", results.alloc.totalMB, "MB in", results.alloc.seconds, "s");
}

// B4. ablations at EGLL (frame cost deltas)
const ablate = async (label, on, off) => { await ev(on); await sleep(3000); const r = await measure(label, QUICK ? 6 : 12); await ev(off); return r; };
await ablate("B4_egll_noShadows", () => { window.__radar.ctx.env.shadowsWanted = false; }, () => { window.__radar.ctx.env.shadowsWanted = true; });
await ablate("B4_egll_noIllustrate", () => window.__illustrate?.setEnabled(false), () => window.__illustrate?.setEnabled(true));
await ablate("B4_egll_noLabels", () => { window.__radar.state.labels = false; }, () => { window.__radar.state.labels = true; });
await ablate("B4_egll_noFxaa", () => { window.__radar.viewer.scene.postProcessStages.fxaa.enabled = false; }, () => { window.__radar.viewer.scene.postProcessStages.fxaa.enabled = true; });
await sleep(3000);

}
// C. EGLL with traffic explorer + radar scope + ATC info open
if (want("C")) {
await ev(() => { try { window.__trafficExplorer?.open?.(false); } catch (e) { console.error(e); } try { window.__radarScope?.setOpen?.(true); } catch (e) { console.error(e); } try { window.__atc?.open?.("info"); } catch (e) { console.error(e); } });
await sleep(QUICK ? 3000 : 8000);
await measure("C_egll_panels", MEASURE_S);
await ev(() => { try { window.__trafficExplorer?.close?.(); } catch { /* */ } try { window.__radarScope?.setOpen?.(false); } catch { /* */ } try { window.__atc?.close?.(); } catch { /* */ } });

}
// D. diorama at KSFO
if (want("D")) {
await setDay(-122.38);
await ev(() => window.__radar.api.flyToAirport("KSFO"));
await waitAirport("KSFO", 90);
await sleep(5000);
await measure("L_ksfo_diorama_enter", QUICK ? 12 : 20, { during: async s => {
  const dio = await ev(() => { const d = window.__diorama; if (!d) return "no diorama"; const ap = window.__radar.ctx.airports.get("KSFO"); return d.enter(ap); });
  log("diorama enter ->", dio);
  await sleep(s * 1000);
} });
await sleep(QUICK ? 2000 : 5000);
await measure("D_ksfo_diorama", MEASURE_S);
await ev(() => window.__diorama?.exit?.());

}
// L2. cold OMDB load
if (want("L2")) {
await setDay(55.36);
await measure("L_omdb_load", QUICK ? 30 : 50, { during: async s => { await ev(() => window.__radar.api.flyToAirport("OMDB")); await sleep(s * 1000); } });
results.detailOmdb = await detailStats();
log("detail", JSON.stringify(results.detailOmdb).slice(0, 800));

}
// E. heap growth at EGLL (forced GC between samples)
if (want("E")) {
await setDay(-0.46);
await ev(() => window.__radar.api.flyToAirport("EGLL"));
await waitAirport("EGLL", 60);
await sleep(5000);
const heap = [];
const tH = Date.now();
while ((Date.now() - tH) / 1000 < HEAP_S) {
  await cdp.send("HeapProfiler.collectGarbage");
  const s = await ev(() => { const R = window.__radar; return { heapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(2), aircraft: R.ctx.layer.entries.size, sim: R.ctx.sim.count, prims: R.viewer.scene.primitives.length, dom: document.getElementsByTagName("*").length }; });
  heap.push({ t: Math.round((Date.now() - tH) / 1000), ...s });
  log("   heap", JSON.stringify(heap.at(-1)));
  await sleep(15000);
}
const lin = pts => { const n = pts.length, mx = pts.reduce((a, p) => a + p.t, 0) / n, my = pts.reduce((a, p) => a + p.heapMB, 0) / n; let num = 0, den = 0; for (const p of pts) { num += (p.t - mx) * (p.heapMB - my); den += (p.t - mx) ** 2; } return den ? num / den : 0; };
results.heap = { samples: heap, slopeMBperMin: +(lin(heap) * 60).toFixed(2) };
log("heap slope MB/min", results.heap.slopeMBperMin);
}

const srv1 = srvPid && procStats(srvPid);
results.server = srv0 && srv1 ? { pid: srvPid, cpuSeconds: +(srv1.cpuS - srv0.cpuS).toFixed(2), wallS: (Date.now() - tNav) / 1000, cpuPct: +(100 * (srv1.cpuS - srv0.cpuS) / ((Date.now() - tNav) / 1000)).toFixed(2), wsMB: srv1.wsMB, privMB: srv1.privMB, start: srv0 } : null;
log("server", JSON.stringify(results.server));
fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 1));
await browser.close();
log("done ->", path.join(OUT, "results.json"));
