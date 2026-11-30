// Cesium reuses its per-pass command arrays (View.frustumCommandsList[i].commands[pass]) from frame
// to frame and only resets their counts, so the DrawCommands of primitives removed from the scene
// stay referenced (command -> owner primitive -> appearance / uniform closures -> whatever those
// capture) until a later frame happens to overwrite the same slots. After a big teardown (an airport
// scene, the diorama's buildings, a city-life world) that can pin tens of MB for minutes when the
// camera moves somewhere with fewer draw commands (e.g. back to the globe).
// dropStaleCommands(scene) trims those arrays to the counts actually used, once, right after the next
// rendered frame (by then the removed primitives no longer submit commands). Only slots Cesium no
// longer reads are dropped; the next frame refills the arrays from index 0 as usual.

const pending = new WeakSet();

export function dropStaleCommands(scene) {
  if (!scene?.postRender || pending.has(scene)) return;
  pending.add(scene);
  const off = scene.postRender.addEventListener(() => {
    off();
    pending.delete(scene);
    try { trim(scene); } catch { /* Cesium internals changed: harmless, memory is reclaimed later anyway */ }
  });
}

function trim(scene) {
  const views = new Set([scene._defaultView, scene._view, scene._picking?._pickOffscreenView].filter(Boolean));
  for (const v of views) {
    for (const fc of v.frustumCommandsList || []) {
      const { commands, indices } = fc;
      if (!commands || !indices) continue;
      for (let p = 0; p < commands.length; p++) {
        const a = commands[p], n = indices[p];
        if (Array.isArray(a) && Number.isInteger(n) && a.length > n) a.length = n;
      }
    }
  }
}
