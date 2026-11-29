// Procedurally generates the aircraft fleet as binary glTF (.glb) files.
//   node scripts/build-models.mjs
// glTF convention: +Y up, nose toward +Z, left wing toward +X. Units: meters.
// Vertex attributes carry a "part id" (TEXCOORD_0.x) so the runtime custom shader
// can paint the airline tail colour, cabin windows (lit at night) and glass.
import fs from "node:fs";
import path from "node:path";
import { unwrap, REGION } from "../src/render/liveryGeom.js";

const OUT_DIR = path.resolve("public/models");
const PART = { BODY: 0, TAIL: 1, WING: 2, ENGINE: 3, ACCENT: 4, GLASS: 5, DARK: 6, METAL: 7 };
const COLOR = {
  [PART.BODY]: [0.93, 0.94, 0.95], [PART.TAIL]: [0.9, 0.9, 0.9], [PART.WING]: [0.72, 0.74, 0.77],
  [PART.ENGINE]: [0.8, 0.81, 0.83], [PART.ACCENT]: [0.5, 0.5, 0.5], [PART.GLASS]: [0.05, 0.07, 0.1],
  [PART.DARK]: [0.08, 0.08, 0.09], [PART.METAL]: [0.55, 0.56, 0.58],
};

// ---------------------------------------------------------------- vector utils
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const lerp = (a, b, t) => a + (b - a) * t;

class Mesh {
  constructor() { this.p = []; this.n = []; this.c = []; this.t0 = []; this.t1 = []; }
  vert(p, n, part) {
    this.p.push(...p); this.n.push(...n); this.c.push(...COLOR[part]);
    this.t0.push(part, p[2]); this.t1.push(p[1], p[0]);
  }
  tri(a, b, c, part, na, nb, nc) {
    if (!na) { const fn = norm(cross(sub(b, a), sub(c, a))); na = nb = nc = fn; }
    this.vert(a, na, part); this.vert(b, nb, part); this.vert(c, nc, part);
  }
  quad(a, b, c, d, part, na, nb, nc, nd) { this.tri(a, b, c, part, na, nb, nc); this.tri(a, c, d, part, na, nc, nd); }
  mirrorX(fn) {
    const m = new Mesh(); fn(m);
    for (let i = 0; i < m.p.length / 3; i += 3) {
      for (const k of [0, 2, 1]) {
        const j = i + k;
        const p = [-m.p[j * 3], m.p[j * 3 + 1], m.p[j * 3 + 2]];
        const n = [-m.n[j * 3], m.n[j * 3 + 1], m.n[j * 3 + 2]];
        this.vert(p, n, m.t0[j * 2]);
      }
    }
    fn(this);
  }
}

// Lofted body of revolution along Z. sections: [{z, r, ry?, cy?}]
function loft(m, sections, seg, partFn, opts = {}) {
  const ox = opts.x || 0, oy = opts.y || 0;
  const ring = s => {
    const pts = [], nrm = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const rx = s.r, ry = s.ry ?? s.r;
      pts.push([ox + Math.cos(a) * rx, oy + (s.cy || 0) + Math.sin(a) * ry, s.z]);
      nrm.push(norm([Math.cos(a) * (ry || 1e-3), Math.sin(a) * (rx || 1e-3), 0]));
    }
    return { pts, nrm, a: i => (i / seg) * Math.PI * 2 };
  };
  const rings = sections.map(ring);
  for (let k = 0; k < sections.length - 1; k++) {
    const A = rings[k], B = rings[k + 1];
    const dz = sections[k + 1].z - sections[k].z, dr = sections[k + 1].r - sections[k].r;
    const slope = -dr / (Math.abs(dz) || 1e-3) * Math.sign(dz || 1);
    for (let i = 0; i < seg; i++) {
      const fix = n => norm([n[0], n[1], slope]);
      const part = partFn ? partFn(sections[k], sections[k + 1], (i + 0.5) / seg * Math.PI * 2) : PART.BODY;
      m.quad(A.pts[i], A.pts[i + 1], B.pts[i + 1], B.pts[i], part, fix(A.nrm[i]), fix(A.nrm[i + 1]), fix(B.nrm[i + 1]), fix(B.nrm[i]));
    }
  }
  if (opts.capStart) capRing(m, rings[0].pts, sections[0].z, opts.capStartPart ?? PART.DARK, -1, ox, oy + (sections[0].cy || 0));
  if (opts.capEnd) { const s = sections.at(-1); capRing(m, rings.at(-1).pts, s.z, opts.capEndPart ?? PART.DARK, 1, ox, oy + (s.cy || 0)); }
}
function capRing(m, pts, z, part, dir, cx, cy) {
  const c = [cx, cy, z];
  for (let i = 0; i < pts.length - 1; i++) dir > 0 ? m.tri(c, pts[i], pts[i + 1], part) : m.tri(c, pts[i + 1], pts[i], part);
}

