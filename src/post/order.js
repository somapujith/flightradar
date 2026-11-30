// Keeps scene.postProcessStages in a stable order while stages come and go at runtime:
//   1. other scene stylisation stages (e.g. "illustrate" ink) - drawn on the geometry first
//   2. "aero-<order>-<name>" stages by order: 10 clouds, 12 TAA, 15 glint, 20 heat haze, 30 sun
//      shafts, 40 DOF / 45 motion blur, 50 grade (camera / lens effects last)
//   3. the diorama's own stages ("diorama_*": cloud deck, tilt-shift) - a finished look of its own
// Relative order inside a group is preserved. Checked on every add() and every 16 frames.
const AERO = /^aero-(\d+)/;

function rank(s) {
  const n = (s && s.name) || "";
  const m = AERO.exec(n);
  if (m) return 1000 + Number(m[1]);
  if (/^diorama/.test(n)) return 5000;
  return 0;
}

export function installOrder(scene) {
  const col = scene.postProcessStages;
  let moves = 0, warned = false, t0 = performance.now();
  function reorder() {
    try {
      void col.length; // compacts slots left by remove()
      const arr = col._stages;
      if (!Array.isArray(arr) || arr.length < 2) return false;
      let ok = true; // fast path (no allocation): ranks already non-decreasing
      for (let i = 1; i < arr.length && ok; i++) ok = rank(arr[i - 1]) <= rank(arr[i]);
      if (ok) return false;
      const sorted = arr.map((s, i) => ({ s, i, r: rank(s) })).sort((a, b) => a.r - b.r || a.i - b.i);
      let changed = false;
      for (let i = 0; i < arr.length; i++) if (arr[i] !== sorted[i].s) { changed = true; break; }
      if (!changed) return false;
      for (let i = 0; i < sorted.length; i++) { arr[i] = sorted[i].s; if (arr[i]) arr[i]._index = i; }
      col._textureCacheDirty = true;
      // someone else keeps moving stages back: say so once instead of fighting silently
      const now = performance.now();
      if (now - t0 > 10000) { t0 = now; moves = 0; }
      if (++moves > 20 && !warned) { warned = true; console.warn("[post] post-process stage order keeps being changed by another module:", arr.map(s => s?.name)); }
      return true;
    } catch { return false; } // private layout changed: order stays as added
  }
  const add = col.add;
  if (!col.__aeroOrder) {
    col.add = function (stage) { const r = add.call(this, stage); reorder(); return r; };
    col.__aeroOrder = true;
  }
  let n = 0;
  scene.preRender.addEventListener(() => { if ((++n & 15) === 0) reorder(); });
  reorder();
  return { reorder, names: () => { void col.length; return col._stages.map(s => s?.name); } };
}
