// Procedural low-poly base meshes for the instanced shore objects. Each mesh: positions, normals
// (zero normal = no per-instance shape noise in the vertex shader), RGBA colours (alpha = how much
// the per-instance tint applies) and 16-bit indices. Rock / shrub / crown shapes are varied per
// instance in the vertex shader (seeded noise along the normals) so one mesh gives endless variants.

function mk() { return { pos: [], nrm: [], col: [], idx: [] }; }
function vert(m, p, n, c) { m.pos.push(p[0], p[1], p[2]); m.nrm.push(n[0], n[1], n[2]); m.col.push(c[0], c[1], c[2], c[3]); return m.pos.length / 3 - 1; }
function done(m) {
  return { pos: new Float32Array(m.pos), nrm: new Float32Array(m.nrm), col: new Uint8Array(m.col), idx: new Uint16Array(m.idx) };
}

/** subdivided icosahedron (unit sphere), appended to mesh m with transform (centre, radius), tinted */
function ico(m, sub, cx, cy, cz, rx, ry, rz, col) {
  const t = (1 + Math.sqrt(5)) / 2;
  let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(p => { const l = Math.hypot(...p); return [p[0] / l, p[1] / l, p[2] / l]; });
  let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let s = 0; s < sub; s++) {
    const cache = new Map(), nf = [];
    const mid = (a, b) => {
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      if (cache.has(k)) return cache.get(k);
      const p = [(v[a][0] + v[b][0]) / 2, (v[a][1] + v[b][1]) / 2, (v[a][2] + v[b][2]) / 2];
      const l = Math.hypot(...p);
      v.push([p[0] / l, p[1] / l, p[2] / l]);
      cache.set(k, v.length - 1);
      return v.length - 1;
    };
    for (const [a, b, c] of f) { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
    f = nf;
  }
  const base = m.pos.length / 3;
  for (const p of v) vert(m, [cx + p[0] * rx, cy + p[1] * ry, cz + p[2] * rz], p, col);
  for (const [a, b, c] of f) m.idx.push(base + a, base + b, base + c);
}

/** unit rock / blob: sphere radius 1 around the origin (instance scale = half extents) */
export function rockMesh() { const m = mk(); ico(m, 1, 0, 0, 0, 1, 1, 1, [255, 255, 255, 255]); return done(m); }
export function blobMesh() { const m = mk(); ico(m, 1, 0, 0, 0, 1, 1, 1, [255, 255, 255, 255]); return done(m); }

/** unit tree: thin trunk 0..0.45, crown sphere centred at 0.62 (radius 0.38); scale = (w, w, height) */
export function treeMesh() {
  const m = mk();
  const brown = [112, 92, 70, 0], n0 = [0, 0, 0];
  const r = 0.035, seg = 6, base = m.pos.length / 3;
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    vert(m, [Math.cos(a) * r, Math.sin(a) * r, 0], n0, brown);
    vert(m, [Math.cos(a) * r * 0.7, Math.sin(a) * r * 0.7, 0.5], n0, brown);
  }
  for (let i = 0; i < seg; i++) {
    const a = base + i * 2, b = base + ((i + 1) % seg) * 2;
    m.idx.push(a, b, b + 1, a, b + 1, a + 1);
  }
  ico(m, 1, 0, 0, 0.62, 0.38, 0.38, 0.38, [255, 255, 255, 255]);
  // a second, smaller lobe gives the crown a less spherical silhouette
  ico(m, 1, 0.12, 0.06, 0.82, 0.24, 0.24, 0.2, [235, 245, 225, 255]);
  return done(m);
}

/** reed tuft: 9 thin blades leaning out, height 1; colour darker at the base */
export function reedMesh() {
  const m = mk();
  const n0 = [0, 0, 0];
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + (i % 3) * 0.4;
    const lean = 0.15 + (i % 4) * 0.08, h = 0.7 + ((i * 37) % 10) / 30;
    const bx = Math.cos(a) * 0.12, by = Math.sin(a) * 0.12;
    const px = -Math.sin(a) * 0.035, py = Math.cos(a) * 0.035;
    const a0 = vert(m, [bx - px, by - py, 0], n0, [170, 170, 160, 255]);
    const a1 = vert(m, [bx + px, by + py, 0], n0, [170, 170, 160, 255]);
    const a2 = vert(m, [bx + Math.cos(a) * lean, by + Math.sin(a) * lean, h], n0, [255, 250, 225, 255]);
    m.idx.push(a0, a1, a2);
  }
  return done(m);
}

/** unit box: x,y in [-0.5, 0.5], z in [0, 1] (fence posts, gate posts) */
export function boxMesh() {
  const m = mk();
  const n0 = [0, 0, 0], c = [255, 255, 255, 255];
  const P = [[-0.5, -0.5, 0], [0.5, -0.5, 0], [0.5, 0.5, 0], [-0.5, 0.5, 0], [-0.5, -0.5, 1], [0.5, -0.5, 1], [0.5, 0.5, 1], [-0.5, 0.5, 1]];
  const F = [[0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7], [4, 5, 6, 7]];
  for (const q of F) {
    const b = m.pos.length / 3;
    for (const k of q) vert(m, P[k], n0, c);
    m.idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  return done(m);
}
