// Airfield signage + painted ground text: every face is drawn once into a canvas atlas, so a whole
// airport's signs are one textured primitive (plus one translucent primitive for painted text).
import * as Cesium from "cesium";

const { Cartesian3, Matrix4, Transforms, ComponentDatatype, GeometryAttribute, PrimitiveType, BoundingSphere } = Cesium;

const ROW = 40; // atlas pixels per sign face (height)
const STYLE = {
  loc: { bg: "#121212", fg: "#ffcf1a", border: "#ffcf1a" }, // location: yellow on black, yellow frame
  dir: { bg: "#ffcf1a", fg: "#121212" }, // direction / destination: black on yellow
  mand: { bg: "#c4122f", fg: "#ffffff", border: "#121212" }, // mandatory: white on red
  dist: { bg: "#121212", fg: "#ffffff" }, // distance remaining: white on black
  paint: { bg: null, fg: "#f4c430" }, // painted on the ground (stand numbers)
};
const FONT = "700 29px 'Arial Narrow', 'Roboto Condensed', Arial, sans-serif";

export class SignAtlas {
  constructor(w = 2048, h = 2048) {
    this.canvas = document.createElement("canvas");
    this.canvas.width = w; this.canvas.height = h;
    this.h0 = h;
    this.g = this.canvas.getContext("2d");
    this.g.font = FONT;
    this.g.textBaseline = "middle";
    this.x = 16; this.y = 0;
    this.g.fillStyle = "#1a1a1a"; this.g.fillRect(0, 0, 12, 12); // body colour block (sides/top of the sign boxes)
    this.body = this.uv(2, 2, 10, 10);
    this.count = 0;
    this.cache = new Map(); // identical faces share one atlas region
  }
  uv(x0, y0, x1, y1) {
    const W = this.canvas.width, H = this.canvas.height;
    const r = { s0: x0 / W, s1: x1 / W, t0: 1 - y1 / H, t1: 1 - y0 / H, aspect: (x1 - x0) / (y1 - y0), y0, y1 };
    (this.regions ||= []).push(r);
    return r;
  }
  panelWidth(p) {
    const tw = p.text ? this.g.measureText(p.text).width : 0;
    return Math.ceil(Math.max(ROW * 0.62, tw + (p.arrow !== undefined ? ROW * 0.75 : 0) + 18));
  }
  /** panels: [{text, style, arrow?: degrees (0 = straight ahead, + = right)}] -> atlas region */
  add(panels) {
    const key = JSON.stringify(panels);
    if (this.cache.has(key)) return this.cache.get(key);
    const r = this.draw(panels);
    if (r) this.cache.set(key, r);
    return r;
  }
  draw(panels) {
    const g = this.g, W = this.canvas.width;
    const widths = panels.map(p => this.panelWidth(p));
    const total = widths.reduce((a, b) => a + b, 0) + (panels.length - 1) * 3;
    if (this.x + total + 2 > W) { this.x = 16; this.y += ROW + 4; }
    if (this.y + ROW > this.canvas.height) return null;
    const x0 = this.x, y0 = this.y;
    let x = x0;
    panels.forEach((p, i) => {
      const st = STYLE[p.style] || STYLE.loc, w = widths[i];
      if (st.bg) { g.fillStyle = st.bg; g.fillRect(x, y0, w, ROW); }
      if (st.border) { g.strokeStyle = st.border; g.lineWidth = 2.5; g.strokeRect(x + 3.5, y0 + 3.5, w - 7, ROW - 7); }
      g.fillStyle = st.fg;
      let tx = x + 9;
      const arrowLeft = p.arrow !== undefined && p.arrow < 0;
      if (p.arrow !== undefined && arrowLeft) { drawArrow(g, tx + ROW * 0.32, y0 + ROW / 2, p.arrow, ROW * 0.3, st.fg); tx += ROW * 0.72; }
      if (p.text) { g.textAlign = "left"; g.fillText(p.text, tx, y0 + ROW / 2 + 1); tx += g.measureText(p.text).width + 4; }
      if (p.arrow !== undefined && !arrowLeft) drawArrow(g, tx + ROW * 0.32, y0 + ROW / 2, p.arrow, ROW * 0.3, st.fg);
      x += w + 3;
      if (i < panels.length - 1 && st.bg) { g.fillStyle = "#121212"; g.fillRect(x - 3, y0, 3, ROW); }
    });
    this.x = x0 + total + 6;
    this.count++;
    return this.uv(x0, y0, x0 + total, y0 + ROW);
  }
  /** crop the atlas to the rows actually used (small airports need a tiny texture) and fix up t
   *  coords -> the cropped canvas (hand it to the material as is: no PNG encode / decode round trip) */
  image() {
    if (this.cropped) return this.cropped;
    const Hc = Math.min(this.canvas.height, Math.max(16, this.y + ROW + 4));
    const c = document.createElement("canvas");
    c.width = this.canvas.width; c.height = Hc;
    c.getContext("2d").drawImage(this.canvas, 0, 0);
    for (const r of this.regions) { r.t0 = 1 - r.y1 / Hc; r.t1 = 1 - r.y0 / Hc; }
    this.canvas.width = this.canvas.height = 1; // release the 16 MB working canvas
    this.g = null;
    return (this.cropped = c);
  }
  /** legacy: cropped atlas as a PNG data URL (slow: ~200 ms encode for a hub) */
  url() { return this.image().toDataURL("image/png"); }
}

