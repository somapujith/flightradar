// Extruded area buildings in a clean "architectural model" material: white / light-grey bodies,
// soft ambient occlusion towards the ground, slightly brighter roofs and warm windows at night.
import * as Cesium from "cesium";
import { fromLocal, toLocal } from "../core/geo.js";
import { Mesh, detailAppearance, detailPrimitive } from "../airport/mesh.js";
import { addBuilding } from "../airport/buildings.js";
import { AIRPORT_PALETTE } from "../airport/palette.js";
import { buildingColor } from "./palette.js";

const MAX_3D = 7000;
const CHUNK = 900;

const VS = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec4 color;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_color;
void main() {
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_color = color;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

// material: shading lives here because material uniforms are only visible inside the material source
const MAT = `
in vec4 v_color;
float dio_hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
czm_material czm_getMaterial(czm_materialInput mi) {
  czm_material m = czm_getDefaultMaterial(mi);
  vec3 pos = -mi.positionToEyeEC;
  vec3 rel = pos - cEC;
  vec3 up = normalize(upEC);
  float hz = dot(rel, rel) - dot(rel, up) * dot(rel, up);
  float h = dot(rel, up) + hz / 12742000.0;          // height above the curved ground
  vec3 n = normalize(mi.normalEC);
  float roof = smoothstep(0.6, 0.9, dot(n, up));
  vec3 base = v_color.rgb;
  float ao = mix(0.58, 1.0, smoothstep(0.0, 9.0, h));  // contact occlusion at the foot of the walls
  m.diffuse = base * mix(ao, 1.06, roof);
  m.specular = 0.04;
  m.shininess = 12.0;
  // night: lit windows on the walls (storey rows x bays along the facade)
  if (night > 0.02 && roof < 0.5) {
    vec3 t = normalize(cross(up, n));
    float along = dot(rel, t);
    vec2 cell = vec2(floor(along / 3.4), floor(h / 3.3));
    vec2 f = vec2(fract(along / 3.4), fract(h / 3.3));
    float win = step(0.22, f.x) * step(f.x, 0.78) * step(0.3, f.y) * step(f.y, 0.78) * step(2.2, h);
    float on = step(0.52, dio_hash(cell + v_color.rg * 97.0));
    vec3 warm = mix(vec3(1.0, 0.78, 0.45), vec3(0.85, 0.92, 1.0), step(0.85, dio_hash(cell.yx + 3.1)));
    m.emission = warm * win * on * night * 0.85;
    m.diffuse *= 1.0 - 0.55 * night;
  }
  return m;
}`;

const FS = `
in vec3 v_positionEC;
in vec3 v_normalEC;
void main() {
  vec3 positionToEyeEC = -v_positionEC;
  vec3 normalEC = normalize(v_normalEC);
  czm_materialInput mi;
  mi.normalEC = normalEC;
  mi.positionToEyeEC = positionToEyeEC;
  czm_material material = czm_getMaterial(mi);
  // soft "studio" lighting: wrapped diffuse + sky fill so shaded walls never go black
  float ndl = dot(normalEC, czm_lightDirectionEC);
  float wrap = clamp(ndl * 0.6 + 0.4, 0.0, 1.0);
  float sky = 0.55 + 0.25 * normalEC.y;
  vec3 light = czm_lightColorHdr;
  float li = clamp(max(light.r, max(light.g, light.b)) / 2.0, 0.15, 1.15);
  vec3 col = material.diffuse * (0.42 * sky + 0.7 * wrap * li);
  out_FragColor = vec4(col + material.emission, 1.0);
}`;

export class DioramaBuildings {
  constructor(viewer, area, ap, layout) {
    this.viewer = viewer;
    this.root = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.material = new Cesium.Material({
      fabric: { type: "DioramaBuilding", uniforms: { cEC: new Cesium.Cartesian3(), upEC: new Cesium.Cartesian3(0, 0, 1), night: 0 }, source: MAT },
      translucent: false,
    });
    this.appearance = new Cesium.MaterialAppearance({
      material: this.material, materialSupport: Cesium.MaterialAppearance.MaterialSupport.BASIC,
      vertexShaderSource: VS, fragmentShaderSource: FS, closed: true, faceForward: false, translucent: false,
    });
    this.count = 0;
    this.build(area, ap, layout);
  }

  build(area, ap, layout) {
    const skip = airportFootprints(ap, layout, area);
    const list = [];
    for (const b of area.buildings) {
      if (skip(b)) continue;
      list.push(b);
      if (list.length >= MAX_3D) break;
    }
    const P = Object.fromEntries(Object.entries(AIRPORT_PALETTE).map(([key, value]) => [key, [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16))]));
    const cart = (x, y, z) => { const [lat, lon] = fromLocal(ap.lat, ap.lon, x, y); return Cesium.Cartesian3.fromDegrees(lon, lat, z); };
    const body = new Mesh(cart), detail = new Mesh(cart);
    const detailContext = { P, stats: { buildings: 0 }, apronDir: () => null };
    const kx = area.kx, ky = area.ky;
    let inst = [];
    const flush = () => {
      if (!inst.length) return;
      this.root.add(new Cesium.Primitive({
        geometryInstances: inst, appearance: this.appearance, asynchronous: true, allowPicking: false,
        releaseGeometryInstances: true, compressVertices: false, shadows: Cesium.ShadowMode.ENABLED,
      }));
      inst = [];
    };
    for (const b of list) {
      // Area-only terminal outlines need the same architectural treatment as airport
      // layouts; a featureless extrusion otherwise hides roofs, glazing and equipment.
      if (b.kind === "terminal" || b.kind === "transportation") {
        const pts = [];
        for (let i = 0; i < b.ring.length; i += 2) pts.push(toLocal(ap.lat, ap.lon, area.lat0 + b.ring[i + 1] / ky, area.lon0 + b.ring[i] / kx));
        addBuilding(body, detail, { pts, h: b.h, minH: b.minH, kind: "terminal", id: b.seed }, detailContext);
        continue;
      }
      // clean ring: no NaN, no consecutive points closer than 0.5 m, no closing duplicate
      const r = b.ring, deg = [];
      let px = NaN, py = NaN, fx = NaN, fy = NaN;
      for (let i = 0; i < r.length; i += 2) {
        const x = r[i], y = r[i + 1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (deg.length && Math.hypot(x - px, y - py) < 0.5) continue;
        if (!deg.length) { fx = x; fy = y; }
        deg.push(area.lon0 + x / kx, area.lat0 + y / ky);
        px = x; py = y;
      }
      if (deg.length >= 6 && Math.hypot(px - fx, py - fy) < 0.5) deg.length -= 2;
      if (deg.length < 6 || !(b.h > b.minH + 0.5)) continue;
      try {
        inst.push(new Cesium.GeometryInstance({
          geometry: new Cesium.PolygonGeometry({
            polygonHierarchy: new Cesium.PolygonHierarchy(Cesium.Cartesian3.fromDegreesArray(deg)),
            height: b.minH, extrudedHeight: b.h, closeBottom: false, granularity: 0.01,
            vertexFormat: Cesium.MaterialAppearance.MaterialSupport.BASIC.vertexFormat,
          }),
          attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(buildingColor(b.kind, b.seed))) },
        }));
      } catch { /* degenerate footprint */ }
      if (inst.length >= CHUNK) flush();
    }
    flush();
    if (!body.empty || !detail.empty) {
      this.airportDetail = detailAppearance(Cesium.Color.fromCssColorString(AIRPORT_PALETTE.glass));
      for (const mesh of [body, detail]) for (const group of mesh.instances()) this.root.add(detailPrimitive(group, this.airportDetail.appearance, Cesium.ShadowMode.ENABLED));
    }
    this.count = list.length;
  }

  update(cEC, upEC, night) {
    const u = this.material.uniforms;
    if (this.airportDetail) this.airportDetail.material.uniforms.night = night;
    u.cEC = cEC; u.upEC = upEC; u.night = night;
  }

  set show(v) { this.root.show = v; }
  destroy() { this.viewer.scene.primitives.remove(this.root); }
}

/** predicate: is this area building already modelled by the airport scene (OSM layout)? */
function airportFootprints(ap, layout, area) {
  const blds = layout && !layout.synthetic ? layout.buildings || [] : [];
  if (!blds.length) return () => false;
  // layout buildings are in airport-local metres; convert the area building centroid to that frame
  const boxes = blds.map(b => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of b.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return { x0: x0 - 2, y0: y0 - 2, x1: x1 + 2, y1: y1 + 2, pts: b.pts };
  });
  return b => {
    const lat = area.lat0 + b.cy / area.ky, lon = area.lon0 + b.cx / area.kx;
    const [x, y] = toLocal(ap.lat, ap.lon, lat, lon);
    for (const q of boxes) {
      if (x < q.x0 || x > q.x1 || y < q.y0 || y > q.y1) continue;
      if (inPoly(x, y, q.pts)) return true;
    }
    return false;
  };
}
function inPoly(x, y, pts) {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}
