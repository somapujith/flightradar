// AeroScope 3D end-to-end smoke suite (puppeteer-core + installed Chrome).
//
//   node scripts/e2e.mjs [--port 8787] [--only=name,...] [--headful] [--live] [--swiftshader] [--no-build]
//
//   (default)      build into .agent-tmp/qa/dist, start node server/index.js on a free port
//                  with FR24/adsb disabled (offline, SIM traffic) and test against it
//   --port N       attach to an already running server on localhost:N (no build / no server)
//   --live         own server with live data sources enabled (app starts in LIVE mode)
//   --only=a,b     run only these scenarios (prefix match: --only=addon runs every add-on)
//   --swiftshader  software WebGL (CI-like) instead of the hardware GPU (ANGLE D3D11)
//   --no-build     reuse the existing .agent-tmp/qa/dist
//
// Output: pass/fail table on stdout, .agent-tmp/qa/report.json, screenshots in .agent-tmp/qa/shots/.
// Exit code 1 when any scenario fails.
import puppeteer from "puppeteer-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, startServer } from "./e2e/server.mjs";
import { symbolicate, ownerFromText, mapPos, ownerOf } from "./e2e/sourcemap.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QA = path.join(ROOT, ".agent-tmp", "qa");
const SHOTS = path.join(QA, "shots");
const DL = path.join(QA, "downloads");
const DIST = path.join(QA, "dist");
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
const flag = n => argv.includes(`--${n}`);
const opt = n => {
  const i = argv.findIndex(a => a === `--${n}` || a.startsWith(`--${n}=`));
  if (i < 0) return null;
  return argv[i].includes("=") ? argv[i].split("=").slice(1).join("=") : argv[i + 1];
};
const ATTACH = opt("port") ? Number(opt("port")) : null;
const ONLY = opt("only") ? opt("only").split(",").map(s => s.trim()).filter(Boolean) : null;
const LIVE = flag("live");
const HEADFUL = flag("headful");
const SWIFT = flag("swiftshader");
const NOBUILD = flag("no-build");
const selected = name => !ONLY || ONLY.some(o => name === o || name.startsWith(o));

// known noisy external resources (reported separately, never fail a scenario)
const KNOWN_EXTERNAL = [/(^|\.)nasa\.gov$/i];

for (const d of [QA, SHOTS, DL]) fs.mkdirSync(d, { recursive: true });
for (const f of fs.readdirSync(SHOTS)) if (f.endsWith(".png")) fs.rmSync(path.join(SHOTS, f));
for (const f of fs.readdirSync(DL)) fs.rmSync(path.join(DL, f), { force: true, recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`timeout after ${ms} ms: ${what}`), { timeout: true })), ms))]);

// ------------------------------------------------------------------ server
const report = {
  startedAt: new Date().toISOString(), args: argv, mode: ATTACH ? `attach:${ATTACH}` : LIVE ? "own-server:live" : "own-server:offline",
  gpu: SWIFT ? "swiftshader" : "hardware", renderer: null, buildMs: null, scenarios: [], external: [], appHttp: [], warnings: [], serverStderr: [],
};
let server = null, PORT = ATTACH;
if (!ATTACH) {
  if (!NOBUILD) {
    log("building client → .agent-tmp/qa/dist (vite build --sourcemap) …");
    report.buildMs = await build(ROOT, DIST, path.join(QA, "build.log"));
    log(`build ok in ${(report.buildMs / 1000).toFixed(1)} s`);
  }
  PORT = 18700 + Math.floor(Math.random() * 200);
  log(`starting server on :${PORT} (${LIVE ? "live sources ON" : "FR24/adsb disabled"}) …`);
  server = await startServer(ROOT, { port: PORT, distDir: DIST, live: LIVE, log: path.join(QA, "server.log") });
}
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN_HOSTS = new Set(["127.0.0.1", "localhost"]);

// backend checks run in parallel with the (slow) browser boot; reported as their own scenario
const backendP = selected("backend") ? backendChecks().catch(e => ({ fatal: e.message })) : null;

// ------------------------------------------------------------------ browser
const gpuArgs = SWIFT
  ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
  : ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", "--force_high_performance_gpu"];
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: HEADFUL ? false : "new", protocolTimeout: 240000,
  args: [...gpuArgs, "--window-size=1440,860", "--autoplay-policy=no-user-gesture-required", "--no-first-run", "--enable-logging=stderr", "--v=0"],
  defaultViewport: { width: 1440, height: 860 },
});
// Chrome's own log (GPU process crashes / context loss / D3D errors) -> chrome.log + report
const chromeLog = fs.createWriteStream(path.join(QA, "chrome.log"));
report.chromeGpu = [];
browser.process()?.stderr?.on("data", d => {
  chromeLog.write(d);
  for (const l of String(d).split(/\r?\n/)) {
    if (/gpu|context lost|d3d|angle|crash|lost|hang|watchdog/i.test(l) && !/DevTools listening/.test(l) && report.chromeGpu.length < 60) report.chromeGpu.push({ t: Math.round((Date.now() - T0) / 1000), l: l.slice(0, 300) });
  }
});
try {
  const cdp = await browser.target().createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL, eventsEnabled: true });
} catch (e) { report.warnings.push(`download behaviour: ${e.message}`); }