// A lifting surface. root/tip: {p:[x,y,z] (leading edge point), chord, thick}
// chordDir: unit vector from LE to TE; thickDir: unit "up" of the airfoil.
const AF_C = [0, 0.03, 0.1, 0.25, 0.45, 0.65, 0.85, 1];
const AF_U = [0, 0.55, 0.85, 1, 0.9, 0.6, 0.25, 0.02];
const AF_L = [0, -0.4, -0.5, -0.45, -0.35, -0.22, -0.08, -0.02];
function surface(m, root, tip, part, chordDir = [0, 0, -1], thickDir = [0, 1, 0]) {
  const sec = s => {
    const up = [], lo = [];
    for (let i = 0; i < AF_C.length; i++) {
      const base = add(s.p, mul(chordDir, AF_C[i] * s.chord));
      up.push(add(base, mul(thickDir, AF_U[i] * s.thick * s.chord * 0.5)));
      lo.push(add(base, mul(thickDir, AF_L[i] * s.thick * s.chord * 0.5)));
    }
    return { up, lo };
  };
  const R = sec(root), T = sec(tip);
  // orientation check so outward normals face away from the surface
  for (let i = 0; i < AF_C.length - 1; i++) {
    m.quad(R.up[i], T.up[i], T.up[i + 1], R.up[i + 1], part);
    m.quad(R.lo[i + 1], T.lo[i + 1], T.lo[i], R.lo[i], part);
  }
  // trailing edge + caps
  const n = AF_C.length - 1;
  m.quad(R.up[n], T.up[n], T.lo[n], R.lo[n], part);
  for (const [S, flip] of [[R, true], [T, false]]) {
    for (let i = 0; i < n; i++) {
      flip ? m.quad(S.up[i], S.up[i + 1], S.lo[i + 1], S.lo[i], part) : m.quad(S.lo[i], S.lo[i + 1], S.up[i + 1], S.up[i], part);
    }
  }
}

function box(m, c, s, part) {
  const [x, y, z] = c, [a, b, d] = s.map(v => v / 2);
  const P = [[x - a, y - b, z - d], [x + a, y - b, z - d], [x + a, y + b, z - d], [x - a, y + b, z - d], [x - a, y - b, z + d], [x + a, y - b, z + d], [x + a, y + b, z + d], [x - a, y + b, z + d]];
  const F = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  for (const f of F) m.quad(P[f[0]], P[f[1]], P[f[2]], P[f[3]], part);
}
function wheel(m, c, r, w) {
  const secs = [{ z: -w / 2, r }, { z: w / 2, r }];
  const tmp = new Mesh();
  loft(tmp, secs, 12, () => PART.DARK, { capStart: true, capEnd: true });
  // rotate so axle is along X
  for (let i = 0; i < tmp.p.length; i += 3) {
    const [x, y, z] = [tmp.p[i], tmp.p[i + 1], tmp.p[i + 2]];
    const [nx, ny, nz] = [tmp.n[i], tmp.n[i + 1], tmp.n[i + 2]];
    m.vert([c[0] + z, c[1] + y, c[2] - x], [nz, ny, -nx], PART.DARK);
  }
}

// ------------------------------------------------------------- part builders
function fuselage(m, L, R, o = {}) {
  const z0 = -L / 2, sections = [];
  const N = 44;
  const tailEnd = o.tailEnd ?? 0.3, noseStart = o.noseStart ?? 0.86;
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    let r = R, cy = 0;
    if (u < tailEnd) {
      const t = u / tailEnd;
      r = R * (0.12 + 0.88 * Math.sin(t * Math.PI / 2) ** 0.9);
      cy = R * (o.tailUp ?? 0.45) * (1 - t) ** 1.3;
    } else if (u > noseStart) {
      const t = (u - noseStart) / (1 - noseStart);
      r = R * Math.sqrt(Math.max(0, 1 - t ** 2.2)) ;
      cy = -R * 0.12 * t;
    }
    sections.push({ z: z0 + u * L, r: Math.max(r, 0.01), ry: Math.max(r, 0.01) * (o.oval ?? 1.06), cy });
  }
  const glassZ0 = z0 + L * (noseStart + (1 - noseStart) * 0.28), glassZ1 = z0 + L * (noseStart + (1 - noseStart) * 0.62);
  loft(m, sections, 28, (s0, s1, a) => {
    const z = (s0.z + s1.z) / 2;
    if (z > glassZ0 && z < glassZ1 && Math.sin(a) > 0.2 && Math.sin(a) < 0.85) return PART.GLASS;
    if (o.belly && Math.sin(a) < -0.55 && z > z0 + L * 0.3 && z < z0 + L * 0.86) return PART.ACCENT;
    return PART.BODY;
  });
}

function nacelle(m, x, y, z, R, len, o = {}) {
  const s = [
    { z: z - len * 0.5, r: R * 0.55 }, { z: z - len * 0.38, r: R * 0.82 }, { z: z + len * 0.1, r: R },
    { z: z + len * 0.42, r: R * 0.97 }, { z: z + len * 0.5, r: R * 0.86 },
  ];
  loft(m, s, 20, () => PART.ENGINE, { x, y, capStart: true, capEnd: true, capEndPart: PART.DARK, capStartPart: PART.DARK });
  if (o.spinner) loft(m, [{ z: z + len * 0.5, r: R * 0.4 }, { z: z + len * 0.5 + R * 0.7, r: 0.02 }], 12, () => PART.DARK, { x, y });
}