function drawArrow(g, cx, cy, deg, r, color) {
  g.save();
  g.translate(cx, cy);
  g.rotate((deg * Math.PI) / 180);
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(0, -r); g.lineTo(r * 0.75, -r * 0.1); g.lineTo(r * 0.26, -r * 0.1); g.lineTo(r * 0.26, r);
  g.lineTo(-r * 0.26, r); g.lineTo(-r * 0.26, -r * 0.1); g.lineTo(-r * 0.75, -r * 0.1);
  g.closePath(); g.fill();
  g.restore();
}

/** Arrow angle (deg, 0 = ahead, +right) of a branch direction b seen when travelling along a (ENU 2D). */
export function arrowAngle(ax, ay, bx, by) {
  const cross = ax * by - ay * bx, dot = ax * bx + ay * by;
  const a = (-Math.atan2(cross, dot) * 180) / Math.PI; // left turns negative
  return Math.round(a / 45) * 45;
}

/**
 * Box-shaped sign. pos = ECEF base point; f = [e,n] unit normal of the front face (toward the
 * reader); len/hgt metres; z0 = height of the panel bottom above ground. front/back = atlas uv or null.
 */
export function signGeometry(pos, f0, len, hgt, z0, front, back, body, depth = 0.35) {
  const M = Transforms.eastNorthUpToFixedFrame(pos);
  const fl = Math.hypot(f0[0], f0[1]) || 1, f = [f0[0] / fl, f0[1] / fl];
  const F = [f[0], f[1], 0], U = [0, 0, 1], Rt = [-f[1], f[0], 0]; // right as seen by the reader of the front face
  const C = [0, 0, z0 + hgt / 2];
  const faces = [
    [F, Rt, U, len, hgt, depth / 2, front || body],
    [[-F[0], -F[1], 0], [-Rt[0], -Rt[1], 0], U, len, hgt, depth / 2, back || body],
    [Rt, [-F[0], -F[1], 0], U, depth, hgt, len / 2, body],
    [[-Rt[0], -Rt[1], 0], F, U, depth, hgt, len / 2, body],
    [U, Rt, [-F[0], -F[1], 0], len, depth, hgt / 2, body],
  ];
  const pos3 = new Float64Array(faces.length * 12), nrm = new Float32Array(faces.length * 12), st = new Float32Array(faces.length * 8);
  const idx = new Uint16Array(faces.length * 6);
  const tmp = new Cartesian3(), out = new Cartesian3();
  faces.forEach(([n, r, u, w, h, off, uv], fi) => {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const sts = [[uv.s0, uv.t0], [uv.s1, uv.t0], [uv.s1, uv.t1], [uv.s0, uv.t1]];
    corners.forEach(([a, b], k) => {
      tmp.x = C[0] + n[0] * off + r[0] * a * w / 2 + u[0] * b * h / 2;
      tmp.y = C[1] + n[1] * off + r[1] * a * w / 2 + u[1] * b * h / 2;
      tmp.z = C[2] + n[2] * off + r[2] * a * w / 2 + u[2] * b * h / 2;
      Matrix4.multiplyByPoint(M, tmp, out);
      const vi = fi * 4 + k;
      pos3[vi * 3] = out.x; pos3[vi * 3 + 1] = out.y; pos3[vi * 3 + 2] = out.z;
      tmp.x = n[0]; tmp.y = n[1]; tmp.z = n[2];
      Matrix4.multiplyByPointAsVector(M, tmp, out);
      Cartesian3.normalize(out, out);
      nrm[vi * 3] = out.x; nrm[vi * 3 + 1] = out.y; nrm[vi * 3 + 2] = out.z;
      st[vi * 2] = sts[k][0]; st[vi * 2 + 1] = sts[k][1];
    });
    idx.set([fi * 4, fi * 4 + 1, fi * 4 + 2, fi * 4, fi * 4 + 2, fi * 4 + 3], fi * 6);
  });
  return makeGeometry(pos3, nrm, st, idx);
}