// ------------------------------------------------------------------ event collection
const events = []; // { i, t, kind, level, text, url, stack }
const isExternal = url => { try { return !ORIGIN_HOSTS.has(new URL(url).hostname); } catch { return false; } };
const knownExt = url => { try { const h = new URL(url).hostname; return KNOWN_EXTERNAL.some(r => r.test(h)); } catch { return false; } };
const push = e => { e.i = events.length; e.t = Date.now(); events.push(e); };

let page = null, dbg = null;
const scriptUrls = new Map(); // Debugger scriptId -> url (paused call frames carry only the id)
const attachDbg = async p => {
  const d = await p.createCDPSession();
  d.on("Debugger.scriptParsed", e => { if (e.url) scriptUrls.set(e.scriptId, e.url); });
  await withTimeout(d.send("Debugger.enable"), 30000, "Debugger.enable");
  return d;
};
async function newPage() {
  if (page) { try { await withTimeout(page.close(), 15000, "page.close"); } catch { /* hung renderer */ } }
  dbg = null;
  const p = await browser.newPage();
  page = p;
  p.setDefaultTimeout(60000);
  // debugger on from the start, so a blocked main thread can still be paused for a stack
  try { dbg = await attachDbg(p); } catch { dbg = null; }
  await p.evaluateOnNewDocument(start => {
    try { if (start && !localStorage.getItem("mode")) localStorage.setItem("mode", start); } catch { /* */ }
    window.__qaDownloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__qaDownloads.push({ name: this.download, href: String(this.href).slice(0, 30), t: Date.now() });
      return click.call(this);
    };
    // non-bubbling, so catch it in the capture phase
    document.addEventListener("webglcontextlost", () => console.error("WebGL context lost (webglcontextlost)"), true);
  }, LIVE || ATTACH ? null : "sim");
  p.on("console", m => {
    if (p !== page) return;
    const type = m.type();
    if (type !== "error" && type !== "warn" && type !== "warning") return;
    const loc = m.location() || {};
    const st = (m.stackTrace() || []).map(f => `    at ${f.url}:${(f.lineNumber ?? 0) + 1}:${(f.columnNumber ?? 0) + 1}`).join("\n");
    const text = m.text();
    const resource = /^Failed to load resource/.test(text);
    push({ kind: resource ? "resource" : "console", level: type === "error" ? "error" : "warning", text, url: loc.url || "", stack: st });
  });
  p.on("pageerror", e => p === page && push({ kind: "pageerror", level: "error", text: e.message || String(e), stack: e.stack || "" }));
  p.on("error", e => p === page && push({ kind: "pageerror", level: "error", text: `renderer crashed: ${e.message}`, stack: "" }));
  p.on("requestfailed", r => {
    if (p !== page) return;
    const err = r.failure()?.errorText || "failed";
    if (/ERR_ABORTED/.test(err)) return; // cancelled tile / fetch requests are normal
    push({ kind: "reqfail", level: "error", text: `${err} ${r.url()}`, url: r.url() });
  });
  p.on("response", r => { if (p === page && r.status() >= 400) push({ kind: "http", level: "error", text: `HTTP ${r.status()} ${r.request().method()} ${r.url()}`, url: r.url(), status: r.status() }); });
  return p;
}
await newPage();

/** Main thread blocked: pause the debugger to grab the JS stack it is stuck in. */
async function hangStack() {
  try {
    if (!dbg) dbg = await attachDbg(page);
    const paused = new Promise(r => dbg.once("Debugger.paused", r));
    await withTimeout(dbg.send("Debugger.pause"), 10000, "Debugger.pause");
    const ev = await withTimeout(paused, 20000, "Debugger.paused");
    const frames = ev.callFrames.slice(0, 18).map(f => `    at ${f.functionName || "<anonymous>"} (${f.url || scriptUrls.get(f.location.scriptId) || "?"}:${f.location.lineNumber + 1}:${(f.location.columnNumber ?? 0) + 1})`).join("\n");
    await dbg.send("Debugger.resume").catch(() => {});
    const sym = await symbolicate(frames);
    return { owner: sym.owner, stack: sym.text, reason: ev.reason };
  } catch (e) { return { owner: null, stack: `(no stack: ${e.message} — renderer/GPU hung, not JS?)` }; }
}

/** After a hang: wait for the page to answer again, else open a fresh page and re-boot. */
async function recover(sc) {
  sc.hangDiag = lastHang && Date.now() - lastHang.t < 180000 ? lastHang : await hangStack();
  lastHang = null;
  log(`  hang stack [${sc.hangDiag.owner}]: ${sc.hangDiag.stack.split("\n").slice(0, 4).join(" | ")}`);
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    try { await withTimeout(page.evaluate(() => 1), 10000, "ping"); sc.notes.push(`page responsive again ${((Date.now() - t0) / 1000).toFixed(0)} s after the hang`); return; }
    catch { await sleep(2000); }
  }
  sc.notes.push("page still unresponsive after 90 s — opened a fresh page and re-booted to continue");
  report.reboots = (report.reboots || 0) + 1;
  await newPage();
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120000 });
  await page.waitForFunction(() => !!(window.__radar?.api && window.__radar.ctx?.sim) && !document.querySelector("#loading:not(.done)"), { timeout: 180000, polling: 1000 });
  await sleep(6000);
}

