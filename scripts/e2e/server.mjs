// Build + launch helpers for the e2e suite.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const isWin = process.platform === "win32";

export function run(cmd, args, { cwd, log, env } = {}) {
  return new Promise((ok, fail) => {
    const out = log ? fs.createWriteStream(log) : null;
    // Windows needs a shell for npx(.cmd); pass one pre-quoted command line (no DEP0190 warning)
    const q = a => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
    const p = isWin
      ? spawn([cmd, ...args].map(q).join(" "), { cwd, env: { ...process.env, ...env }, shell: true, windowsHide: true })
      : spawn(cmd, args, { cwd, env: { ...process.env, ...env }, windowsHide: true });
    p.stdout.on("data", d => out?.write(d));
    p.stderr.on("data", d => out?.write(d));
    p.on("error", fail);
    p.on("close", code => { out?.end(); code === 0 ? ok() : fail(new Error(`${cmd} ${args.join(" ")} exited ${code}${log ? ` (see ${log})` : ""}`)); });
  });
}

/** vite build into outDir with source maps (for stack symbolication). */
export async function build(root, outDir, log) {
  const t0 = Date.now();
  await run("npx", ["vite", "build", "--outDir", outDir, "--emptyOutDir", "--sourcemap"], { cwd: root, log });
  return Date.now() - t0;
}

export async function waitHttp(url, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); if (r.ok) return true; last = `HTTP ${r.status}`; }
    catch (e) { last = e.message; }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`server not reachable at ${url}: ${last}`);
}

/** Start `node server/index.js` on port, serving distDir. Returns { proc, stop, log }. */
export async function startServer(root, { port, distDir, live, log }) {
  const out = fs.createWriteStream(log);
  const env = {
    ...process.env, PORT: String(port), HOST: "127.0.0.1", DIST_DIR: path.resolve(distDir),
    ...(live ? {} : { FR24_ENABLED: "false", ADSB_ENABLED: "false" }),
  };
  const proc = spawn(process.execPath, ["server/index.js"], { cwd: root, env, windowsHide: true });
  const stderr = [];
  proc.stdout.on("data", d => out.write(d));
  proc.stderr.on("data", d => { out.write(d); stderr.push(String(d)); });
  let exited = null;
  proc.on("exit", code => { exited = code; });
  await waitHttp(`http://127.0.0.1:${port}/api/health`, 60000).catch(e => {
    throw new Error(`${e.message}${exited != null ? ` (server exited ${exited}: ${stderr.join("").slice(-800)})` : ""}`);
  });
  return {
    proc, stderr,
    get exited() { return exited; },
    stop: () => new Promise(r => { if (exited != null) return r(); proc.once("exit", r); proc.kill(); setTimeout(r, 3000); }),
  };
}
