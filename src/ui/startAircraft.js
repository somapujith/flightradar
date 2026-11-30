/**
 * A self-contained, asset-free aircraft for the preflight screen.
 *
 * Plain WebGL2, no 3D engine on the startup path (this used to pull in all of three.js: ~110 kB
 * brotli competing with the globe bundle, plus a slow physical-shader compile). The parts are built
 * once with the same generators three.js uses (lathe, beveled extrude, box, circle, torus, cone,
 * sphere), placed in the aircraft's frame and merged into one batch per material; a frame only
 * uploads the aircraft's rotation. The fragment shader is three.js' MeshPhysicalMaterial path for
 * this scene (GGX specular + clearcoat, hemisphere + two directional lights, ACES filmic tone
 * mapping, sRGB output), so it looks the same as before.
 */
export function mountStartupAircraft(container) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const hover = window.matchMedia("(hover: hover) and (pointer: fine)");
  let gl = null, gpu = null, observer, raf = 0, disposed = false, departing = false;
  let heading = 0, bank = 0, pitch = 0, last = 0, bob = 0;
  let targetHeading = -0.13, targetBank = 0, targetPitch = 0;
  let cruiseHeading = targetHeading;
  const cam = { left: -5.1, right: 5.1, top: 3.8, bottom: -3.8 };

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    observer?.disconnect();
    container.removeEventListener("pointermove", move);
    container.removeEventListener("pointerleave", leave);
    container.removeEventListener("click", turn);
    document.removeEventListener("visibilitychange", visibility);
    motion.removeEventListener("change", motionChange);
    canvas.removeEventListener("webglcontextlost", contextLost);
    if (gl && gpu && !gl.isContextLost()) {
      for (const b of gpu.batches) { gl.deleteVertexArray(b.vao); b.buffers.forEach(x => gl.deleteBuffer(x)); }
      gl.deleteProgram(gpu.program);
    }
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    gl = gpu = null;
    canvas.remove();
    container.classList.remove("has-aircraft");
  }

  function render(now = performance.now()) {
    raf = 0;
    if (disposed || document.hidden) return;
    if (!container.isConnected) { dispose(); return; }
    if (!gl || gl.isContextLost()) return;
    const dt = Math.min(0.06, Math.max(0, (now - (last || now)) / 1000));
    last = now;
    const ease = motion.matches ? 1 : 1 - Math.exp(-dt * 7);
    heading += (targetHeading - heading) * ease;
    bank += (targetBank - bank) * ease;
    pitch += (targetPitch - pitch) * ease;
    bob = motion.matches || departing ? 0 : Math.sin(now * 0.0014) * 0.065;
    draw(gl, gpu, canvas, cam, compose([0, bob, 0], [pitch, heading, bank], ONE));
    container.classList.add("has-aircraft");
    if (!motion.matches) raf = requestAnimationFrame(render);
  }

  function requestRender() {
    if (!disposed && !document.hidden && !raf) raf = requestAnimationFrame(render);
  }

  function resize() {
    const width = Math.max(1, container.clientWidth || 320);
    const height = Math.max(1, container.clientHeight || 240);
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    const aspect = width / height;
    const halfHeight = Math.max(3.55, 4.8 / aspect);
    cam.left = -halfHeight * aspect;
    cam.right = halfHeight * aspect;
    cam.top = halfHeight;
    cam.bottom = -halfHeight;
    requestRender();
  }

  function move(event) {
    if (departing || !hover.matches || motion.matches) return;
    const bounds = container.getBoundingClientRect();
    targetBank = -((event.clientX - bounds.left) / Math.max(1, bounds.width) - 0.5) * 0.2;
    targetPitch = ((event.clientY - bounds.top) / Math.max(1, bounds.height) - 0.5) * 0.13;
    requestRender();
  }

  function leave() { if (departing) return; targetBank = targetPitch = 0; requestRender(); }
  function turn() { if (departing) return; targetHeading += Math.PI / 3; requestRender(); }
  function depart() {
    if (disposed || departing) return;
    departing = true;
    cruiseHeading = targetHeading;
    if (!motion.matches) {
      targetHeading += 0.12;
      targetBank = -0.17;
      targetPitch = -0.055;
    }
    requestRender();
  }
  function cancelDeparture() {
    if (disposed || !departing) return;
    departing = false;
    targetHeading = cruiseHeading;
    targetBank = targetPitch = 0;
    requestRender();
  }
  function visibility() {
    cancelAnimationFrame(raf); raf = 0; last = 0;
    if (!document.hidden) requestRender();
  }
  function motionChange() {
    cancelAnimationFrame(raf); raf = 0; last = 0;
    if (motion.matches) {
      bank = pitch = targetBank = targetPitch = 0;
      if (departing) heading = targetHeading = cruiseHeading;
    }
    requestRender();
  }
  // GPU reset / context eviction: show the static illustration again instead of an empty canvas
  function contextLost(event) {
    event.preventDefault();
    cancelAnimationFrame(raf); raf = 0;
    container.classList.remove("has-aircraft");
  }

  try {
    gl = canvas.getContext("webgl2", { alpha: true, antialias: true, depth: true, stencil: false, premultipliedAlpha: true, powerPreference: "low-power" });
    if (!gl) throw new Error("WebGL2 unavailable");
    gpu = upload(gl, buildAircraft());
    canvas.addEventListener("webglcontextlost", contextLost);
    heading = targetHeading;
    container.appendChild(canvas);
    container.addEventListener("pointermove", move);
    container.addEventListener("pointerleave", leave);
    container.addEventListener("click", turn);
    document.addEventListener("visibilitychange", visibility);
    motion.addEventListener("change", motionChange);
    observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    // A synchronous first draw lets the caller retain its fallback on GPU failure.
    cancelAnimationFrame(raf); raf = 0;
    render();
    if (gl.getError() !== gl.NO_ERROR) throw new Error("WebGL draw failed");
    dispose.depart = depart;
    dispose.cancelDeparture = cancelDeparture;
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

// ------------------------------------------------------------------ scene description
const PI = Math.PI;
const ONE = [1, 1, 1];
// colour (sRGB hex), metalness, roughness, clearcoat (clearcoat roughness 0), double-sided
const MATERIALS = {
  pearl: [0xe7eef4, 0.22, 0.28, 0.7],
  wing: [0xc6d3de, 0.3, 0.34, 0],
  cyan: [0x39bfd9, 0.25, 0.3, 0.6],
  glass: [0x132d40, 0.45, 0.18, 1, true],
  titanium: [0x9faebd, 0.75, 0.27, 0],
  dark: [0x101c29, 0.2, 0.65, 0],
};
// orthographic camera at (9, 8, 12) looking at (0, 0.05, 0); world-fixed lights
const EYE = [9, 8, 12], TARGET = [0, 0.05, 0], NEAR = 0.1, FAR = 80, EXPOSURE = 1.12;
const HEMI = { sky: 0xeaf4ff, ground: 0x1a2737, intensity: 2.5 };
const LIGHTS = [{ color: 0xfff7ea, intensity: 3.7, pos: [-4, 8, 7] }, { color: 0x9adfff, intensity: 2, pos: [7, 3, -5] }];

function buildAircraft() {
  const parts = [];
  const add = (geo, mat, m) => parts.push({ geo, mat, m });
  const at = (parent, p = [0, 0, 0], r = [0, 0, 0], s = ONE) => mul(parent, compose(p, r, s));
  const root = compose([0, 0, 0], [0, 0, 0], ONE);
  const flat = [PI / 2, 0, 0]; // lathes and aerofoils are built along Y and laid flat

  add(lathe([[0, -3.35], [0.12, -3.18], [0.26, -2.65], [0.38, -1.9], [0.44, -0.8], [0.45, 1.65], [0.42, 2.2], [0.34, 2.78], [0.22, 3.22], [0.08, 3.48], [0, 3.53]], 48), "pearl", at(root, undefined, flat));
  for (const side of [-1, 1]) {
    const assembly = at(root, undefined, undefined, [side, 1, 1]);
    add(extrude([[0.31, 0.83], [3.45, -1.45], [3.53, -1.89], [2.98, -1.86], [0.31, -0.77]]), "wing", at(assembly, [0, -0.1, 0], flat));
    add(box(0.045, 0.42, 0.29), "cyan", at(assembly, [3.46, 0.08, -1.67], [0, -0.13, -0.24]));
    add(extrude([[0.15, -2.04], [1.45, -2.8], [1.52, -3.08], [0.14, -2.81]]), "wing", at(assembly, [0, 0.18, 0], flat));
    const engine = at(assembly, [1.18, -0.49, -0.01]);
    add(lathe([[0.17, -0.62], [0.25, -0.36], [0.3, 0.25], [0.29, 0.48], [0.25, 0.54]], 48), "pearl", at(engine, undefined, flat));
    add(circle(0.249, 32), "dark", at(engine, [0, 0, 0.535]));
    add(torus(0.263, 0.025, 8, 40), "titanium", at(engine, [0, 0, 0.52]));
    add(cone(0.075, 0.17, 20), "titanium", at(engine, [0, 0, 0.58], flat));
    for (let i = 0; i < 11; i++) {
      const angle = i / 11 * PI * 2;
      add(box(0.025, 0.16, 0.012), "titanium", at(engine, [Math.sin(angle) * 0.15, Math.cos(angle) * 0.15, 0.545], [0, 0, -angle + 0.28]));
    }
    add(box(0.1, 0.32, 0.5), "wing", at(assembly, [1.18, -0.26, -0.15]));
    const windowGeo = sphere(1, 8, 6);
    for (let i = 0; i < 17; i++) add(windowGeo, "glass", at(assembly, [0.442, 0.12, 1.94 - i * 0.225], undefined, [0.018, 0.055, 0.064]));
  }
  // The fin uses the same beveled construction, turned into the centre plane.
  add(extrude([[2.03, 0.2], [2.72, 1.65], [3.12, 1.67], [3.05, 0.14]]), "cyan", at(root, [-0.025, 0, 0], [0, PI / 2, 0]));
  add(flatShaded([-0.25, 0.285, 2.92, 0.25, 0.285, 2.92, 0.31, 0.35, 2.55, -0.25, 0.285, 2.92, 0.31, 0.35, 2.55, -0.31, 0.35, 2.55]), "glass", root);
  add(box(0.025, 0.013, 0.39), "pearl", at(root, [0, 0.325, 2.735], [0.17, 0, 0]));

  // merge into one batch per material, in the aircraft's frame (mirrored parts: reversed winding)
  const batches = new Map();
  for (const { geo, mat, m } of parts) {
    let b = batches.get(mat);
    if (!b) batches.set(mat, (b = { mat, p: [], n: [], i: [] }));
    const base = b.p.length / 3, nm = normalMatrix(m), flip = det3(m) < 0;
    for (let k = 0; k < geo.p.length; k += 3) {
      const x = geo.p[k], y = geo.p[k + 1], z = geo.p[k + 2];
      b.p.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
      const u = geo.n[k], v = geo.n[k + 1], w = geo.n[k + 2];
      const nx = nm[0] * u + nm[3] * v + nm[6] * w, ny = nm[1] * u + nm[4] * v + nm[7] * w, nz = nm[2] * u + nm[5] * v + nm[8] * w;
      const l = Math.hypot(nx, ny, nz) || 1;
      b.n.push(nx / l, ny / l, nz / l);
    }
    const idx = geo.i || Array.from({ length: geo.p.length / 3 }, (_, k) => k);
    for (let k = 0; k < idx.length; k += 3) {
      if (flip) b.i.push(base + idx[k], base + idx[k + 2], base + idx[k + 1]);
      else b.i.push(base + idx[k], base + idx[k + 1], base + idx[k + 2]);
    }
  }
  return [...batches.values()];
}

// ------------------------------------------------------------------ geometry (three.js r181 generators)
/** LatheGeometry(points as (radius, y), segments) incl. its profile normals */
function lathe(points, segments) {
  const p = [], n = [], i = [], init = [];
  let prev = [0, 0];
  for (let j = 0; j < points.length; j++) {
    if (j === points.length - 1) { init.push(prev[0], prev[1]); break; }
    const dx = points[j + 1][0] - points[j][0], dy = points[j + 1][1] - points[j][1];
    let nx = dy, ny = -dx;
    const cur = [nx, ny];
    if (j > 0) { nx += prev[0]; ny += prev[1]; }
    const l = Math.hypot(nx, ny) || 1;
    init.push(nx / l, ny / l);
    prev = cur;
  }
  for (let s = 0; s <= segments; s++) {
    const phi = s / segments * PI * 2, sin = Math.sin(phi), cos = Math.cos(phi);
    for (let j = 0; j < points.length; j++) {
      p.push(points[j][0] * sin, points[j][1], points[j][0] * cos);
      n.push(init[2 * j] * sin, init[2 * j + 1], init[2 * j] * cos);
    }
  }
  const L = points.length;
  for (let s = 0; s < segments; s++) {
    for (let j = 0; j < L - 1; j++) {
      const a = j + s * L, b = a + L, c = a + L + 1, d = a + 1;
      i.push(a, b, d, c, d, b);
    }
  }
  return { p, n, i };
}

/** ExtrudeGeometry({ depth, bevelEnabled, bevelSize: 0.025, bevelThickness: 0.02, bevelSegments: 2, steps: 1 }) of a closed polygon */
function extrude(shape, depth = 0.045, bevelSize = 0.025, bevelThickness = 0.02, bevelSegments = 2) {
  let pts = shape.map(([x, y]) => [x, y]);
  let area = 0;
  for (let a = pts.length - 1, b = 0; b < pts.length; a = b++) area += pts[a][0] * pts[b][1] - pts[b][0] * pts[a][1];
  if (area > 0) pts = pts.reverse(); // three.js walks the contour clockwise
  const len = pts.length;
  const move = pts.map((pt, k) => bevelVec(pt, pts[(k + len - 1) % len], pts[(k + 1) % len]));
  const layer = [];
  const ring = (bs, z) => { for (let k = 0; k < len; k++) layer.push(pts[k][0] + move[k][0] * bs, pts[k][1] + move[k][1] * bs, z); };
  for (let b = 0; b < bevelSegments; b++) {
    const t = b / bevelSegments;
    ring(bevelSize * Math.sin(t * PI / 2), -bevelThickness * Math.cos(t * PI / 2));
  }
  ring(bevelSize, 0);
  ring(bevelSize, depth);
  for (let b = bevelSegments - 1; b >= 0; b--) {
    const t = b / bevelSegments;
    ring(bevelSize * Math.sin(t * PI / 2), depth + bevelThickness * Math.cos(t * PI / 2));
  }
  const tris = triangulate(pts); // counter-clockwise (+z) triangles
  const out = [];
  const vtx = k => out.push(layer[k * 3], layer[k * 3 + 1], layer[k * 3 + 2]);
  const layers = 1 + bevelSegments * 2;
  for (const [a, b, c] of tris) { vtx(c); vtx(b); vtx(a); } // bottom lid (faces -z)
  for (const [a, b, c] of tris) { vtx(a + len * layers); vtx(b + len * layers); vtx(c + len * layers); } // top lid
  for (let k = len - 1; k >= 0; k--) {
    const j = k, m = k - 1 < 0 ? len - 1 : k - 1;
    for (let s = 0; s < layers; s++) {
      const a = j + len * s, b = m + len * s, c = m + len * (s + 1), d = j + len * (s + 1);
      vtx(a); vtx(b); vtx(d); vtx(b); vtx(c); vtx(d);
    }
  }
  return flatShaded(out);
}

/** three.js ExtrudeGeometry getBevelVec: shift of a contour point by one unit to its outside */
function bevelVec(pt, prev, next) {
  const vpx = pt[0] - prev[0], vpy = pt[1] - prev[1], vnx = next[0] - pt[0], vny = next[1] - pt[1];
  const vpl2 = vpx * vpx + vpy * vpy;
  let tx, ty, shrink;
  const col = vpx * vny - vpy * vnx;
  if (Math.abs(col) > Number.EPSILON) {
    const vpl = Math.sqrt(vpl2), vnl = Math.sqrt(vnx * vnx + vny * vny);
    const psx = prev[0] - vpy / vpl, psy = prev[1] + vpx / vpl;
    const nsx = next[0] - vny / vnl, nsy = next[1] + vnx / vnl;
    const sf = ((nsx - psx) * vny - (nsy - psy) * vnx) / (vpx * vny - vpy * vnx);
    tx = psx + vpx * sf - pt[0];
    ty = psy + vpy * sf - pt[1];
    const tl2 = tx * tx + ty * ty;
    if (tl2 <= 2) return [tx, ty];
    shrink = Math.sqrt(tl2 / 2);
  } else {
    const same = vpx > Number.EPSILON ? vnx > Number.EPSILON : vpx < -Number.EPSILON ? vnx < -Number.EPSILON : Math.sign(vpy) === Math.sign(vny);
    if (same) { tx = -vpy; ty = vpx; shrink = Math.sqrt(vpl2); } else { tx = vpx; ty = vpy; shrink = Math.sqrt(vpl2 / 2); }
  }
  return [tx / shrink, ty / shrink];
}

/** ear clipping of a simple polygon; returns counter-clockwise index triangles */
function triangulate(pts) {
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  let area = 0;
  for (let a = pts.length - 1, b = 0; b < pts.length; a = b++) area += pts[a][0] * pts[b][1] - pts[b][0] * pts[a][1];
  const idx = pts.map((_, k) => k);
  if (area < 0) idx.reverse();
  const tris = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < 1000) {
    for (let k = 0; k < idx.length; k++) {
      const a = idx[(k + idx.length - 1) % idx.length], b = idx[k], c = idx[(k + 1) % idx.length];
      if (cross(pts[a], pts[b], pts[c]) <= 0) continue;
      if (idx.some(q => q !== a && q !== b && q !== c && cross(pts[a], pts[b], pts[q]) >= 0 && cross(pts[b], pts[c], pts[q]) >= 0 && cross(pts[c], pts[a], pts[q]) >= 0)) continue;
      tris.push([a, b, c]);
      idx.splice(k, 1);
      break;
    }
  }
  tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

/** non-indexed triangles with face normals (three.js computeVertexNormals on a non-indexed geometry) */
function flatShaded(p) {
  const n = [];
  for (let k = 0; k < p.length; k += 9) {
    const ax = p[k], ay = p[k + 1], az = p[k + 2], bx = p[k + 3], by = p[k + 4], bz = p[k + 5], cx = p[k + 6], cy = p[k + 7], cz = p[k + 8];
    const ux = cx - bx, uy = cy - by, uz = cz - bz, vx = ax - bx, vy = ay - by, vz = az - bz;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  }
  return { p, n, i: null };
}

/** BoxGeometry(w, h, d), one segment per side */
function box(width, height, depth) {
  const p = [], n = [], i = [];
  const plane = (u, v, w, udir, vdir, pw, ph, pd) => {
    const base = p.length / 3;
    for (let iy = 0; iy < 2; iy++) {
      for (let ix = 0; ix < 2; ix++) {
        const vec = [0, 0, 0], nor = [0, 0, 0];
        vec[u] = (ix * pw - pw / 2) * udir; vec[v] = (iy * ph - ph / 2) * vdir; vec[w] = pd / 2;
        nor[w] = pd > 0 ? 1 : -1;
        p.push(...vec); n.push(...nor);
      }
    }
    const a = base, b = base + 2, c = base + 3, d = base + 1;
    i.push(a, b, d, b, c, d);
  };
  plane(2, 1, 0, -1, -1, depth, height, width);
  plane(2, 1, 0, 1, -1, depth, height, -width);
  plane(0, 2, 1, 1, 1, width, depth, height);
  plane(0, 2, 1, 1, -1, width, depth, -height);
  plane(0, 1, 2, 1, -1, width, height, depth);
  plane(0, 1, 2, -1, -1, width, height, -depth);
  return { p, n, i };
}

function circle(radius, segments) {
  const p = [0, 0, 0], n = [0, 0, 1], i = [];
  for (let s = 0; s <= segments; s++) {
    const a = s / segments * PI * 2;
    p.push(radius * Math.cos(a), radius * Math.sin(a), 0);
    n.push(0, 0, 1);
  }
  for (let s = 1; s <= segments; s++) i.push(s, s + 1, 0);
  return { p, n, i };
}

function torus(radius, tube, radialSegments, tubularSegments) {
  const p = [], n = [], i = [];
  for (let j = 0; j <= radialSegments; j++) {
    for (let k = 0; k <= tubularSegments; k++) {
      const u = k / tubularSegments * PI * 2, v = j / radialSegments * PI * 2;
      const x = (radius + tube * Math.cos(v)) * Math.cos(u), y = (radius + tube * Math.cos(v)) * Math.sin(u), z = tube * Math.sin(v);
      p.push(x, y, z);
      const nx = x - radius * Math.cos(u), ny = y - radius * Math.sin(u), l = Math.hypot(nx, ny, z) || 1;
      n.push(nx / l, ny / l, z / l);
    }
  }
  const T = tubularSegments + 1;
  for (let j = 1; j <= radialSegments; j++) {
    for (let k = 1; k <= tubularSegments; k++) {
      const a = T * j + k - 1, b = T * (j - 1) + k - 1, c = T * (j - 1) + k, d = T * j + k;
      i.push(a, b, d, b, c, d);
    }
  }
  return { p, n, i };
}

/** ConeGeometry(radius, height, radialSegments): CylinderGeometry(0, radius, ...) side + bottom cap */
function cone(radius, height, segments) {
  const p = [], n = [], i = [], half = height / 2, slope = radius / height;
  for (let y = 0; y <= 1; y++) {
    const r = y * radius;
    for (let x = 0; x <= segments; x++) {
      const th = x / segments * PI * 2, sin = Math.sin(th), cos = Math.cos(th);
      p.push(r * sin, -y * height + half, r * cos);
      const l = Math.hypot(sin, slope, cos);
      n.push(sin / l, slope / l, cos / l);
    }
  }
  // the apex row only takes the b-c-d triangles (CylinderGeometry with radiusTop = 0)
  for (let x = 0; x < segments; x++) i.push(segments + 1 + x, segments + 2 + x, x + 1);
  const center = p.length / 3;
  for (let x = 1; x <= segments; x++) { p.push(0, -half, 0); n.push(0, -1, 0); }
  const rim = p.length / 3;
  for (let x = 0; x <= segments; x++) {
    const th = x / segments * PI * 2;
    p.push(radius * Math.sin(th), -half, radius * Math.cos(th));
    n.push(0, -1, 0);
  }
  for (let x = 0; x < segments; x++) i.push(rim + x + 1, rim + x, center + x);
  return { p, n, i };
}

function sphere(radius, widthSegments, heightSegments) {
  const p = [], n = [], i = [], grid = [];
  let index = 0;
  for (let iy = 0; iy <= heightSegments; iy++) {
    const row = [], v = iy / heightSegments;
    for (let ix = 0; ix <= widthSegments; ix++) {
      const u = ix / widthSegments;
      const x = -radius * Math.cos(u * PI * 2) * Math.sin(v * PI), y = radius * Math.cos(v * PI), z = radius * Math.sin(u * PI * 2) * Math.sin(v * PI);
      p.push(x, y, z);
      const l = Math.hypot(x, y, z) || 1;
      n.push(x / l, y / l, z / l);
      row.push(index++);
    }
    grid.push(row);
  }
  for (let iy = 0; iy < heightSegments; iy++) {
    for (let ix = 0; ix < widthSegments; ix++) {
      const a = grid[iy][ix + 1], b = grid[iy][ix], c = grid[iy + 1][ix], d = grid[iy + 1][ix + 1];
      if (iy !== 0) i.push(a, b, d);
      if (iy !== heightSegments - 1) i.push(b, c, d);
    }
  }
  return { p, n, i };
}

// ------------------------------------------------------------------ matrices (column-major, three.js conventions)
/** T * R(Euler XYZ) * S */
function compose(pos, rot, scale) {
  const a = Math.cos(rot[0]), b = Math.sin(rot[0]), c = Math.cos(rot[1]), d = Math.sin(rot[1]), e = Math.cos(rot[2]), f = Math.sin(rot[2]);
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  const [sx, sy, sz] = scale;
  return [
    c * e * sx, (af + be * d) * sx, (bf - ae * d) * sx, 0,
    -c * f * sy, (ae - bf * d) * sy, (be + af * d) * sy, 0,
    d * sz, -b * c * sz, a * c * sz, 0,
    pos[0], pos[1], pos[2], 1,
  ];
}
function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
const det3 = m => m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
/** inverse transpose of the upper 3x3 (column-major 3x3) */
function normalMatrix(m) {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], k = m[10];
  const inv = 1 / det3(m);
  // cofactor matrix / det (= inverse transposed), columns
  return [
    (e * k - f * h) * inv, (f * g - d * k) * inv, (d * h - e * g) * inv,
    (c * h - b * k) * inv, (a * k - c * g) * inv, (b * g - a * h) * inv,
    (b * f - c * e) * inv, (c * d - a * f) * inv, (a * e - b * d) * inv,
  ];
}
function lookAt(eye, target) {
  const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const norm = u => { const l = Math.hypot(...u) || 1; return [u[0] / l, u[1] / l, u[2] / l]; };
  const z = norm(sub(eye, target)), x = norm(cross([0, 1, 0], z)), y = cross(z, x);
  // view = inverse of the camera's world matrix [x y z eye]
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
}
const VIEW = lookAt(EYE, TARGET);
const toView = d => { const l = Math.hypot(...d) || 1; return [(VIEW[0] * d[0] + VIEW[4] * d[1] + VIEW[8] * d[2]) / l, (VIEW[1] * d[0] + VIEW[5] * d[1] + VIEW[9] * d[2]) / l, (VIEW[2] * d[0] + VIEW[6] * d[1] + VIEW[10] * d[2]) / l]; };
const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linear = (hex, k = 1) => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255].map(v => srgbToLinear(v / 255) * k);