/** Classify events since index `from`: app errors (fail the scenario) vs external / http noise. */
async function harvest(from, sc) {
  for (const e of events.slice(from)) {
    if (e.kind === "resource") continue; // console twin of an http / reqfail event
    if (e.kind === "http" || e.kind === "reqfail") {
      const url = e.url || (e.text.match(/https?:\/\/\S+/) || [""])[0];
      if (isExternal(url)) {
        report.external.push({ scenario: sc.name, known: knownExt(url), text: e.text.slice(0, 300) });
      } else {
        const rec = { scenario: sc.name, text: e.text.slice(0, 300) };
        report.appHttp.push(rec);
        if (e.status >= 500 || e.kind === "reqfail") sc.notes.push(`app request: ${rec.text}`);
      }
      continue;
    }
    const sym = await symbolicate(`${e.text}\n${e.stack || ""}`);
    let owner = sym.owner || ownerFromText(e.text);
    if (!owner && e.url) { const m = /:(\d+):(\d+)$/.exec(e.url); if (m) owner = ownerOf([(await mapPos(e.url.replace(/:\d+:\d+$/, ""), +m[1], +m[2]))?.src]); }
    const rec = { kind: e.kind, level: e.level, owner: owner || "unknown", text: sym.text.slice(0, 2500) };
    if (e.level === "error") sc.errors.push(rec);
    else { sc.warnings.push(rec); report.warnings.push({ scenario: sc.name, ...rec, text: rec.text.slice(0, 600) }); }
  }
}

// ------------------------------------------------------------------ page helpers
// on the first blocked evaluate, grab the JS stack right away (a runaway loop can take the
// renderer down soon after, and then no stack is available any more)
let lastHang = null;
const ev = async (fn, ...args) => {
  try { return await withTimeout(page.evaluate(fn, ...args), 30000, "page.evaluate (main thread blocked?)"); }
  catch (e) {
    if (e.timeout && !(lastHang && Date.now() - lastHang.t < 120000)) { lastHang = { t: Date.now(), ...(await hangStack()) }; }
    throw e;
  }
};
async function waitFor(fnOrExpr, ms, what, ...args) {
  try {
    await page.waitForFunction(fnOrExpr, { timeout: ms, polling: 500 }, ...args);
    return true;
  } catch (e) {
    if (/timeout|Waiting failed/i.test(e.message)) return false;
    throw new Error(`${what}: ${e.message}`);
  }
}
async function press(key) {
  await ev(() => { const a = document.activeElement; if (a && a !== document.body) a.blur?.(); });
  await page.keyboard.press(key);
}
async function shot(sc, suffix = "") {
  const file = path.join(SHOTS, `${String(report.scenarios.length + 1).padStart(2, "0")}-${sc.name}${suffix}.png`);
  try {
    await withTimeout(page.screenshot({ path: file }), 40000, "screenshot");
    sc.shots.push(path.relative(ROOT, file).replace(/\\/g, "/"));
    return file;
  } catch (e) { sc.notes.push(`screenshot failed: ${e.message}`); return null; }
}
async function frameNo() { return ev(() => window.__radar?.viewer?.scene?.frameState?.frameNumber ?? -1); }

// ------------------------------------------------------------------ scenario runner
async function scenario(name, fn, { timeout = 180000, always = false, noShot = false } = {}) {
  if (!always && !selected(name)) return null;
  const sc = { name, status: "pass", ms: 0, assertions: [], notes: [], errors: [], warnings: [], shots: [] };
  const from = events.length, t0 = Date.now();
  const A = {
    ok(cond, msg, detail) { sc.assertions.push({ ok: !!cond, msg, ...(detail !== undefined ? { detail } : {}) }); if (!cond) sc.status = "fail"; return !!cond; },
    warn(msg) { sc.notes.push(msg); if (sc.status === "pass") sc.status = "warn"; },
    note(msg) { sc.notes.push(msg); },
  };
  log(`▶ ${name}`);
  try { await withTimeout(fn(A, sc), timeout, `scenario ${name}`); }
  catch (e) { sc.status = "fail"; sc.exception = e.message; if (e.timeout) sc.hung = true; }
  if (sc.hung || !(await withTimeout(page.evaluate(() => 1), 10000, "ping").catch(() => false))) {
    sc.hung = true;
    try { await recover(sc); } catch (e) { sc.notes.push(`recovery failed: ${e.message}`); }
  }
  if (!noShot && !sc.shots.length) await shot(sc);
  await sleep(300);
  await harvest(from, sc);
  if (sc.errors.length) sc.status = "fail";
  sc.ms = Date.now() - t0;
  report.scenarios.push(sc);
  log(`  ${sc.status.toUpperCase()} ${name} (${(sc.ms / 1000).toFixed(1)} s)${sc.exception ? ` — ${sc.exception}` : ""}${sc.errors.length ? ` — ${sc.errors.length} error(s)` : ""}`);
  return sc;
}