function wing(m, o) {
  // o: span (full), rootChord, tipChord, sweepDeg, dihedralDeg, zLE (root leading edge z), y, thick, x0 (root x), part
  const half = o.span / 2 - (o.x0 || 0);
  const sw = Math.tan(o.sweepDeg * Math.PI / 180), dh = Math.tan(o.dihedralDeg * Math.PI / 180);
  m.mirrorX(mm => surface(mm,
    { p: [o.x0 || 0, o.y, o.zLE], chord: o.rootChord, thick: o.thick ?? 0.12 },
    { p: [(o.x0 || 0) + half, o.y + half * dh, o.zLE - half * sw], chord: o.tipChord, thick: (o.thick ?? 0.12) * 0.8 },
    o.part ?? PART.WING));
}

function fin(m, o) {
  // vertical surface, root at fuselage top
  const sw = Math.tan(o.sweepDeg * Math.PI / 180);
  surface(m,
    { p: [0, o.y, o.zLE], chord: o.rootChord, thick: o.thick ?? 0.12 },
    { p: [0, o.y + o.height, o.zLE - o.height * sw], chord: o.tipChord, thick: o.thick ?? 0.1 },
    PART.TAIL, [0, 0, -1], [1, 0, 0]);
}

function gearSet(m, o) {
  // o: mainX, mainZ, noseZ, groundY, bodyBottomY, wheelR, mainPairs, axles
  const r = o.wheelR;
  const strut = (x, z, top) => box(m, [x, (top + o.groundY + r) / 2, z], [0.18 * r * 2, top - o.groundY - r, 0.18 * r * 2], PART.METAL);
  // nose gear
  strut(0, o.noseZ, o.bodyBottomY);
  wheel(m, [0.16 * r * 2 + 0.05, o.groundY + r * 0.85, o.noseZ], r * 0.85, r * 0.55);
  wheel(m, [-(0.16 * r * 2 + 0.05), o.groundY + r * 0.85, o.noseZ], r * 0.85, r * 0.55);
  for (const side of [1, -1]) {
    const x = side * o.mainX;
    strut(x, o.mainZ, o.mainTopY ?? o.bodyBottomY);
    for (let a = 0; a < (o.axles || 1); a++) {
      const z = o.mainZ + (a - ((o.axles || 1) - 1) / 2) * r * 2.3;
      wheel(m, [x + r * 0.6, o.groundY + r, z], r, r * 0.8);
      wheel(m, [x - r * 0.6, o.groundY + r, z], r, r * 0.8);
    }
  }
}

function propeller(m, R, blades, chord) {
  for (let i = 0; i < blades; i++) {
    const a = i / blades * Math.PI * 2;
    const tip = [Math.cos(a) * R, Math.sin(a) * R, 0];
    const perp = [-Math.sin(a), Math.cos(a), 0];
    const root = [Math.cos(a) * R * 0.12, Math.sin(a) * R * 0.12, 0];
    const w = chord / 2;
    const p1 = add(root, mul(perp, w)), p2 = add(root, mul(perp, -w)), p3 = add(tip, mul(perp, -w * 0.5)), p4 = add(tip, mul(perp, w * 0.5));
    const t = [0, 0, chord * 0.06];
    m.quad(add(p1, t), add(p2, t), add(p3, t), add(p4, t), PART.DARK);
    m.quad(p4, p3, p2, p1, PART.DARK);
  }
}

// Model-frame geometry the runtime livery shader uses for its paint masks (see src/render/livery.js).
// R/W: fuselage vertical/horizontal radius; zt/zn: tail/nose z; fin: [yRoot, yTip, leRoot, leTip, teRoot,
// teTip, halfThickness]; eng: [[|x|, y, z(centre), radius, halfLength], ...] (mirrored to both sides).
function paintMeta(Rv, W, L, fin, eng) {
  const r = v => Math.round(v * 100) / 100;
  return { R: r(Rv), W: r(W), zt: r(-L / 2), zn: r(L / 2), fin: fin.map(r), eng: eng.map(e => e.map(r)) };
}