// ------------------------------------------------------------------ GPU
const VS = `#version 300 es
in vec3 position;
in vec3 normal;
uniform mat4 modelView, projection;
out vec3 vNormal;
void main() {
  vNormal = normalize(mat3(modelView) * normal);
  gl_Position = projection * modelView * vec4(position, 1.0);
}`;
// three.js meshphysical (r181) for: no maps / env, direct + hemisphere light, optional clearcoat
const FS = `#version 300 es
precision highp float;
#define RECIPROCAL_PI 0.3183098861837907
#define EPSILON 1e-6
in vec3 vNormal;
uniform vec3 diffuse, hemiSky, hemiGround, hemiDir, lightColor[2], lightDir[2];
uniform float metalness, roughness, clearcoat, exposure;
out vec4 fragColor;
float pow2(float x) { return x * x; }
vec3 F_Schlick(vec3 f0, float f90, float dotVH) {
  float fresnel = exp2((-5.55473 * dotVH - 6.98316) * dotVH);
  return f0 * (1.0 - fresnel) + f90 * fresnel;
}
vec3 BRDF_GGX(vec3 l, vec3 v, vec3 n, vec3 f0, float rough) {
  float alpha = pow2(rough), a2 = pow2(alpha);
  vec3 h = normalize(l + v);
  float dotNL = clamp(dot(n, l), 0.0, 1.0), dotNV = clamp(dot(n, v), 0.0, 1.0);
  float dotNH = clamp(dot(n, h), 0.0, 1.0), dotVH = clamp(dot(v, h), 0.0, 1.0);
  float gv = dotNL * sqrt(a2 + (1.0 - a2) * pow2(dotNV)), gl = dotNV * sqrt(a2 + (1.0 - a2) * pow2(dotNL));
  float V = 0.5 / max(gv + gl, EPSILON);
  float D = RECIPROCAL_PI * a2 / pow2(pow2(dotNH) * (a2 - 1.0) + 1.0);
  return F_Schlick(f0, 1.0, dotVH) * (V * D);
}
vec3 RRTAndODTFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
void main() {
  vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 v = vec3(0.0, 0.0, 1.0); // orthographic view direction
  vec3 dxy = max(abs(dFdx(n)), abs(dFdy(n)));
  float gr = max(max(dxy.x, dxy.y), dxy.z);
  float rough = min(max(roughness, 0.0525) + gr, 1.0), ccRough = min(0.0525 + gr, 1.0);
  vec3 diffuseColor = diffuse * (1.0 - metalness);
  vec3 specularColor = mix(vec3(0.04), diffuse, metalness);
  vec3 direct = vec3(0.0), coat = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    vec3 irradiance = clamp(dot(n, lightDir[i]), 0.0, 1.0) * lightColor[i];
    coat += irradiance * BRDF_GGX(lightDir[i], v, n, vec3(0.04), ccRough);
    direct += irradiance * (BRDF_GGX(lightDir[i], v, n, specularColor, rough) + RECIPROCAL_PI * diffuseColor);
  }
  vec3 hemi = mix(hemiGround, hemiSky, 0.5 * dot(n, hemiDir) + 0.5);
  vec3 color = direct + hemi * RECIPROCAL_PI * diffuseColor;
  color = color * (1.0 - clearcoat * F_Schlick(vec3(0.04), 1.0, clamp(dot(n, v), 0.0, 1.0))) + coat * clearcoat;
  // ACES filmic (three.js), then sRGB
  color *= exposure / 0.6;
  color = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777)) * color;
  color = RRTAndODTFit(color);
  color = clamp(mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602)) * color, 0.0, 1.0);
  color = mix(pow(color, vec3(0.41666)) * 1.055 - vec3(0.055), color * 12.92, vec3(lessThanEqual(color, vec3(0.0031308))));
  fragColor = vec4(color, 1.0);
}`;