// ================================================================== scenarios
let booted = false;
await scenario("boot", async (A, sc) => {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120000 });
  A.ok(await waitFor(() => !!(window.__radar?.api && window.__radar.ctx?.sim && window.__radar.ctx?.layer), 120000, "radar ctx"), "window.__radar.api + ctx ready");
  const gone = await waitFor(() => { const l = document.querySelector("#loading"); return !l || l.classList.contains("done"); }, 120000, "loading");
  const lt = await ev(() => { const l = document.querySelector("#loading"); return l ? { cls: l.className, text: l.textContent } : null; });
  A.ok(gone, "loading screen gone", lt);
  A.ok(!(lt && /error/.test(lt.cls)), "no boot error on splash", lt?.text);
  booted = true;
  await sleep(6000); // add-ons self-install by polling; let a few frames / tiles land
  const info = await ev(() => {
    const R = window.__radar, s = R.viewer.scene, gl = s.context._gl;
    let renderer = null;
    try { const x = gl.getExtension("WEBGL_debug_renderer_info"); renderer = x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); } catch { /* */ }
    const api = R.api;
    return {
      renderer, frame: s.frameState.frameNumber, requestRenderMode: s.requestRenderMode, tilesLoaded: s.globe.tilesLoaded,
      apiFns: ["select", "deselect", "flyToAirport", "setMode", "camera", "toast", "on"].filter(k => typeof api[k] === "function"),
      mode: api.mode,
      addons: {
        weather: !!window.__weather, audio: !!window.__audio, atc: !!window.__atc, collection: !!window.__collection, diorama: !!window.__diorama,
        groundfx: !!window.__groundfx, illustrate: !!window.__illustrate, radarScope: !!window.__radarScope, traffic: typeof window.__trafficExplorer === "object",
        citylife: !!window.__citylife, tour: !!R.tour,
      },
      dock: [...(document.querySelector("#addon-dock")?.children || [])].map(b => b.className || b.id),
    };
  });
  report.renderer = info.renderer;
  sc.info = info;
  A.ok(info.apiFns.length === 7, "api surface complete", info.apiFns);
  const f2 = await frameNo();
  A.ok(f2 > info.frame, "render loop advancing", { f1: info.frame, f2 });
  const file = await shot(sc);
  if (file) {
    try {
      const sharp = (await import("sharp")).default;
      const st = await sharp(file).stats();
      const sd = st.channels.slice(0, 3).reduce((s, c) => s + c.stdev, 0) / 3;
      A.ok(sd > 12, "globe rendered (screenshot not blank)", { stdev: +sd.toFixed(1) });
    } catch (e) { A.note(`pixel check skipped: ${e.message}`); }
  }
  const missing = Object.entries(info.addons).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) A.warn(`add-ons not installed: ${missing.join(", ")}`);
}, { always: true, timeout: 300000 });

if (!booted) { await finish(); process.exit(1); }

await scenario("sim", async (A, sc) => {
  if ((await ev(() => window.__radar.api.mode)) !== "sim") await ev(() => window.__radar.api.setMode("sim"));
  const ok = await waitFor(() => window.__radar.ctx.sim.count > 50 && window.__radar.ctx.layer.entries.size > 0, 90000, "sim traffic");
  const s = await ev(() => ({ mode: window.__radar.api.mode, sim: window.__radar.ctx.sim.count, drawn: window.__radar.ctx.layer.entries.size, models: window.__radar.ctx.layer.stats?.models }));
  sc.info = s;
  A.ok(s.mode === "sim", "mode is SIM", s.mode);
  A.ok(ok, "simulated traffic exists (sim.count > 50, layer has entries)", s);
}, { timeout: 150000 });