// --------------------------------------------------------------- aircraft defs
function jet(cfg) {
  const body = new Mesh(), gear = new Mesh();
  const { L, R } = cfg;
  fuselage(body, L, R, { belly: true, tailUp: cfg.tailUp ?? 0.45 });
  const wy = -R * 0.55;
  wing(body, { span: cfg.span, rootChord: cfg.rootChord, tipChord: cfg.tipChord, sweepDeg: cfg.sweep, dihedralDeg: cfg.dihedral ?? 5, zLE: cfg.wingZ, y: wy, thick: 0.13, x0: R * 0.7 });
  // horizontal stabilizer
  const tz = -L / 2 + L * 0.1;
  const hsY = cfg.tTail ? R * 0.3 + cfg.finH * 0.95 : R * 0.25;
  const hsZ = cfg.tTail ? tz + cfg.finRoot * 0.25 - cfg.finH * Math.tan((cfg.sweep + 8) * Math.PI / 180) : tz + cfg.hsRoot * 0.4;
  wing(body, { span: cfg.hsSpan, rootChord: cfg.hsRoot, tipChord: cfg.hsRoot * 0.4, sweepDeg: cfg.sweep + 5, dihedralDeg: cfg.tTail ? 0 : 6, zLE: hsZ, y: hsY, thick: 0.1, x0: cfg.tTail ? 0.1 : R * 0.25, part: PART.TAIL });
  fin(body, { y: R * 0.3, zLE: tz + cfg.finRoot * 0.6, rootChord: cfg.finRoot, tipChord: cfg.finRoot * 0.4, height: cfg.finH, sweepDeg: cfg.sweep + 10 });
  // engines
  const sw = Math.tan(cfg.sweep * Math.PI / 180), dh = Math.tan((cfg.dihedral ?? 5) * Math.PI / 180);
  const eng = [];
  for (const ex of cfg.engines || []) {
    eng.push([ex, wy + (ex - R * 0.7) * dh - cfg.engR * 1.15, cfg.wingZ - (ex - R * 0.7) * sw + cfg.engLen * 0.15, cfg.engR, cfg.engLen * 0.5]);
    for (const side of [1, -1]) {
      const x = side * ex;
      const leZ = cfg.wingZ - (ex - R * 0.7) * sw;
      const y = wy + (ex - R * 0.7) * dh - cfg.engR * 1.15;
      nacelle(body, x, y, leZ + cfg.engLen * 0.15, cfg.engR, cfg.engLen);
      box(body, [x, y + cfg.engR * 0.95, leZ - cfg.engLen * 0.05], [cfg.engR * 0.25, cfg.engR * 0.6, cfg.engLen * 0.75], PART.ENGINE);
    }
  }
  if (cfg.rearEngines) {
    eng.push([R + cfg.engR * 1.25, R * 0.35, -L / 2 + L * 0.27, cfg.engR, cfg.engLen * 0.5]);
    for (const side of [1, -1]) {
      const x = side * (R + cfg.engR * 1.25);
      nacelle(body, x, R * 0.35, -L / 2 + L * 0.27, cfg.engR, cfg.engLen);
      box(body, [side * (R + cfg.engR * 0.3), R * 0.35, -L / 2 + L * 0.26], [cfg.engR * 1.4, cfg.engR * 0.25, cfg.engLen * 0.5], PART.ENGINE);
    }
  }
  const groundY = -R - cfg.gearH;
  gearSet(gear, { mainX: cfg.gearX, mainZ: cfg.wingZ - cfg.rootChord * 0.62, noseZ: L / 2 - L * 0.11, groundY, bodyBottomY: -R * 0.9, mainTopY: wy, wheelR: cfg.wheelR, axles: cfg.axles });
  const half = cfg.span / 2 - R * 0.7;
  const tipZ = cfg.wingZ - half * sw - cfg.tipChord * 0.25, tipY = wy + half * dh;
  const lights = {
    navL: [tipZ, cfg.span / 2, tipY], navR: [tipZ, -cfg.span / 2, tipY], tail: [-L / 2 + 0.1, 0, R * (cfg.tailUp ?? 0.45)],
    beaconTop: [cfg.wingZ - cfg.rootChord * 0.5, 0, R * 1.07], beaconBot: [cfg.wingZ - cfg.rootChord * 0.3, 0, -R * 1.07],
    landL: [cfg.wingZ + 0.2, R + 0.8, wy - 0.2], landR: [cfg.wingZ + 0.2, -(R + 0.8), wy - 0.2],
    taxi: [L / 2 - L * 0.11, 0, groundY + cfg.gearH * 0.9], logo: [-L / 2 + L * 0.12, 0, R * 0.8],
  };
  const cabin = [-L / 2 + L * 0.3, L / 2 - L * 0.16, R * 0.3, Math.max(0.13, R * 0.085), R * 0.55];
  const finLE = tz + cfg.finRoot * 0.6, finTipLE = finLE - cfg.finH * Math.tan((cfg.sweep + 10) * Math.PI / 180);
  const paint = paintMeta(R * 1.06, R, L, [R * 0.3, R * 0.3 + cfg.finH, finLE, finTipLE, finLE - cfg.finRoot, finTipLE - cfg.finRoot * 0.4, Math.max(0.3, cfg.finRoot * 0.08)], eng);
  return { nodes: [{ name: "body", mesh: body }, { name: "gear", mesh: gear }], groundOffset: -groundY, len: L, span: cfg.span, lights, cabin, paint };
}

