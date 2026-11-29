// Restyles the airport scenes (built by src/airport/airportScene.js) into the miniature palette
// while diorama mode is on, without touching that module: per-instance-colour primitives get a
// twin appearance whose fragment shader remaps the known airport colours (grey apron -> warm sand,
// grey roofs -> white ...), and the facade materials get lighter walls. Fully reversible.
import * as Cesium from "cesium";

// [from rgb (0..255), to rgb] — must match the palette constants of airportScene.js
const MAP = [
  [[118, 120, 122], [214, 188, 150]], // apron -> sand
  [[70, 72, 72], [168, 160, 146]], // shoulders -> dusty edge
  [[150, 155, 162], [240, 240, 236]], // roofs -> white
  [[170, 174, 178], [232, 234, 236]], // hangar roofs
  [[205, 208, 212], [244, 244, 242]], // tower
  [[150, 154, 158], [226, 228, 230]], // light masts
  [[96, 92, 70], [176, 160, 118]], // unpaved runway
];

const remapGlsl = () => {
  const f = v => (v / 255).toFixed(4);
  const lines = MAP.map(([a, b]) => `  if (distance(c.rgb, vec3(${a.map(f).join(",")})) < 0.012) return vec4(${b.map(f).join(",")}, c.a);`);
  return `vec4 dio_remap(vec4 c) {\n${lines.join("\n")}\n  return c;\n}\n`;
};

let fsCache = null;
function remappedFS() {
  if (fsCache) return fsCache;
  const stock = new Cesium.PerInstanceColorAppearance({ flat: false });
  let src = stock.fragmentShaderSource;
  src = src.replace("vec4 color = czm_gammaCorrect(v_color);", "vec4 color = czm_gammaCorrect(dio_remap(v_color));");
  if (!src.includes("dio_remap(v_color)")) return null;
  fsCache = remapGlsl() + src;
  return fsCache;
}

const WALL = new Cesium.Color(0.93, 0.93, 0.92, 1), HANGAR_WALL = new Cesium.Color(0.9, 0.91, 0.92, 1), GLASS = new Cesium.Color(0.36, 0.55, 0.62, 1);

export class AirportRecolor {
  constructor() {
    this.swapped = new Map(); // primitive -> original appearance
    this.mats = new Map(); // material -> {wall, glass}
    this.twins = new Map(); // "closed|translucent" -> appearance
  }

  twin(app) {
    const key = `${app.closed}|${app.translucent}`;
    let t = this.twins.get(key);
    if (!t) {
      const fs = remappedFS();
      if (!fs) return null;
      t = new Cesium.PerInstanceColorAppearance({ flat: false, closed: app.closed, translucent: app.translucent, fragmentShaderSource: fs });
      this.twins.set(key, t);
    }
    return t;
  }

  /** apply to every airport scene currently streamed in (cheap; call ~1/s) */
  apply(apMgr) {
    if (!apMgr) return;
    for (const { scene } of apMgr.scenes.values()) {
      if (!scene?.root) continue;
      walk(scene.root, p => {
        if (this.swapped.has(p)) return;
        const app = p.appearance;
        if (!(app instanceof Cesium.PerInstanceColorAppearance) || app.flat) return;
        const t = this.twin(app);
        if (!t) return;
        this.swapped.set(p, app);
        p.appearance = t;
      });
      for (const m of scene.materials || []) {
        if (this.mats.has(m) || !m.uniforms?.wall) continue;
        this.mats.set(m, { wall: m.uniforms.wall, glass: m.uniforms.glass });
        const hangar = m.uniforms.lo > 0.5;
        m.uniforms.wall = hangar ? HANGAR_WALL : WALL;
        m.uniforms.glass = GLASS;
      }
    }
  }

  restore() {
    for (const [p, app] of this.swapped) { if (!p.isDestroyed?.()) p.appearance = app; }
    for (const [m, u] of this.mats) { try { m.uniforms.wall = u.wall; m.uniforms.glass = u.glass; } catch { /* destroyed */ } }
    this.swapped.clear();
    this.mats.clear();
  }
}

function walk(col, fn) {
  if (!col || col.isDestroyed?.()) return;
  const n = col.length;
  if (typeof n !== "number") return;
  for (let i = 0; i < n; i++) {
    const p = col.get(i);
    if (!p) continue;
    if (p instanceof Cesium.PrimitiveCollection) walk(p, fn);
    else if (p instanceof Cesium.Primitive) fn(p);
  }
}