await scenario("airport", async (A, sc) => {
  await ev(() => window.__radar.api.mode === "sim" || window.__radar.api.setMode("sim"));
  await page.click("#search");
  await page.type("#search", "EGLL", { delay: 60 });
  const has = await waitFor(() => [...document.querySelectorAll("#results .res[data-i]")].some(b => /EGLL|LHR/.test(b.textContent) && b.querySelector(".tag.airport")), 15000, "search results");
  A.ok(has, "search 'EGLL' lists Heathrow airport result");
  if (has) {
    await ev(() => [...document.querySelectorAll("#results .res[data-i]")].find(b => /EGLL|LHR/.test(b.textContent) && b.querySelector(".tag.airport")).click());
  } else await ev(() => window.__radar.api.flyToAirport("EGLL"));
  const panel = await waitFor(() => { const a = document.querySelector("#airport"); return a && !a.hidden && a.getBoundingClientRect().width > 50 && /EGLL|LHR|Heathrow/i.test(a.textContent); }, 20000, "airport panel");
  A.ok(panel, "airport panel visible for EGLL");
  const metar = await waitFor(() => { const m = document.querySelector("#a-metar"); return m && !/Weather loading/.test(m.textContent); }, 40000, "metar");
  const mt = await ev(() => { const m = document.querySelector("#a-metar"); return m ? { text: m.textContent.trim().replace(/\s+/g, " ").slice(0, 160), real: !!m.querySelector(".cat") } : null; });
  A.ok(metar, "METAR shown or graceful fallback", mt);
  if (mt && !mt.real) A.warn(`METAR fallback shown: ${mt.text}`);
  const focus = await waitFor(() => window.__radar.api.focusAirport?.icao === "EGLL", 60000, "focus");
  A.ok(focus, "api.focusAirport === EGLL after fly-to");
  const t0 = Date.now();
  const built = await waitFor(() => !!window.__radar.ctx.apMgr.sceneFor("EGLL"), 150000, "layout");
  sc.layoutMs = Date.now() - t0;
  A.ok(built, "airport layout built (ctx.apMgr.sceneFor('EGLL'))", { waitedMs: sc.layoutMs });
  await sleep(8000); // let the camera settle / buildings stream
  sc.info = await ev(() => { const sc = window.__radar.ctx.apMgr.sceneFor("EGLL"); const l = sc?.layout; return { hasScene: !!sc, layoutKeys: l ? Object.keys(l).slice(0, 12) : null, camH: Math.round(window.__radar.viewer.scene.camera.positionCartographic.height) }; });
}, { timeout: 300000 });

await scenario("aircraft", async (A, sc) => {
  if (!(await ev(() => window.__radar.api.focusAirport))) await ev(() => window.__radar.api.flyToAirport("EGLL"));
  const pick = async () => ev(() => {
    const { ctx, api } = window.__radar;
    const ap = api.focusAirport || ctx.airports.get("EGLL");
    let best = null, bestS = Infinity;
    for (const [id, e] of ctx.layer.entries) {
      if (e.lat == null || !(ctx.sim.get?.(id) || ctx.live.get?.(id))) continue;
      const d = Math.hypot((e.lat - ap.lat) * 111, (e.lon - ap.lon) * 111 * Math.cos(ap.lat * Math.PI / 180));
      const s = d + (e.gnd ? 400 : 0) + ((e.altFt || 0) < 3000 ? 50 : 0);
      if (s < bestS) { bestS = s; best = { id, gnd: !!e.gnd, altFt: Math.round(e.altFt || 0), km: Math.round(d) }; }
    }
    return best;
  });
  let ac = await pick();
  if (!ac) { await sleep(10000); ac = await pick(); }
  A.ok(!!ac, "an aircraft is available to select", ac);
  if (!ac) return;
  sc.info = { aircraft: ac };
  await ev(id => window.__radar.api.select(id), ac.id);
  const card = await waitFor(() => { const f = document.querySelector("#flight"); return f && !f.hidden && f.getBoundingClientRect().width > 50; }, 15000, "flight card");
  A.ok(card, "flight card visible");
  A.ok((await ev(() => window.__radar.api.selected)) === ac.id, "api.selected matches");
  for (const mode of ["follow", "chase", "cockpit", "tower"]) {
    await ev(m => window.__radar.api.camera(m), mode);
    const ok = await waitFor(m => window.__radar.ctx.camCtl.mode === m, 8000, `cam ${mode}`, mode);
    await sleep(3500);
    const st = await ev(() => ({ mode: window.__radar.ctx.camCtl.mode, h: Math.round(window.__radar.viewer.scene.camera.positionCartographic.height) }));
    A.ok(ok && st.mode === mode, `camera → ${mode}`, st);
    if (mode === "chase" || mode === "tower") await shot(sc, `-${mode}`);
  }
  await press("Escape");
  const free = await waitFor(() => window.__radar.ctx.camCtl.mode === "free", 8000, "esc");
  A.ok(free, "Esc → free camera", await ev(() => window.__radar.ctx.camCtl.mode));
  await sleep(2000);
  await shot(sc, "-free");
}, { timeout: 200000 });

await scenario("night", async (A, sc) => {
  const before = await ev(() => +window.__radar.ctx.env.night.toFixed(3));
  await press("n");
  const ok = await waitFor(() => window.__radar.ctx.env.night > 0.5, 20000, "night");
  await sleep(2500);
  const after = await ev(() => ({ night: +window.__radar.ctx.env.night.toFixed(3), offset: window.__radar.state.timeOffset }));
  sc.info = { before, ...after };
  A.ok(ok, "N → env.night > 0.5", sc.info);
  await shot(sc);
  await ev(() => document.querySelector("#t-now")?.click());
  const back = await waitFor(() => window.__radar.state.timeOffset === 0, 8000, "reset time");
  A.ok(back, "time offset reset to live (#t-now)");
});

