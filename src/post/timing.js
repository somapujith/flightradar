// Developer tool (no UI): GPU time per post-process stage and per frame via
// EXT_disjoint_timer_query_webgl2. window.__post.profile({ ms: 4000, mode: "stages" | "frame" })
// resolves to { stage: medianMs } (or { frame: medianMs }) plus `min` (per-stage minimum over the
// frames: the uncontended cost when other GPU work time-slices in), fps and the frame count.

export function profile(viewer, groups, { ms = 4000, mode = "stages" } = {}) {
  const scene = viewer.scene, gl = scene.context._gl;
  const ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  if (!ext) return Promise.resolve({ error: "no timer query extension" });
  const pending = []; // { q, name, frame }
  const per = new Map(); // name -> Map(frame -> ms)
  let active = null, frame = 0;
  const begin = name => { if (active) return false; const q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); active = { q, name, frame }; return true; };
  const end = () => { if (!active) return; gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(active); active = null; };
  const poll = () => {
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) continue;
      if (!disjoint) {
        const v = gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6;
        if (!per.has(p.name)) per.set(p.name, new Map());
        const m = per.get(p.name);
        m.set(p.frame, (m.get(p.frame) || 0) + v);
      }
      gl.deleteQuery(p.q);
      pending.splice(i, 1);
    }
  };
  const restore = [];
  if (mode === "stages") {
    // wrap every leaf stage of each group; groups run one after another, never nested
    for (const [name, stage] of Object.entries(groups)) {
      if (!stage) continue;
      const leaves = [];
      (function walk(s) { if (s.length !== undefined) for (let i = 0; i < s.length; i++) walk(s.get(i)); else leaves.push(s); })(stage);
      for (const leaf of leaves) {
        const ex = leaf.execute, own = Object.prototype.hasOwnProperty.call(leaf, "execute");
        leaf.execute = function (...args) {
          const mine = begin(name);
          try { return ex.apply(this, args); } finally { if (mine) end(); }
        };
        restore.push(() => { if (own) leaf.execute = ex; else delete leaf.execute; });
      }
    }
  }
  const offPre = scene.preRender.addEventListener(() => { if (mode === "frame") begin("frame"); });
  const offPost = scene.postRender.addEventListener(() => { if (mode === "frame") end(); frame++; poll(); });
  const t0 = performance.now(), f0 = scene.frameState.frameNumber;
  return new Promise(resolve => {
    setTimeout(() => {
      offPre(); offPost();
      for (const r of restore) r();
      const t1 = performance.now(), f1 = scene.frameState.frameNumber;
      setTimeout(() => {
        poll();
        const out = {}, min = {};
        for (const [k, m] of per) {
          const v = [...m.values()].sort((a, b) => a - b);
          out[k] = +v[v.length >> 1].toFixed(3);
          min[k] = +v[0].toFixed(3);
        }
        out.min = min;
        out.fps = +((f1 - f0) / ((t1 - t0) / 1000)).toFixed(1);
        out.frames = frame;
        resolve(out);
      }, 300);
    }, ms);
  });
}