function turboprop(cfg) {
  const body = new Mesh(), gear = new Mesh();
  const { L, R } = cfg;
  fuselage(body, L, R, { belly: true, tailUp: 0.55, tailEnd: 0.32 });
  const wy = R * 0.92;
  wing(body, { span: cfg.span, rootChord: cfg.rootChord, tipChord: cfg.tipChord, sweepDeg: 2, dihedralDeg: cfg.dihedral ?? 1, zLE: cfg.wingZ, y: wy, thick: 0.15, x0: 0 });
  const tz = -L / 2 + L * 0.08;
  fin(body, { y: R * 0.4, zLE: tz + cfg.finRoot * 0.55, rootChord: cfg.finRoot, tipChord: cfg.finRoot * 0.55, height: cfg.finH, sweepDeg: 30 });
  wing(body, { span: cfg.hsSpan, rootChord: cfg.hsRoot, tipChord: cfg.hsRoot * 0.6, sweepDeg: 10, dihedralDeg: 0, zLE: tz + cfg.finRoot * 0.25 - cfg.finH * 0.55, y: R * 0.4 + cfg.finH * 0.97, thick: 0.1, x0: 0.05, part: PART.TAIL });
  const props = [], eng = [];
  for (const ex of cfg.engines) {
    eng.push([ex, wy - cfg.engR * 0.2, cfg.wingZ - cfg.engLen * 0.12, cfg.engR, cfg.engLen * 0.5]);
    for (const side of [1, -1]) {
      const x = side * ex, y = wy - cfg.engR * 0.2, z = cfg.wingZ - cfg.engLen * 0.12;
      nacelle(body, x, y, z, cfg.engR, cfg.engLen, { spinner: true });
      const pm = new Mesh(); propeller(pm, cfg.propR, cfg.blades || 6, cfg.propR * 0.22);
      props.push({ name: `prop${props.length}`, mesh: pm, t: [x, y, z + cfg.engLen * 0.5 + cfg.engR * 0.3], spin: [0, 0, 1], period: 0.12 });
    }
  }
  const groundY = -R - cfg.gearH;
  gearSet(gear, { mainX: R * 0.9, mainZ: cfg.wingZ - cfg.rootChord * 0.55, noseZ: L / 2 - L * 0.1, groundY, bodyBottomY: -R * 0.85, wheelR: cfg.wheelR });
  const tipZ = cfg.wingZ - cfg.tipChord * 0.25, tipY = wy + (cfg.span / 2) * Math.tan((cfg.dihedral ?? 1) * Math.PI / 180);
  const lights = {
    navL: [tipZ, cfg.span / 2, tipY], navR: [tipZ, -cfg.span / 2, tipY], tail: [-L / 2 + 0.1, 0, R * 0.55],
    beaconTop: [tz + cfg.finRoot * 0.1 - cfg.finH * 0.55, 0, R * 0.4 + cfg.finH * 1.02], beaconBot: [cfg.wingZ - 1, 0, -R * 1.05],
    landL: [cfg.wingZ + 0.1, R + 1.0, wy], landR: [cfg.wingZ + 0.1, -(R + 1.0), wy],
    taxi: [L / 2 - L * 0.1, 0, groundY + cfg.gearH * 0.9], logo: [-L / 2 + 2, 0, R],
  };
  const cabin = [-L / 2 + L * 0.33, L / 2 - L * 0.17, R * 0.25, Math.max(0.13, R * 0.1), R * 0.55];
  const finLE = tz + cfg.finRoot * 0.55, finTipLE = finLE - cfg.finH * Math.tan(30 * Math.PI / 180);
  const paint = paintMeta(R * 1.06, R, L, [R * 0.4, R * 0.4 + cfg.finH, finLE, finTipLE, finLE - cfg.finRoot, finTipLE - cfg.finRoot * 0.55, 0.3], eng);
  return { nodes: [{ name: "body", mesh: body }, { name: "gear", mesh: gear }, ...props], groundOffset: -groundY, len: L, span: cfg.span, lights, cabin, paint };
}

function lightSingle() {
  const body = new Mesh(), gear = new Mesh();
  const L = 8.3, R = 0.62;
  fuselage(body, L, R, { tailUp: 0.5, tailEnd: 0.45, noseStart: 0.9, oval: 1.15 });
  wing(body, { span: 11, rootChord: 1.6, tipChord: 1.4, sweepDeg: 0, dihedralDeg: 1.5, zLE: 1.25, y: R * 1.15, thick: 0.14, x0: 0 });
  fin(body, { y: R * 0.3, zLE: -L / 2 + 1.6, rootChord: 1.5, tipChord: 0.7, height: 1.4, sweepDeg: 35 });
  wing(body, { span: 3.4, rootChord: 1.0, tipChord: 0.75, sweepDeg: 0, dihedralDeg: 0, zLE: -L / 2 + 1.1, y: R * 0.25, thick: 0.08, x0: 0.05, part: PART.TAIL });
  loft(body, [{ z: L / 2 - 0.05, r: 0.28 }, { z: L / 2 + 0.3, r: 0.02 }], 10, () => PART.DARK);
  const pm = new Mesh(); propeller(pm, 0.95, 2, 0.16);
  // struts + fixed gear
  for (const s of [1, -1]) box(gear, [s * 1.2, 0.1, 1.0], [0.06, 1.3, 0.12], PART.METAL);
  const groundY = -R - 0.55;
  gearSet(gear, { mainX: 1.1, mainZ: 0.4, noseZ: L / 2 - 0.7, groundY, bodyBottomY: -R * 0.8, wheelR: 0.24 });
  const lights = {
    navL: [1.0, 5.5, R * 1.25], navR: [1.0, -5.5, R * 1.25], tail: [-L / 2 + 0.3, 0, R * 0.3 + 1.4],
    beaconTop: [-L / 2 + 0.9, 0, R * 0.3 + 1.45], beaconBot: [-0.5, 0, -R * 0.95],
    landL: [L / 2 - 0.4, 0.25, -0.15], landR: [L / 2 - 0.4, -0.25, -0.15], taxi: [1.1, 3.2, R * 1.1], logo: [-L / 2 + 1, 0, R],
  };
  const paint = paintMeta(R * 1.15, R, L, [R * 0.3, R * 0.3 + 1.4, -L / 2 + 1.6, -L / 2 + 1.6 - 1.4 * Math.tan(35 * Math.PI / 180), -L / 2 + 0.1, -L / 2 + 0.1, 0.15], []);
  return { nodes: [{ name: "body", mesh: body }, { name: "gear", mesh: gear }, { name: "prop0", mesh: pm, t: [0, 0, L / 2 + 0.2], spin: [0, 0, 1], period: 0.1 }], groundOffset: -groundY, len: L, span: 11, lights, paint };
}