// ------------------------------------------------------------------ add-ons
// state: page-side expression returning a comparable value; act: key name or "click"
const ADDONS = [
  { name: "weather", key: "w", btn: ".wx-dock", state: "!window.__weather?.sys?.prefs?.hidden" },
  { name: "sound", key: "m", btn: ".aud-btn", state: "!!document.querySelector('.aud-btn')?.classList.contains('on')" },
  { name: "radarscope", key: null, btn: ".rsc-dockbtn, .rsc-fab", state: "!!window.__radarScope?.s?.open" },
  { name: "traffic", key: "b", btn: ".trx-toggle", state: "!!window.__trafficExplorer?.s?.open" },
  { name: "atc", key: "a", btn: ".atc-dockbtn", state: "window.__atc ? !window.__atc.ui.hidden : null" },
  { name: "logbook", key: "i", btn: ".cl-toggle", state: "!!window.__collection?.ui?.open" },
  { name: "groundops", key: "g", btn: ".gfx-btn", state: "!!window.__groundfx?.fx?.enabled" },
  { name: "illustrate", key: "y", btn: ".ill-btn", state: "window.__illustrate ? !!window.__illustrate.enabled : null", optional: true },
  { name: "citylife", key: null, btn: "#citylife-toggle", state: "window.__citylife ? !!window.__citylife.enabled : null", optional: true },
];

async function ensureAirport() {
  if (await ev(() => window.__radar.api.focusAirport?.icao === "EGLL")) return;
  await ev(() => window.__radar.api.flyToAirport("EGLL"));
  await waitFor(() => window.__radar.api.focusAirport?.icao === "EGLL" && !!window.__radar.ctx.apMgr.sceneFor("EGLL"), 150000, "EGLL");
}

for (const ad of ADDONS) {
  await scenario(`addon-${ad.name}`, async (A, sc) => {
    await ensureAirport();
    const btn = await ev(sel => { const b = document.querySelector(sel); return b ? { inDock: !!b.closest("#addon-dock"), title: b.title || b.getAttribute("aria-label") || "" } : null; }, ad.btn);
    const s0 = await ev(ad.state);
    if (!btn && s0 == null) { if (ad.optional) { A.note("add-on not present (optional)"); sc.status = "skip"; return; } }
    A.ok(!!btn, `dock button ${ad.btn} present`, btn);
    if (btn && !btn.inDock) A.warn("button not inside #addon-dock (fallback placement)");
    const act = async how => {
      if (how === "key" && ad.key) await press(ad.key);
      else await ev(sel => document.querySelector(sel)?.click(), ad.btn);
    };
    // 1st toggle by key (or dock button when no key), 2nd by the dock button: covers both paths
    const sNow = () => ev(ad.state);
    await act("key");
    const ch1 = await waitFor(`(${ad.state}) !== ${JSON.stringify(s0)}`, 15000, "toggle 1");
    const s1 = await sNow();
    A.ok(ch1, `${ad.key ? `key ${ad.key.toUpperCase()}` : "dock click"} toggles state`, { before: s0, after: s1 });
    await sleep(3000);
    await shot(sc, s1 ? "-on" : "-off");
    await act("click");
    const ch2 = await waitFor(`(${ad.state}) === ${JSON.stringify(s0)}`, 15000, "toggle 2");
    A.ok(ch2, "dock button toggles back", { now: await sNow(), expected: s0 });
    await sleep(1500);
  }, { timeout: 120000, noShot: true });
}

await scenario("addon-diorama", async (A, sc) => {
  await ensureAirport();
  const btn = await ev(() => !!document.querySelector(".dio-btn"));
  A.ok(btn, "dock button .dio-btn present");
  A.ok(await ev(() => !!window.__diorama), "window.__diorama installed");
  const f0 = await frameNo(), t0 = Date.now();
  await press("d");
  const on = await waitFor(() => window.__diorama?.on === true, 15000, "dio on");
  A.ok(on, "D → diorama on");
  // painting can be slow: wait (generously) for the area status to leave "loading"
  const painted = await waitFor(() => { const i = window.__diorama?.info; return i && i.status && i.status !== "loading"; }, 150000, "dio paint");
  sc.paintMs = Date.now() - t0;
  let info = null;
  try { info = await ev(() => { const i = window.__diorama.info; return i && { icao: i.icao, status: i.status, buildings: i.buildings, roads: i.roads, strength: i.strength, timing: i.timing }; }); }
  catch (e) { sc.hung = true; A.ok(false, "page responsive while diorama is on", e.message); }
  sc.info = info;
  const f0b = await frameNo().catch(() => -1), t0b = Date.now();
  await sleep(5000);
  const f1 = await frameNo().catch(() => -1);
  const fps = (f1 - f0b) / ((Date.now() - t0b) / 1000);
  sc.fps = +fps.toFixed(2);
  if (painted) A.ok(true, "diorama area painted", { ms: sc.paintMs, status: info?.status });
  else A.warn(`diorama still "loading" after ${(sc.paintMs / 1000).toFixed(0)} s (slow / hung paint)`);
  A.ok(f1 > f0b, "render loop alive during diorama", { frames: f1 - f0b, fps: sc.fps });
  if (fps < 3) A.warn(`diorama frame rate low: ${sc.fps} fps`);
  await sleep(4000);
  await shot(sc, "-on");
  await ev(() => document.querySelector(".dio-btn")?.click());
  // poll with short timeouts: if the exit blocks the main thread, sample the JS stack at once
  let off = false;
  for (let i = 0; i < 10 && !off; i++) {
    await sleep(1500);
    try { off = await withTimeout(page.evaluate(() => window.__diorama?.on === false), 6000, "dio off poll"); }
    catch (e) {
      lastHang = { t: Date.now(), ...(await hangStack()) };
      log(`  diorama exit blocked the page; stack [${lastHang.owner}]: ${lastHang.stack.split("\n").slice(0, 3).join(" | ")}`);
      throw new Error(`page unresponsive right after leaving diorama (${e.message})`);
    }
  }
  A.ok(off, "dock button → diorama off", await ev(() => ({ on: window.__diorama?.on, strength: window.__diorama?.strength })).catch(e => e.message));
  await sleep(5000);
  const g0 = await frameNo(); await sleep(5000); const g1 = await frameNo();
  A.ok(g1 > g0, "render loop alive after leaving diorama", { frames: g1 - g0 });
  await shot(sc, "-off");
}, { timeout: 300000, noShot: true });

