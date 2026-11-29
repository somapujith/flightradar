// Procedural sprites (as data URLs so Cesium's texture atlas de-duplicates them). Every sprite is
// also available as its canvas (xxxCanvas()): Cesium Materials must be given an image object, not
// a URL string - a string image uniform is re-parsed into a Resource on every frame.
const memo = new Map(), canvases = new Map(), drawers = new Map();
function canvasOf(key) {
  let c = canvases.get(key);
  if (!c) {
    const d = drawers.get(key);
    c = document.createElement("canvas");
    c.width = c.height = d.size;
    d.draw(c.getContext("2d"), d.size);
    canvases.set(key, c);
  }
  return c;
}
function make(key, size, draw) {
  if (memo.has(key)) return memo.get(key);
  if (!drawers.has(key)) drawers.set(key, { size, draw });
  const url = canvasOf(key).toDataURL("image/png");
  memo.set(key, url);
  return url;
}
/** register a sprite drawer and return [urlFn, canvasFn] */
function sprite(key, size, draw) {
  drawers.set(key, { size, draw });
  return [() => make(key, size, draw), () => canvasOf(key)];
}

export const [glowTexture, glowCanvas] = sprite("glow", 64, (g, s) => {
  const r = s / 2;
  const grd = g.createRadialGradient(r, r, 0, r, r, r);
  grd.addColorStop(0, "rgba(255,255,255,1)");
  grd.addColorStop(0.1, "rgba(255,255,255,1)");
  grd.addColorStop(0.22, "rgba(255,255,255,0.55)");
  grd.addColorStop(0.45, "rgba(255,255,255,0.16)");
  grd.addColorStop(0.75, "rgba(255,255,255,0.04)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, s, s);
});

/** bright light with diffraction streaks (landing lights, strobes, beacons) */
export const [flareTexture, flareCanvas] = sprite("flare", 128, (g, s) => {
  const r = s / 2;
  const grd = g.createRadialGradient(r, r, 0, r, r, r);
  grd.addColorStop(0, "rgba(255,255,255,1)");
  grd.addColorStop(0.06, "rgba(255,255,255,1)");
  grd.addColorStop(0.16, "rgba(255,255,255,0.45)");
  grd.addColorStop(0.4, "rgba(255,255,255,0.1)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, s, s);
  g.globalCompositeOperation = "lighter";
  for (const [w, a] of [[s, 0.55], [s * 0.55, 0.35]]) {
    const lg = g.createLinearGradient(r - w / 2, 0, r + w / 2, 0);
    lg.addColorStop(0, "rgba(255,255,255,0)");
    lg.addColorStop(0.5, `rgba(255,255,255,${a})`);
    lg.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = lg;
    g.fillRect(r - w / 2, r - 1.2, w, 2.4);
    g.save(); g.translate(r, r); g.rotate(Math.PI / 2); g.translate(-r, -r);
    g.fillRect(r - w * 0.35, r - 1, w * 0.7, 2);
    g.restore();
  }
});

/** soft pool of light on the ground (apron floodlights) */
export const [poolTexture, poolCanvas] = sprite("pool", 128, (g, s) => {
  const r = s / 2;
  const grd = g.createRadialGradient(r, r, 0, r, r, r);
  grd.addColorStop(0, "rgba(255,255,255,0.9)");
  grd.addColorStop(0.35, "rgba(255,255,255,0.45)");
  grd.addColorStop(0.7, "rgba(255,255,255,0.12)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, s, s);
});

export const ringTexture = () => make("ring", 96, (g, s) => {
  const r = s / 2;
  g.strokeStyle = "rgba(255,255,255,0.95)";
  g.lineWidth = 3;
  g.beginPath(); g.arc(r, r, r - 6, 0, Math.PI * 2); g.stroke();
  g.lineWidth = 1.5;
  g.strokeStyle = "rgba(255,255,255,0.45)";
  g.beginPath(); g.arc(r, r, r - 14, 0, Math.PI * 2); g.stroke();
  for (let i = 0; i < 4; i++) {
    const a = i * Math.PI / 2;
    g.beginPath();
    g.moveTo(r + Math.cos(a) * (r - 2), r + Math.sin(a) * (r - 2));
    g.lineTo(r + Math.cos(a) * (r - 12), r + Math.sin(a) * (r - 12));
    g.lineWidth = 3; g.strokeStyle = "rgba(255,255,255,0.95)"; g.stroke();
  }
});

export const airportDot = () => make("apdot", 32, (g, s) => {
  const r = s / 2;
  g.fillStyle = "rgba(255,255,255,0.95)";
  g.strokeStyle = "rgba(10,14,20,0.9)";
  g.lineWidth = 3;
  g.beginPath(); g.arc(r, r, 6, 0, Math.PI * 2); g.fill(); g.stroke();
});

// Top-down aircraft silhouettes, nose up (96 px, art drawn in a 64-unit space scaled 1.25x). White fill so
// the billboard colour tints them; a soft dark halo + crisp dark outline keep them readable on bright
// imagery and on the night globe; a faint centreline highlight gives some volume.
export function aircraftIcon(kind) {
  return make(`ac2:${kind}`, 96, (g) => {
    g.translate(48, 48);
    g.scale(1.25, 1.25);
    g.lineJoin = "round";
    g.fillStyle = "#ffffff";
    g.strokeStyle = "rgba(4,7,12,0.92)";
    g.lineWidth = 2.2;
    const P = pts => { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); };
    const shapes = [];
    const body = (w, top, bot) => shapes.push(() => { g.beginPath(); g.ellipse(0, (top + bot) / 2, w, (bot - top) / 2, 0, 0, Math.PI * 2); });
    const sym = (pts) => shapes.push(() => P([...pts, ...pts.slice().reverse().map(([x, y]) => [-x, y])]));
    switch (kind) {
      case "heavy":
        sym([[0, -6], [3.4, -6], [29, 10], [29, 14], [3.4, 6]]);
        sym([[0, 18], [3, 18], [12, 25], [12, 28], [2, 26]]);
        body(4.2, -29, 30);
        for (const x of [10, 18]) shapes.push(() => { g.beginPath(); g.ellipse(x, 2 + x * 0.45, 2, 3.6, 0, 0, Math.PI * 2); g.ellipse(-x, 2 + x * 0.45, 2, 3.6, 0, 0, Math.PI * 2); });
        break;
      case "wide":
        sym([[0, -5], [3.2, -5], [29, 11], [29, 14.5], [3.2, 6]]);
        sym([[0, 18], [3, 18], [12, 25], [12, 28], [2, 26]]);
        body(3.8, -29, 30);
        shapes.push(() => { g.beginPath(); g.ellipse(12, 5, 2.4, 4, 0, 0, Math.PI * 2); g.ellipse(-12, 5, 2.4, 4, 0, 0, Math.PI * 2); });
        break;
      case "bizjet":
        sym([[0, -1], [2.4, -1], [19, 8], [19, 10.5], [2.4, 7]]);
        sym([[0, 19], [1.5, 19], [10, 24], [10, 26.5], [1.5, 25]]);
        body(2.7, -23, 26);
        shapes.push(() => { g.beginPath(); g.ellipse(4.6, 15, 1.9, 4, 0, 0, Math.PI * 2); g.ellipse(-4.6, 15, 1.9, 4, 0, 0, Math.PI * 2); });
        break;
      case "prop":
        sym([[0, -6], [2.5, -6], [28, -4], [28, 1], [2.5, 1.5]]);
        sym([[0, 19], [2, 19], [10, 21], [10, 24.5], [2, 24.5]]);
        body(3, -26, 27);
        shapes.push(() => { g.beginPath(); g.ellipse(9, -6, 1.8, 5, 0, 0, Math.PI * 2); g.ellipse(-9, -6, 1.8, 5, 0, 0, Math.PI * 2); });
        break;
      case "light":
        sym([[0, -9], [2, -9], [24, -8], [24, -3], [2, -3]]);
        sym([[0, 15], [1.5, 15], [9, 16], [9, 20], [1.5, 20]]);
        body(2.6, -20, 21);
        break;
      case "heli":
        shapes.push(() => { g.beginPath(); g.arc(0, -4, 22, 0, Math.PI * 2); });
        body(5, -16, 6);
        sym([[0, 4], [1.6, 4], [1.2, 26], [6, 26], [6, 29], [0, 29]]);
        break;
      default:
        sym([[0, -5], [2.9, -5], [27, 9], [27, 12.5], [2.9, 5]]);
        sym([[0, 17], [2.5, 17], [11, 23], [11, 26], [2, 24]]);
        body(3.4, -28, 28);
        shapes.push(() => { g.beginPath(); g.ellipse(10, 5, 2.1, 3.6, 0, 0, Math.PI * 2); g.ellipse(-10, 5, 2.1, 3.6, 0, 0, Math.PI * 2); });
    }
    if (kind === "heli") {
      g.save(); g.globalAlpha = 0.35; shapes[0](); g.fill(); g.restore();
      g.lineWidth = 1.2; shapes[0](); g.stroke(); g.lineWidth = 2.6;
      shapes.shift();
    }
    // halo (drop shadow) under everything
    g.save();
    g.shadowColor = "rgba(0,0,0,0.75)"; g.shadowBlur = 7; g.shadowOffsetY = 1.2;
    g.fillStyle = "rgba(0,0,0,0.55)";
    for (const s of shapes) { s(); g.fill(); }
    g.restore();
    for (const s of shapes) { s(); g.stroke(); }
    for (const s of shapes) { s(); g.fill(); }
    // subtle shading: darker trailing edges, lighter spine
    g.save();
    g.globalCompositeOperation = "source-atop";
    const sh = g.createLinearGradient(0, -30, 0, 30);
    sh.addColorStop(0, "rgba(255,255,255,0)"); sh.addColorStop(1, "rgba(0,0,0,0.16)");
    g.fillStyle = sh; g.fillRect(-40, -40, 80, 80);
    g.restore();
  });
}

/** Label leader line: 16x14 px diagonal from the aircraft (bottom-left) to the label corner (top-right). */
export const leaderTexture = () => make("leader", 16, (g) => {
  g.strokeStyle = "rgba(255,255,255,1)";
  g.lineWidth = 1.4;
  g.lineCap = "round";
  g.beginPath(); g.moveTo(1.5, 15); g.lineTo(15, 2.5); g.stroke();
  g.fillStyle = "#fff"; g.beginPath(); g.arc(2, 14.2, 1.6, 0, Math.PI * 2); g.fill();
});
