// Night light pools on the apron: additive, soft-edged quads lying on the ground (headlight beams
// in front of moving vehicles, the warm pool under a docked jet-bridge cab). Pooled Primitives (one
// draw call each in the translucent pass), placed per frame by matrix; capped by the quality tier.
import * as Cesium from "cesium";

const { Matrix4, Cartesian3, Color, Primitive, GeometryInstance, Geometry, GeometryAttribute, ComponentDatatype, PrimitiveType, BoundingSphere, MaterialAppearance, Material, BlendingState } = Cesium;

/** unit quad on the ground: x 0..1 (forward), y -0.5..0.5, z 0 */
function quad() {
  return new Geometry({
    attributes: {
      position: new GeometryAttribute({ componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: new Float64Array([0, -0.5, 0, 1, -0.5, 0, 1, 0.5, 0, 0, 0.5, 0]) }),
      normal: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]) }),
      st: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]) }),
    },
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: new BoundingSphere(new Cartesian3(0.5, 0, 0), 0.71),
  });
}

/** headlight beam on the ground: bright near the bumper, fading with distance, soft sides */
function beamCanvas() {
  const W = 64, H = 32, c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d"), img = g.createImageData(W, H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const u = i / (W - 1), v = j / (H - 1) - 0.5;
    const spread = 0.12 + 0.3 * u; // the beam widens with distance
    const lat = Math.exp(-(v * v) / (2 * spread * spread * 0.35));
    const a = Math.min(1, u * 7) * Math.pow(1 - u, 1.6) * lat;
    const k = (j * W + i) * 4;
    img.data[k] = 255; img.data[k + 1] = 255; img.data[k + 2] = 255; img.data[k + 3] = Math.round(255 * a);
  }
  g.putImageData(img, 0, 0);
  return c;
}
function roundCanvas() {
  const S = 64, c = document.createElement("canvas");
  c.width = S; c.height = S;
  const g = c.getContext("2d"), grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grd.addColorStop(0, "rgba(255,255,255,1)"); grd.addColorStop(0.35, "rgba(255,255,255,0.55)");
  grd.addColorStop(0.7, "rgba(255,255,255,0.14)"); grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd; g.fillRect(0, 0, S, S);
  return c;
}

export class LightPools {
  constructor(collection) {
    this.col = collection;
    this.items = []; this.used = 0; this.created = 0;
    this.images = null;
    this._m = new Matrix4(); this._t = new Cartesian3(); this._s = new Cartesian3();
  }

  begin() { this.used = 0; this.created = 0; }

  /** one pool: vehicle/frame matrix M; quad from x0 (local, forward) of length len, width w, at local (·, y, z) */
  add(max, M, kind, x0, y, len, w, r, g, b, a) {
    if (this.used >= max) return;
    let it = this.items[this.used];
    if (!it || it.kind !== kind) {
      if (it) { this.col.remove(it.prim); this.items[this.used] = null; it = null; }
      if (this.created >= 2) return;
      this.created++;
      it = this.items[this.used] = this.make(kind);
    }
    this.used++;
    this._t.x = x0; this._t.y = y; this._t.z = 0.03;
    Matrix4.multiplyByTranslation(M, this._t, this._m);
    this._s.x = len; this._s.y = w; this._s.z = 1;
    Matrix4.multiplyByScale(this._m, this._s, it.prim.modelMatrix);
    const c = it.color;
    if (c.red !== r || c.green !== g || c.blue !== b || c.alpha !== a) { c.red = r; c.green = g; c.blue = b; c.alpha = a; it.mat.uniforms.color = c; }
    it.prim.show = true;
  }

  make(kind) {
    this.images ||= { beam: beamCanvas(), round: roundCanvas() };
    const color = new Color(1, 0.9, 0.75, 0.5);
    const mat = Material.fromType("Image", { image: this.images[kind === "beam" ? "beam" : "round"], color });
    const prim = new Primitive({
      geometryInstances: new GeometryInstance({ geometry: quad(), modelMatrix: Matrix4.IDENTITY }),
      appearance: new MaterialAppearance({
        material: mat, translucent: true, flat: true, closed: false, faceForward: false,
        renderState: { depthTest: { enabled: true }, depthMask: false, blending: BlendingState.ADDITIVE_BLEND, cull: { enabled: false } },
      }),
      asynchronous: false, allowPicking: false, compressVertices: false, releaseGeometryInstances: false, show: false,
      modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    });
    prim._gfx = true;
    this.col.add(prim);
    return { kind, prim, mat, color };
  }

  /** hide the pools not used this frame */
  end() { for (let i = this.used; i < this.items.length; i++) if (this.items[i]) this.items[i].prim.show = false; }

  hideAll() { for (const it of this.items) if (it) it.prim.show = false; }
}