function upload(gl, batches) {
  const shader = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  };
  const program = gl.createProgram();
  const vs = shader(gl.VERTEX_SHADER, VS), fs = shader(gl.FRAGMENT_SHADER, FS);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.bindAttribLocation(program, 0, "position");
  gl.bindAttribLocation(program, 1, "normal");
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`startup aircraft shader: ${gl.getProgramInfoLog(program)}`);
  const u = name => gl.getUniformLocation(program, name);
  const U = { modelView: u("modelView"), projection: u("projection"), diffuse: u("diffuse"), metalness: u("metalness"), roughness: u("roughness"), clearcoat: u("clearcoat") };
  gl.useProgram(program);
  gl.uniform3fv(u("hemiSky"), linear(HEMI.sky, HEMI.intensity));
  gl.uniform3fv(u("hemiGround"), linear(HEMI.ground, HEMI.intensity));
  gl.uniform3fv(u("hemiDir"), toView([0, 1, 0]));
  gl.uniform3fv(u("lightColor"), LIGHTS.flatMap(l => linear(l.color, l.intensity)));
  gl.uniform3fv(u("lightDir"), LIGHTS.flatMap(l => toView(l.pos)));
  gl.uniform1f(u("exposure"), EXPOSURE);
  const out = batches.map(b => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buffers = [new Float32Array(b.p), new Float32Array(b.n)].map((data, loc) => {
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
      return buf;
    });
    const ibuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(b.i), gl.STATIC_DRAW);
    buffers.push(ibuf);
    gl.bindVertexArray(null);
    const [hex, metalness, roughness, clearcoat, doubleSided] = MATERIALS[b.mat];
    return { vao, buffers, count: b.i.length, diffuse: linear(hex), metalness, roughness, clearcoat, doubleSided: !!doubleSided };
  });
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.cullFace(gl.BACK);
  gl.frontFace(gl.CCW);
  gl.clearColor(0, 0, 0, 0);
  return { program, batches: out, U };
}

function draw(gl, gpu, canvas, cam, model) {
  const { U } = gpu;
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.useProgram(gpu.program);
  const w = 1 / (cam.right - cam.left), h = 1 / (cam.top - cam.bottom), p = 1 / (FAR - NEAR);
  gl.uniformMatrix4fv(U.projection, false, [2 * w, 0, 0, 0, 0, 2 * h, 0, 0, 0, 0, -2 * p, 0, -(cam.right + cam.left) * w, -(cam.top + cam.bottom) * h, -(FAR + NEAR) * p, 1]);
  gl.uniformMatrix4fv(U.modelView, false, mul(VIEW, model));
  for (const b of gpu.batches) {
    if (b.doubleSided) gl.disable(gl.CULL_FACE); else gl.enable(gl.CULL_FACE);
    gl.uniform3fv(U.diffuse, b.diffuse);
    gl.uniform1f(U.metalness, b.metalness);
    gl.uniform1f(U.roughness, b.roughness);
    gl.uniform1f(U.clearcoat, b.clearcoat);
    gl.bindVertexArray(b.vao);
    gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_SHORT, 0);
  }
  gl.bindVertexArray(null);
}