function helicopter() {
  const body = new Mesh(), gear = new Mesh();
  const R = 1.05;
  const secs = [];
  for (let i = 0; i <= 20; i++) {
    const u = i / 20;
    const r = R * (u < 0.25 ? 0.35 + 0.65 * Math.sin(u / 0.25 * Math.PI / 2) : u > 0.8 ? Math.sqrt(1 - ((u - 0.8) / 0.2) ** 2) : 1);
    secs.push({ z: -2.2 + u * 5.2, r: Math.max(r, 0.02), ry: Math.max(r, 0.02) * 1.15, cy: u > 0.8 ? -0.15 * (u - 0.8) / 0.2 : 0 });
  }
  loft(body, secs, 24, (s0, s1, a) => (s0.z > 1.6 && Math.sin(a) > -0.3 && s0.z < 2.8 ? PART.GLASS : PART.BODY));
  loft(body, [{ z: -2.0, r: 0.38, cy: 0.25 }, { z: -6.5, r: 0.16, cy: 0.45 }, { z: -7.0, r: 0.12, cy: 0.5 }], 12, () => PART.BODY, { capEnd: true, capEndPart: PART.BODY });
  fin(body, { y: 0.45, zLE: -6.1, rootChord: 1.0, tipChord: 0.6, height: 1.3, sweepDeg: 35 });
  wing(body, { span: 2.2, rootChord: 0.6, tipChord: 0.45, sweepDeg: 0, dihedralDeg: 0, zLE: -5.2, y: 0.4, thick: 0.08, x0: 0.1, part: PART.TAIL });
  box(body, [0, R * 1.15 + 0.25, 0.3], [0.25, 0.5, 0.25], PART.METAL);
  for (const s of [1, -1]) {
    box(gear, [s * 1.0, -R * 1.35 - 0.35, 0.3], [0.1, 0.1, 3.6], PART.METAL);
    box(gear, [s * 0.8, -R * 1.15 - 0.15, 1.0], [0.08, 0.5, 0.08], PART.METAL);
    box(gear, [s * 0.8, -R * 1.15 - 0.15, -0.5], [0.08, 0.5, 0.08], PART.METAL);
  }
  const rotor = new Mesh();
  for (let i = 0; i < 4; i++) {
    const a = i / 4 * Math.PI * 2;
    const tmp = new Mesh();
    box(tmp, [0, 0, 2.85], [0.32, 0.05, 5.4], PART.DARK);
    for (let k = 0; k < tmp.p.length; k += 3) {
      const x = tmp.p[k], z = tmp.p[k + 2], nx = tmp.n[k], nz = tmp.n[k + 2];
      rotor.vert([x * Math.cos(a) + z * Math.sin(a), tmp.p[k + 1], -x * Math.sin(a) + z * Math.cos(a)], [nx * Math.cos(a) + nz * Math.sin(a), tmp.n[k + 1], -nx * Math.sin(a) + nz * Math.cos(a)], PART.DARK);
    }
  }
  const tr = new Mesh();
  for (let i = 0; i < 2; i++) box(tr, [0, 0, 0], i ? [0.05, 1.5, 0.14] : [0.05, 0.14, 1.5], PART.DARK);
  const groundY = -R * 1.35 - 0.42;
  return {
    nodes: [{ name: "body", mesh: body }, { name: "gear", mesh: gear },
      { name: "rotor", mesh: rotor, t: [0, R * 1.15 + 0.52, 0.3], spin: [0, 1, 0], period: 0.28 },
      { name: "tailrotor", mesh: tr, t: [0.28, 0.75, -6.75], spin: [1, 0, 0], period: 0.09 }],
    groundOffset: -groundY, len: 13, span: 11,
    paint: { R: 1.2, W: 1.05, zt: -7, zn: 3, fin: [0.45, 1.75, -6.1, -7.01, -7.1, -7.4, 0.15], eng: [] },
    lights: {
      navL: [0.6, 1.1, -0.2], navR: [0.6, -1.1, -0.2], tail: [-6.95, 0, 0.5], beaconTop: [-1.2, 0, R * 1.2],
      beaconBot: [0, 0, -R * 1.25], landL: [2.4, 0.3, -R * 0.95], landR: [2.4, -0.3, -R * 0.95], taxi: [2.4, 0, -R * 0.95], logo: [-6, 0, 1.2],
    },
  };
}

