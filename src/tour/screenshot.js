// PNG screenshot of the 3D view with a subtle watermark (and the letterbox when it is shown).

/** Renders a fresh frame and copies it (preserveDrawingBuffer is off) into a 2D canvas. */
export function captureCanvas(viewer, opts = {}) {
  viewer.render();
  const src = viewer.scene.canvas;
  const W = src.width, H = src.height;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  g.drawImage(src, 0, 0); // same task as render(): the drawing buffer is still valid
  const k = Math.max(0.6, W / 1600);
  let bottom = H;
  if (opts.letterbox) {
    const bh = Math.round(H * 0.105);
    g.fillStyle = "#000";
    g.fillRect(0, 0, W, bh); g.fillRect(0, H - bh, W, bh);
    bottom = H;
  }
  // watermark (bottom right)
  const pad = Math.round(22 * k);
  g.save();
  g.textAlign = "right"; g.textBaseline = "alphabetic";
  g.shadowColor = "rgba(0,0,0,0.65)"; g.shadowBlur = 6 * k;
  const y1 = bottom - pad - (opts.line ? Math.round(15 * k) : 0);
  g.font = `800 ${Math.round(15 * k)}px Inter, "Segoe UI", system-ui, sans-serif`;
  const brand = "AEROSCOPE", tail = " 3D";
  g.fillStyle = "rgba(94,231,255,0.85)";
  g.fillText(tail, W - pad, y1);
  const tw = g.measureText(tail).width;
  g.fillStyle = "rgba(255,255,255,0.8)";
  drawSpaced(g, brand, W - pad - tw, y1, 2.6 * k);
  if (opts.line) {
    g.font = `600 ${Math.round(10.5 * k)}px "JetBrains Mono", Consolas, monospace`;
    g.fillStyle = "rgba(232,238,247,0.62)";
    g.fillText(opts.line, W - pad, bottom - pad + Math.round(2 * k));
  }
  g.restore();
  return c;
}

function drawSpaced(g, text, right, y, sp) {
  let x = right;
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i];
    g.fillText(ch, x, y);
    x -= g.measureText(ch).width + sp;
  }
}

export function saveScreenshot(viewer, opts = {}) {
  return new Promise((resolve, reject) => {
    let c;
    try { c = captureCanvas(viewer, opts); } catch (e) { reject(e); return; }
    c.toBlob(blob => {
      if (!blob) { reject(new Error("toBlob failed")); return; }
      if (opts.download !== false) {
        const d = new Date();
        const p = n => String(n).padStart(2, "0");
        const name = `aeroscope-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
      resolve(blob);
    }, "image/png");
  });
}