for (const [name, key, want] of [["tour", "k", "tour"], ["spotter", "j", "spotter"]]) {
  await scenario(`addon-${name}`, async (A, sc) => {
    await ensureAirport();
    A.ok(await ev(() => !!window.__radar.tour), "window.__radar.tour installed");
    A.ok(await ev(k => !!document.querySelector(`.tour-dock-btn[data-tour="${k}"]`), name === "tour" ? "tour" : "spot"), "dock button present");
    await press(key);
    const ok = await waitFor(w => window.__radar.tour?.state?.mode === w, 20000, name, want);
    await sleep(6000);
    const st = await ev(() => window.__radar.tour?.state);
    sc.info = st;
    A.ok(ok && st?.mode === want, `${key.toUpperCase()} → ${want} active`, st);
    await shot(sc, "-active");
    await press("Escape");
    const off = await waitFor(() => !window.__radar.tour?.state?.mode, 10000, "esc");
    A.ok(off, "Esc stops it", await ev(() => window.__radar.tour?.state));
    await ev(() => window.__radar.ctx.camCtl.mode !== "free" && window.__radar.api.camera("free"));
    await sleep(2000);
  }, { timeout: 120000, noShot: true });
}

await scenario("addon-screenshot", async (A, sc) => {
  const n0 = await ev(() => window.__qaDownloads.length);
  await press("p");
  const ok = await waitFor(n => window.__qaDownloads.length > n, 30000, "download", n0);
  const d = await ev(() => window.__qaDownloads.at(-1) || null);
  A.ok(ok, "P → download triggered (a[download].click)", d);
  let file = null;
  for (let i = 0; i < 30 && !file; i++) {
    file = fs.readdirSync(DL).find(f => !f.endsWith(".crdownload") && !f.endsWith(".tmp"));
    if (!file) await sleep(1000);
  }
  const size = file ? fs.statSync(path.join(DL, file)).size : 0;
  A.ok(!!file && size > 10000, "file saved to downloads", { file, size });
}, { timeout: 90000 });

await scenario("modes", async (A, sc) => {
  const seq = [];
  for (let i = 0; i < 3; i++) {
    for (const m of ["live", "sim"]) {
      await ev(mm => window.__radar.api.setMode(mm), m);
      await sleep(3500);
      const st = await ev(() => ({ mode: window.__radar.api.mode, btn: document.querySelector("[data-mode].on")?.dataset.mode, sim: window.__radar.ctx.sim.count, live: window.__radar.ctx.live.count }));
      seq.push(st);
      A.ok(st.mode === m && st.btn === m, `#${i + 1} → ${m.toUpperCase()}`, st);
    }
  }
  const ok = await waitFor(() => window.__radar.ctx.sim.count > 50, 60000, "sim back");
  A.ok(ok, "SIM traffic back after switching", await ev(() => window.__radar.ctx.sim.count));
  sc.info = seq;
}, { timeout: 150000 });

await scenario("render", async (A, sc) => {
  const f1 = await frameNo(), t1 = Date.now();
  await sleep(6000);
  const f2 = await frameNo(), t2 = Date.now();
  const fps = (f2 - f1) / ((t2 - t1) / 1000);
  sc.info = { f1, f2, fps: +fps.toFixed(2), hudFps: await ev(() => document.querySelector("#hud")?.textContent.match(/(\d+)\s*fps/i)?.[1] ?? null) };
  A.ok(f2 > f1, "frame counter advancing", sc.info);
  if (fps < 2) A.warn(`low frame rate: ${fps.toFixed(2)} fps`);
}, { timeout: 60000, always: true });