/** Flat text decal lying on the ground; `up` = [e,n] direction the top of the text points to. */
export function decalGeometry(pos, up0, w, h, uv, z) {
  const M = Transforms.eastNorthUpToFixedFrame(pos);
  const ul = Math.hypot(up0[0], up0[1]) || 1, up = [up0[0] / ul, up0[1] / ul];
  const Rt = [up[1], -up[0]];
  const pos3 = new Float64Array(12), nrm = new Float32Array(12), st = new Float32Array(8);
  const tmp = new Cartesian3(), out = new Cartesian3();
  const sts = [[uv.s0, uv.t0], [uv.s1, uv.t0], [uv.s1, uv.t1], [uv.s0, uv.t1]];
  [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(([a, b], k) => {
    tmp.x = Rt[0] * a * w / 2 + up[0] * b * h / 2; tmp.y = Rt[1] * a * w / 2 + up[1] * b * h / 2; tmp.z = z;
    Matrix4.multiplyByPoint(M, tmp, out);
    pos3[k * 3] = out.x; pos3[k * 3 + 1] = out.y; pos3[k * 3 + 2] = out.z;
    tmp.x = 0; tmp.y = 0; tmp.z = 1;
    Matrix4.multiplyByPointAsVector(M, tmp, out);
    Cartesian3.normalize(out, out);
    nrm[k * 3] = out.x; nrm[k * 3 + 1] = out.y; nrm[k * 3 + 2] = out.z;
    st[k * 2] = sts[k][0]; st[k * 2 + 1] = sts[k][1];
  });
  return makeGeometry(pos3, nrm, st, new Uint16Array([0, 1, 2, 0, 2, 3]));
}

function makeGeometry(pos3, nrm, st, idx) {
  for (let i = 0; i < pos3.length; i++) if (!Number.isFinite(pos3[i])) return null;
  for (let i = 0; i < nrm.length; i += 3) if (!(Math.abs(Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]) - 1) < 1e-3)) return null;
  for (let i = 0; i < st.length; i++) if (!(st[i] >= 0 && st[i] <= 1)) return null;
  return new Cesium.Geometry({
    attributes: {
      position: new GeometryAttribute({ componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: pos3 }),
      normal: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: nrm }),
      st: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: st }),
    },
    indices: idx, primitiveType: PrimitiveType.TRIANGLES, boundingSphere: BoundingSphere.fromVertices(pos3),
  });
}

/** Internally lit sign material (emission follows the `night` uniform like the facades).
 *  image: canvas / ImageBitmap (preferred) or URL. */
export function signMaterial(image, translucent = false) {
  return new Cesium.Material({
    fabric: {
      uniforms: { image, night: 0, glow: translucent ? 0.15 : 0.85 },
      source: `czm_material czm_getMaterial(czm_materialInput materialInput) {
        czm_material m = czm_getDefaultMaterial(materialInput);
        vec4 c = texture(image, materialInput.st);
        m.diffuse = c.rgb * 0.92;
        m.alpha = c.a;
        m.emission = c.rgb * night * glow;
        return m;
      }`,
    },
    translucent,
  });
}
