// Stack symbolication for the e2e suite: maps bundle URLs (http://host/assets/x.js:L:C) back to
// src/... using the .map files the server serves next to each bundle (build with --sourcemap).
let SMC = null;
try { ({ SourceMapConsumer: SMC } = await import("source-map-js")); } catch { /* raw stacks only */ }

const maps = new Map(); // bundle url -> Promise<consumer|null>

function consumerFor(url) {
  if (!SMC) return Promise.resolve(null);
  if (!maps.has(url)) {
    maps.set(url, fetch(`${url}.map`, { signal: AbortSignal.timeout(20000) })
      .then(r => (r.ok ? r.json() : null))
      .then(j => (j ? new SMC(j) : null))
      .catch(() => null));
  }
  return maps.get(url);
}

const norm = src => {
  if (!src) return src;
  const s = src.replace(/\\/g, "/");
  const i = s.lastIndexOf("/src/");
  if (i >= 0) return s.slice(i + 1);
  const n = s.indexOf("node_modules/");
  return n >= 0 ? s.slice(n) : s;
};

/** line 1-based, col 1-based (Error.stack convention) */
export async function mapPos(url, line, col) {
  const c = await consumerFor(url);
  if (!c) return null;
  const p = c.originalPositionFor({ line, column: Math.max(0, col - 1) });
  return p?.source ? { src: norm(p.source), line: p.line, col: (p.column ?? 0) + 1, name: p.name || "" } : null;
}

const RE = /(https?:\/\/[^\s()'"]+?\.m?js)(?:\?[^\s:()]*)?:(\d+):(\d+)/g;

/** Rewrite every bundle position in a text (stack trace) to its source position. */
export async function symbolicate(text) {
  if (!text) return { text, owner: null, frames: [] };
  const hits = [...text.matchAll(RE)];
  const frames = [];
  let out = text;
  for (const m of hits) {
    const p = await mapPos(m[1], +m[2], +m[3]);
    if (!p) continue;
    frames.push(p);
    out = out.replace(m[0], `${p.src}:${p.line}:${p.col}`);
  }
  return { text: out, owner: ownerOf(frames.map(f => f.src)), frames };
}

/** First app frame -> owning folder (src/<folder> or src/main.js). */
export function ownerOf(srcs) {
  for (const s of srcs) {
    if (!s || !s.startsWith("src/")) continue;
    const parts = s.split("/");
    return parts.length > 2 ? `src/${parts[1]}` : s;
  }
  return null;
}

/** Owner from a log prefix like "[groundfx] ..." when no stack is available. */
export function ownerFromText(t) {
  const m = /^\s*\[(\w+)\]/.exec(t || "");
  if (!m) return null;
  const k = m[1].toLowerCase();
  const alias = { radar: "src/main.js", addons: "src/addons.js", radarscope: "src/radarscope", scope: "src/radarscope" };
  return alias[k] || `src/${k}`;
}