// ------------------------------------------------------------------ backend
async function backendChecks() {
  const out = [];
  const get = async (p, ms = 60000) => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${BASE}${p}`, { headers: { "accept-encoding": "gzip" }, signal: AbortSignal.timeout(ms) });
      const enc = r.headers.get("content-encoding");
      const txt = await r.text();
      let json = null; try { json = JSON.parse(txt); } catch { /* */ }
      return { path: p, status: r.status, ms: Date.now() - t0, enc, bytes: txt.length, json };
    } catch (e) { return { path: p, status: 0, ms: Date.now() - t0, err: e.message }; }
  };
  const chk = (r, ok, msg, warnOnly) => out.push({ path: r.path, status: r.status, ms: r.ms, ok: !!ok, warnOnly: !!warnOnly && !ok, msg, enc: r.enc || undefined, bytes: r.bytes, err: r.err || r.json?.error || undefined });
  let r = await get("/api/health");
  chk(r, r.status === 200 && r.json?.type === "status", "health → status payload");
  r = await get("/api/flights");
  chk(r, r.status === 200 && r.json && "now" in r.json, "flights snapshot");
  r = await get("/api/airport/EGLL/layout");
  chk(r, r.status === 400, "layout without bbox → 400");
  const [lay, met, owm, area] = await Promise.all([
    get("/api/airport/EGLL/layout?bbox=51.445,-0.505,51.488,-0.405", 150000),
    get("/api/metar/EGLL", 30000),
    get("/api/weather/owm?lat=51.47&lon=-0.45", 30000),
    get("/api/airport/KSFO/area?bbox=37.585,-122.415,37.655,-122.335", 240000),
  ]);
  chk(lay, lay.status === 200 && lay.json && typeof lay.json === "object" && Object.keys(lay.json).length > 0, `EGLL layout (${lay.json ? Object.keys(lay.json).slice(0, 8).join(",") : "-"})`);
  chk(met, met.status === 200 && (met.json === null || typeof met.json?.raw === "string"), `METAR EGLL (${met.json?.raw ? met.json.raw.slice(0, 40) : JSON.stringify(met.json)?.slice(0, 60)})`, met.status === 502);
  chk(owm, owm.status === 200 && owm.json && !owm.json.error, `OWM weather (${owm.json ? Object.keys(owm.json).slice(0, 6).join(",") : "-"})`, owm.status !== 200);
  chk(area, area.status === 200 && area.json && !area.json.error, `KSFO area JSON (${area.json ? Object.keys(area.json).slice(0, 8).join(",") : "-"})`);
  chk(area, area.status === 200 && (area.bytes < 32768 || area.enc === "gzip"), `KSFO area gzip (content-encoding=${area.enc}, ${area.bytes} bytes)`);
  return out;
}

await scenario("backend", async (A, sc) => {
  const res = await backendP;
  if (res.fatal) { A.ok(false, `backend checks crashed: ${res.fatal}`); return; }
  sc.info = res;
  for (const c of res) {
    if (c.warnOnly) A.warn(`${c.path}: ${c.msg} → HTTP ${c.status} ${c.err || ""}`.trim());
    else A.ok(c.ok, `${c.path} — ${c.msg}`, { status: c.status, ms: c.ms, enc: c.enc, bytes: c.bytes, err: c.err });
  }
}, { timeout: 300000, noShot: true });

await finish();
process.exit(report.scenarios.some(s => s.status === "fail") ? 1 : 0);

// ------------------------------------------------------------------ output
async function finish() {
  report.finishedAt = new Date().toISOString();
  report.totalMs = Date.now() - T0;
  if (server) { report.serverStderr = server.stderr.join("").split("\n").filter(Boolean).slice(-30); await server.stop(); }
  try { await withTimeout(browser.close(), 15000, "browser.close"); } catch { browser.process()?.kill(); }
  const extKnown = report.external.filter(e => e.known).length;
  report.summary = {
    pass: report.scenarios.filter(s => s.status === "pass").length,
    warn: report.scenarios.filter(s => s.status === "warn").length,
    fail: report.scenarios.filter(s => s.status === "fail").length,
    skip: report.scenarios.filter(s => s.status === "skip").length,
    external: { known: extKnown, other: report.external.length - extKnown },
  };
  fs.writeFileSync(path.join(QA, "report.json"), JSON.stringify(report, null, 2));
  const pad = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(`\n${pad("scenario", 20)} ${pad("result", 6)} ${pad("time", 7)} details`);
  console.log("-".repeat(100));
  for (const s of report.scenarios) {
    const failed = s.assertions.filter(a => !a.ok).map(a => a.msg);
    const hang = s.hangDiag ? `HANG [${s.hangDiag.owner || "?"}] ${(s.hangDiag.stack.split("\n").find(l => /src\//.test(l)) || s.hangDiag.stack.split("\n")[0]).trim()}` : null;
    const det = [hang, s.exception,...failed, ...s.errors.map(e => `[${e.owner}] ${e.text.split("\n")[0].slice(0, 120)}`), ...(s.status === "warn" ? s.notes : [])].filter(Boolean).join(" | ");
    console.log(`${pad(s.name, 20)} ${pad(s.status.toUpperCase(), 6)} ${pad((s.ms / 1000).toFixed(1) + "s", 7)} ${det.slice(0, 300)}`);
  }
  console.log("-".repeat(100));
  console.log(`renderer: ${report.renderer} | ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.summary.skip} skip | external req issues: ${extKnown} known (NASA), ${report.summary.external.other} other | ${(report.totalMs / 1000).toFixed(0)} s`);
  console.log(`report: ${path.relative(ROOT, path.join(QA, "report.json"))}  shots: ${path.relative(ROOT, SHOTS)}`);
}