const FLEET = {
  narrow: () => jet({ L: 37.6, R: 1.98, span: 35.8, rootChord: 6.6, tipChord: 1.6, sweep: 25, wingZ: 3.2, hsSpan: 12.5, hsRoot: 3.6, finRoot: 5.6, finH: 6.0, engines: [5.75], engR: 1.0, engLen: 4.4, gearX: 3.8, gearH: 1.15, wheelR: 0.57 }),
  wide: () => jet({ L: 63.7, R: 3.1, span: 60.9, rootChord: 11.5, tipChord: 2.4, sweep: 31.6, wingZ: 6.8, hsSpan: 21.5, hsRoot: 6.0, finRoot: 9.5, finH: 9.6, engines: [9.7], engR: 1.75, engLen: 7.2, gearX: 5.5, gearH: 1.4, wheelR: 0.66, axles: 3 }),
  heavy: () => jet({ L: 70.6, R: 3.4, span: 64.4, rootChord: 13, tipChord: 3, sweep: 37.5, wingZ: 8.5, hsSpan: 22.2, hsRoot: 6.8, finRoot: 10.2, finH: 10.2, engines: [11.9, 21.2], engR: 1.4, engLen: 6.0, gearX: 5.5, gearH: 1.5, wheelR: 0.63, axles: 2 }),
  regional: () => jet({ L: 31.7, R: 1.5, span: 28.7, rootChord: 5.0, tipChord: 1.3, sweep: 23, wingZ: 2.5, hsSpan: 10, hsRoot: 2.8, finRoot: 4.5, finH: 5.0, engines: [4.4], engR: 0.8, engLen: 3.6, gearX: 2.8, gearH: 0.95, wheelR: 0.45 }),
  bizjet: () => jet({ L: 20.3, R: 1.08, span: 19.4, rootChord: 3.5, tipChord: 1.0, sweep: 28, wingZ: 0.5, hsSpan: 7.2, hsRoot: 1.8, finRoot: 3.3, finH: 3.6, tTail: true, rearEngines: true, engR: 0.62, engLen: 3.0, gearX: 1.8, gearH: 0.65, wheelR: 0.33 }),
  turboprop: () => turboprop({ L: 27.2, R: 1.38, span: 27.05, rootChord: 2.6, tipChord: 1.5, wingZ: 2.4, hsSpan: 7.3, hsRoot: 1.8, finRoot: 4.0, finH: 4.4, engines: [4.1], engR: 0.55, engLen: 4.2, propR: 1.97, blades: 6, gearH: 0.75, wheelR: 0.42 }),
  light: lightSingle,
  heli: helicopter,
};

// ------------------------------------------------------------------ glb writer
function writeGLB(file, model) {
  const bufs = [], bufferViews = [], accessors = [], meshes = [], nodes = [], animations = [];
  let offset = 0;
  const push = (typed, target) => {
    const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    bufs.push(bytes, Buffer.alloc(pad));
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target ? { target } : {}) });
    offset += bytes.length + pad;
    return bufferViews.length - 1;
  };
  const accessor = (arr, type, comp, target, minmax) => {
    const typed = comp === 5126 ? new Float32Array(arr) : comp === 5125 ? new Uint32Array(arr) : new Float32Array(arr);
    const bv = push(typed, target);
    const n = { VEC3: 3, VEC2: 2, VEC4: 4, SCALAR: 1 }[type];
    const acc = { bufferView: bv, componentType: comp, count: arr.length / n, type };
    if (minmax) {
      const min = Array(n).fill(Infinity), max = Array(n).fill(-Infinity);
      for (let i = 0; i < arr.length; i++) { min[i % n] = Math.min(min[i % n], arr[i]); max[i % n] = Math.max(max[i % n], arr[i]); }
      acc.min = min; acc.max = max;
    }
    accessors.push(acc);
    return accessors.length - 1;
  };
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const nd of model.nodes) for (let i = 0; i < nd.mesh.p.length; i++) {
    const v = nd.mesh.p[i] + (nd.t ? nd.t[i % 3] : 0);
    lo[i % 3] = Math.min(lo[i % 3], v); hi[i % 3] = Math.max(hi[i % 3], v);
  }
  model.radius = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2;
  const rootChildren = [];
  for (const nd of model.nodes) {
    const m = nd.mesh, count = m.p.length / 3;
    const attributes = {
      POSITION: accessor(m.p, "VEC3", 5126, 34962, true),
      NORMAL: accessor(m.n, "VEC3", 5126, 34962),
      COLOR_0: accessor(m.c, "VEC3", 5126, 34962),
      TEXCOORD_0: accessor(m.t0, "VEC2", 5126, 34962),
      TEXCOORD_1: accessor(m.t1, "VEC2", 5126, 34962),
      ...(m.t2 ? { TEXCOORD_2: accessor(m.t2, "VEC2", 5126, 34962) } : {}),
    };
    const indices = accessor(Array.from({ length: count }, (_, i) => i), "SCALAR", 5125, 34963);
    meshes.push({ name: nd.name, primitives: [{ attributes, indices, material: 0, mode: 4 }] });
    const node = { name: nd.name, mesh: meshes.length - 1 };
    if (nd.t) node.translation = nd.t;
    nodes.push(node);
    rootChildren.push(nodes.length - 1);
    if (nd.spin) {
      const times = [0, 0.25, 0.5, 0.75, 1].map(t => t * nd.period);
      const q = [];
      for (const t of [0, 0.25, 0.5, 0.75, 1]) {
        const a = t * Math.PI * 2, s = Math.sin(a / 2);
        q.push(nd.spin[0] * s, nd.spin[1] * s, nd.spin[2] * s, Math.cos(a / 2));
      }
      const input = accessor(times, "SCALAR", 5126, undefined, true);
      const output = accessor(q, "VEC4", 5126);
      animations.push({ name: `${nd.name}-spin`, samplers: [{ input, output, interpolation: "LINEAR" }], channels: [{ sampler: 0, target: { node: nodes.length - 1, path: "rotation" } }] });
    }
  }
  nodes.push({ name: "root", children: rootChildren });
  const gltf = {
    asset: { version: "2.0", generator: "radar3d procedural fleet" },
    scene: 0, scenes: [{ nodes: [nodes.length - 1] }], nodes, meshes, accessors, bufferViews,
    buffers: [{ byteLength: offset }],
    materials: [{ name: "paint", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.25, roughnessFactor: 0.42 }, doubleSided: true }],
    extras: { groundOffset: model.groundOffset, length: model.len, span: model.span },
    ...(animations.length ? { animations } : {}),
  };
  let json = Buffer.from(JSON.stringify(gltf));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bin = Buffer.concat(bufs);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  const ch = (len, type) => { const b = Buffer.alloc(8); b.writeUInt32LE(len, 0); b.writeUInt32LE(type, 4); return b; };
  fs.writeFileSync(file, Buffer.concat([header, ch(json.length, 0x4e4f534a), json, ch(bin.length, 0x004e4942), bin]));
}

// Livery UV set (TEXCOORD_2): non-overlapping unwrap shared with the runtime web-model path
// (src/render/liveryGeom.js) so each airline's paint can be baked into a texture per model.
const PART_REGION = [REGION.FUS, REGION.FIN, REGION.WING, REGION.ENG, REGION.FUS, REGION.GLASS, REGION.OTHER, REGION.OTHER];
function liveryUv(model) {
  const tris = [], owners = [];
  for (const nd of model.nodes) {
    const m = nd.mesh, t = nd.t || [0, 0, 0];
    for (let i = 0; i < m.p.length / 9; i++) {
      const p = [];
      for (let k = 0; k < 9; k++) p.push(m.p[i * 9 + k] + t[k % 3]);
      let region = nd.spin ? REGION.OTHER : PART_REGION[m.t0[i * 6]] ?? REGION.OTHER;
      if (region === REGION.FIN && Math.abs((p[0] + p[3] + p[6]) / 3) > model.paint.fin[6]) region = REGION.STAB;
      tris.push({ p, region });
      owners.push([m, i]);
    }
  }
  const uv = unwrap(tris, model.paint, 1536);
  for (const nd of model.nodes) nd.mesh.t2 = new Array(nd.mesh.p.length / 3 * 2).fill(0);
  owners.forEach(([m, i], j) => { for (let k = 0; k < 6; k++) m.t2[i * 6 + k] = uv[j * 6 + k]; });
  model.uvAspect = uv.aspect;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const meta = {};
for (const [name, make] of Object.entries(FLEET)) {
  const model = make();
  if (model.paint) liveryUv(model);
  const file = path.join(OUT_DIR, `${name}.glb`);
  writeGLB(file, model);
  const r2 = a => a.map(v => Math.round(v * 100) / 100);
  meta[name] = { groundOffset: +model.groundOffset.toFixed(2), length: model.len, span: model.span, radius: +model.radius.toFixed(2), lights: Object.fromEntries(Object.entries(model.lights).map(([k, v]) => [k, r2(v)])), cabin: r2(model.cabin || [0, 0, 0, 0, 99]), ...(model.paint ? { paint: { ...model.paint, aspect: model.uvAspect } } : {}) };
  console.log(`${name.padEnd(10)} ${(fs.statSync(file).size / 1024).toFixed(0)} KB  tris=${model.nodes.reduce((s, n) => s + n.mesh.p.length / 9, 0)}`);
}
fs.writeFileSync(path.join(OUT_DIR, "fleet.json"), JSON.stringify(meta, null, 1));
