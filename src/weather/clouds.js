// Volumetric-looking 3D clouds around the camera.
//  * Cumulus: Cesium CloudCollection puffs on a world-anchored grid (deterministic per cell, so
//    clouds stay put while you fly around them), clumped with value noise, drifting with the wind
//    aloft, faded with distance, rebuilt only when the camera moves to new cells.
//  * Stratiform decks (BKN/OVC) and cirrus: big curved translucent sheets with an fbm-noise
//    material, a grey ceiling from below and a sunlit white blanket from above.
import * as Cesium from "cesium";

const M_PER_DEG = 111320;
const D2R = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

function hash3(a, b, c) {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// smooth value noise on an integer lattice (used for clumping clouds into fields/streets)
function vnoise(x, y, seed) {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const v = (i, j) => hash3(ix + i, iy + j, seed) / 4294967296;
  return (v(0, 0) * (1 - ux) + v(1, 0) * ux) * (1 - uy) + (v(0, 1) * (1 - ux) + v(1, 1) * ux) * uy;
}

const DECK_GLSL = `
float wxHash(vec2 p) { p = fract(p * vec2(234.34, 435.345)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
float wxNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(wxHash(i), wxHash(i + vec2(1.0, 0.0)), u.x), mix(wxHash(i + vec2(0.0, 1.0)), wxHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float wxFbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 6; i++) { v += a * wxNoise(p); p = m * p; a *= 0.5; }
  return v;
}
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material material = czm_getDefaultMaterial(materialInput);
  vec2 st = materialInput.st;
  vec2 q = ((st - 0.5) * u_size + u_off) / u_feat;
  q.x *= u_stretch;
  float n = wxFbm(q + vec2(0.0, u_seed));
  float detail = wxFbm(q * 4.3 + 7.1);
  float thr = mix(0.78, 0.18, u_cov);
  float d = smoothstep(thr - 0.06, thr + 0.2, n * 0.82 + detail * 0.18);
  float r = length((st - 0.5) * 2.0);
  float edge = 1.0 - smoothstep(0.62, 0.98, r);
  float shade = mix(0.72, 1.08, smoothstep(0.25, 0.85, n + detail * 0.25));
  material.diffuse = u_color.rgb * shade;
  vec2 pm = (st - 0.5) * u_size;
  float hole = u_hole.z > 0.0 ? smoothstep(u_hole.z * 0.55, u_hole.z, length(pm - u_hole.xy)) : 1.0;
  material.alpha = clamp(d, 0.0, 1.0) * edge * hole * u_color.a;
  return material;
}`;

class Deck {
  constructor(scene, seed) {
    this.scene = scene;
    this.seed = seed;
    this.prim = null;
    this.center = null; // [lat, lon]
    this.halfM = 0;
    this.h = 0;
    this.material = new Cesium.Material({
      translucent: true,
      fabric: {
        uniforms: { u_off: new Cesium.Cartesian2(), u_size: new Cesium.Cartesian2(1, 1), u_feat: 9000, u_cov: 0.8, u_stretch: 1, u_seed: seed, u_color: new Cesium.Color(1, 1, 1, 0.9), u_hole: new Cesium.Cartesian3(0, 0, 0) },
        source: DECK_GLSL,
      },
    });
  }
  build(lat, lon, h, halfM) {
    this.dispose();
    const dLat = halfM / M_PER_DEG, dLon = halfM / (M_PER_DEG * Math.max(0.15, Math.cos(lat * D2R)));
    const rect = Cesium.Rectangle.fromDegrees(lon - dLon, Math.max(-89, lat - dLat), lon + dLon, Math.min(89, lat + dLat));
    const appearance = new Cesium.MaterialAppearance({ material: this.material, translucent: true, flat: true, faceForward: true, closed: false });
    this.prim = this.scene.primitives.add(new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({
        geometry: new Cesium.RectangleGeometry({ rectangle: rect, height: h, granularity: 0.04 * D2R, vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }),
      }),
      appearance, asynchronous: false, shadows: Cesium.ShadowMode.DISABLED,
    }));
    this.center = [lat, lon];
    this.halfM = halfM;
    this.h = h;
    const u = this.material.uniforms;
    u.u_size = new Cesium.Cartesian2(2 * halfM, 2 * halfM);
  }
  dispose() {
    if (this.prim) { this.scene.primitives.remove(this.prim); this.prim = null; }
  }
  destroy() { this.dispose(); }
}

/** One cloud layer: a deck (optional) and a cumulus puff field. */
class Layer {
  constructor(sys, idx) {
    this.sys = sys;
    this.idx = idx;
    this.seed = 1000 + idx * 7919;
    this.cells = new Map(); // key -> [puff]
    this.deckBottom = new Deck(sys.scene, 3.1 + idx * 11.7);
    this.deckTop = new Deck(sys.scene, 3.1 + idx * 11.7); // same pattern -> looks like a thick sheet
    this.dLat = 0; this.dLon = 0; // accumulated wind drift (deg)
    this.spec = null;
    this.vis = 0; // fade in/out 0..1
  }
}

export class CloudSystem {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.coll = this.scene.primitives.add(new Cesium.CloudCollection({ noiseDetail: 6 }));
    this.pool = [];
    this.layers = [0, 1, 2, 3].map(i => new Layer(this, i));
    this.lastBuild = 0;
    this.lastCam = null;
    this.puffCount = 0;
    this.enabled = true;
    this._pos = new Cesium.Cartesian3();
    this._col = new Cesium.Color();
    this.anchor = null; // [lat, lon] for deck noise coordinates
    this.convective = false;
    this.storm = false;
    this.inside = 0;
  }

  /** specs: [{cover 0..1, baseM, kind}] sorted by base; flags: {convective, storm, precip} */
  setWeather(specs, flags) {
    this.convective = !!flags.convective;
    this.storm = !!flags.storm;
    const list = specs.slice(0, 4);
    for (let i = 0; i < this.layers.length; i++) {
      const L = this.layers[i];
      const s = list[i] || null;
      const key = s ? `${s.cover.toFixed(2)}|${Math.round(s.baseM)}|${s.kind}|${this.convective}|${this.storm}` : "";
      if (key === L.key) continue;
      L.key = key;
      L.spec = s ? { ...s, thick: thicknessFor(s, this.convective) } : null;
      L.vis = 0; // fade the new sky in
      this.dirtyLook = true;
      this.clearCells(L); // regenerate with new parameters
    }
    this.lastCam = null;
  }

  clearCells(L) {
    for (const puffs of L.cells.values()) for (const p of puffs) this.release(p);
    L.cells.clear();
  }

  acquire(opts) {
    let c = this.pool.pop();
    if (c) {
      c.position = opts.position; c.scale = opts.scale; c.maximumSize = opts.maximumSize; c.slice = opts.slice;
      c.brightness = opts.brightness; c.color = opts.color; c.show = true;
    } else c = this.coll.add(opts);
    this.puffCount++;
    return c;
  }
  release(p) { p.cloud.show = false; this.pool.push(p.cloud); this.puffCount--; }

  /**
   * frame: { camLat, camLon, camH, dt, windDir, windMs, look:{puff:Color, deckBelow:Color, deckAbove:Color, bright}, now }
   */
  update(f) {
    // a NaN here would end up in puff positions / deck rectangles and in the CloudCollection's
    // bounding volume, which breaks Cesium's frustum setup for the whole scene
    if (!(Number.isFinite(f.camLat) && Number.isFinite(f.camLon) && Number.isFinite(f.camH))) { this.coll.show = false; for (const L of this.layers) this.hideDecks(L); this.inside = 0; return; }
    f.dt = clamp(fin(f.dt, 0), 0, 1); f.windDir = fin(f.windDir, 240); f.windMs = clamp(fin(f.windMs, 0), 0, 80);
    // the volumetric clouds (volumetric.js) are drawing: puffs and sheets stay hidden (cells freed)
    if (f.suppress) {
      this.coll.show = false;
      for (const L of this.layers) { this.hideDecks(L); if (L.cells.size) this.clearCells(L); L.vis = 0; }
      this.inside = 0; this.lastCam = null;
      return;
    }
    const show = this.enabled && f.camH < 90000;
    this.coll.show = show;
    for (const L of this.layers) {
      const target = show && L.spec ? 1 : 0;
      L.vis += (target - L.vis) * Math.min(1, f.dt * 0.8);
      if (!L.spec) { if (L.cells.size) this.clearCells(L); this.hideDecks(L); continue; }
      // wind drift: winds aloft are stronger than the 10 m surface wind
      const toward = (f.windDir + 180) * D2R;
      const k = L.spec.kind === "high" ? 3.2 : L.spec.kind === "mid" ? 2.2 : 1.5;
      const v = Math.min(60, f.windMs * k + 1.5);
      const vN = Math.cos(toward) * v, vE = Math.sin(toward) * v;
      L.dLat += (vN * f.dt) / M_PER_DEG;
      L.dLon += (vE * f.dt) / (M_PER_DEG * Math.max(0.15, Math.cos(f.camLat * D2R)));
      if (!Number.isFinite(L.dLat) || !Number.isFinite(L.dLon)) { L.dLat = 0; L.dLon = 0; }
    }
    if (!show) { for (const L of this.layers) this.hideDecks(L); this.inside = 0; return; }

    if (!this.anchor || Math.abs(this.anchor[0] - f.camLat) > 3 || Math.abs(this.anchor[1] - f.camLon) > 3) this.anchor = [f.camLat, f.camLon];
    const R = clamp(16000 + f.camH * 0.9, 16000, 42000);
    const moved = !this.lastCam || Math.abs(this.lastCam[0] - f.camLat) * M_PER_DEG > 600 || Math.abs(this.lastCam[1] - f.camLon) * M_PER_DEG * Math.cos(f.camLat * D2R) > 600 || Math.abs(this.lastCam[2] - R) > 3000;
    if (moved || f.now - this.lastBuild > 4000) {
      this.lastBuild = f.now;
      this.lastCam = [f.camLat, f.camLon, R];
      for (const L of this.layers) if (L.spec) this.rebuildCells(L, f, R);
    }
    // puff positions/colours: ~8 Hz is plenty for slow wind drift and keeps the frame cost tiny
    if (moved || f.now - (this.lastPuffs || 0) > 120 || this.dirtyLook || f.flashing || (f.hole?.key !== this.holeKey && ((this.holeKey = f.hole?.key), true))) { this.lastPuffs = f.now; this.dirtyLook = false; this.updatePuffs(f, R); }
    this.updateDecks(f);
  }

  hideDecks(L) { if (L.deckBottom.prim) L.deckBottom.prim.show = false; if (L.deckTop.prim) L.deckTop.prim.show = false; }

  rebuildCells(L, f, R) {
    const s = L.spec;
    const deck = s.cover >= 0.62 && s.kind !== "high";
    if (s.kind === "high" && !this.storm) { if (L.cells.size) this.clearCells(L); return; } // cirrus: deck only
    const S = s.kind === "low" ? 2600 : 3400; // cell size (m)
    const dLatCell = S / M_PER_DEG;
    const fLat = f.camLat - L.dLat, fLon = f.camLon - L.dLon;
    const iy0 = Math.floor(fLat / dLatCell), n = Math.ceil(R / S);
    const want = new Set();
    const budget = this.storm || this.convective ? 520 : 420;
    for (let j = -n; j <= n; j++) {
      const iy = iy0 + j;
      const rowLat = (iy + 0.5) * dLatCell;
      const dLonCell = S / (M_PER_DEG * Math.max(0.15, Math.cos(rowLat * D2R)));
      const ix0 = Math.floor(fLon / dLonCell);
      const dy = j * S;
      const m = Math.ceil(Math.sqrt(Math.max(0, R * R - dy * dy)) / S);
      for (let i = -m; i <= m; i++) {
        const ix = ix0 + i;
        const key = `${ix},${iy}`;
        want.add(key);
        if (L.cells.has(key)) continue;
        L.cells.set(key, this.makeCell(L, ix, iy, rowLat, dLatCell, dLonCell, deck));
      }
    }
    for (const [key, puffs] of L.cells) if (!want.has(key)) { for (const p of puffs) this.release(p); L.cells.delete(key); }
    // hard cap: drop the farthest cells' puffs if over budget
    let count = 0;
    for (const puffs of L.cells.values()) count += puffs.length;
    if (count > budget) {
      const arr = [...L.cells.entries()].map(([k, p]) => { const q = p[0]; const d = q ? (q.lat - fLat) ** 2 + ((q.lon - fLon) * Math.cos(fLat * D2R)) ** 2 : 0; return [k, p, d]; });
      arr.sort((a, b) => b[2] - a[2]);
      for (const [k, p] of arr) { if (count <= budget) break; if (!p.length) continue; count -= p.length; for (const q of p) this.release(q); L.cells.set(k, []); }
    }
  }

  makeCell(L, ix, iy, rowLat, dLatCell, dLonCell, deck) {
    const s = L.spec;
    const r = rng(hash3(ix, iy, L.seed));
    const clump = vnoise(ix / 4.2, iy / 4.2, L.seed + 17) * 0.65 + vnoise(ix / 1.7, iy / 1.7, L.seed + 29) * 0.35;
    let p;
    if (deck) p = 0.4 * clump + 0.1;
    else p = clamp(s.cover * (0.25 + 1.5 * clump) - 0.05, 0, 0.97);
    if (r() > p) return [];
    const puffs = [];
    const lat = (iy + 0.2 + 0.6 * r()) * dLatCell;
    const lon = (ix + 0.2 + 0.6 * r()) * dLonCell;
    const mLon = M_PER_DEG * Math.cos(rowLat * D2R);
    const base = s.baseM + (r() - 0.5) * 120;
    const W = (deck ? 2200 : 1300) + r() * (deck ? 1800 : 1500) * (0.6 + s.cover);
    const H = deck ? W * (0.28 + r() * 0.12) : W * (0.42 + r() * 0.2);
    const add = (dx, dy, dz, w, h, bright = 1) => {
      const q = { lat: lat + dy / M_PER_DEG, lon: lon + dx / mLon, h: base + dz, w, hh: h, bright, cloud: null };
      const aspect = h / w;
      q.cloud = this.acquire({
        position: Cesium.Cartesian3.fromDegrees(q.lon + L.dLon, q.lat + L.dLat, q.h, undefined, this._pos),
        scale: new Cesium.Cartesian2(w, h), maximumSize: new Cesium.Cartesian3(16 + r() * 6, (16 + r() * 6) * aspect * 1.15, 12 + r() * 4),
        slice: 0.3 + r() * 0.2, brightness: bright, color: Cesium.Color.WHITE.withAlpha(0),
      });
      puffs.push(q);
    };
    add(0, 0, H * 0.45, W, H);
    const sides = deck ? 1 + Math.floor(r() * 2) : 2 + Math.floor(r() * 3);
    for (let k = 0; k < sides; k++) {
      const a = r() * Math.PI * 2, d = W * (0.28 + r() * 0.25);
      const w = W * (0.45 + r() * 0.3);
      add(Math.cos(a) * d, Math.sin(a) * d * 0.7, H * (0.25 + r() * 0.2), w, w * (H / W) * (0.9 + r() * 0.3), 0.9);
    }
    // convective towers (towering cumulus / cumulonimbus with an anvil)
    const tower = !deck && s.kind === "low" && (this.storm ? r() < 0.42 : this.convective ? r() < 0.25 : s.cover > 0.4 && r() < 0.08);
    if (tower) {
      const top = this.storm ? 7000 + r() * 4000 : 2500 + r() * 2500;
      // Bounded: puff width shrinks geometrically, which on its own converges below `top` for
      // small cells (infinite loop + unbounded puff allocation). Floor the width so each step
      // rises, and hard-cap the number of steps.
      let z = H * 0.8, w = W * 0.85, steps = 0;
      const minW = W * 0.4;
      while (z < top && steps++ < 28) {
        const hh = w * 0.62;
        add((r() - 0.5) * w * 0.25, (r() - 0.5) * w * 0.25, z + hh * 0.4, w, hh, 1);
        z += hh * 0.62;
        w = Math.max(minW, w * (this.storm ? 0.93 : 0.86));
      }
      const anvilZ = Math.min(top, z);
      if (this.storm) { const aw = W * (2.6 + r()); add(aw * 0.15, 0, anvilZ + 200, aw, aw * 0.18, 1); add(-aw * 0.2, aw * 0.1, anvilZ, aw * 0.8, aw * 0.16, 1); }
    }
    return puffs;
  }

  updatePuffs(f, R) {
    const col = this._col;
    const look = f.look;
    const fadeStart = R * 0.72;
    const cosLat = Math.cos(f.camLat * D2R);
    let inside = 0;
    for (const L of this.layers) {
      if (!L.spec || !L.cells.size) continue;
      // stratocumulus puffs of a solid deck only read well from below; fade them out above the sheet
      const isDeck = L.spec.cover >= 0.62 && L.spec.kind !== "high";
      const vis = L.vis * (isDeck ? 1 - smooth(L.spec.baseM + L.spec.thick * 0.6, L.spec.baseM + L.spec.thick + 300, f.camH) : 1);
      for (const puffs of L.cells.values()) {
        for (const q of puffs) {
          const lat = q.lat + L.dLat, lon = q.lon + L.dLon;
          const dy = (lat - f.camLat) * M_PER_DEG, dx = (lon - f.camLon) * M_PER_DEG * cosLat;
          const dz = q.h - f.camH;
          const d = Math.sqrt(dx * dx + dy * dy);
          let a = (1 - smooth(fadeStart, R, d)) * vis;
          if (f.hole && q.h < f.camH) {
            const hy = (lat - f.hole.lat) * M_PER_DEG, hx = (lon - f.hole.lon) * M_PER_DEG * cosLat;
            a *= smooth(f.hole.r * 0.55, f.hole.r + q.w * 0.5, Math.sqrt(hx * hx + hy * hy));
          }
          const c = q.cloud;
          c.position = Cesium.Cartesian3.fromDegrees(lon, lat, q.h, undefined, this._pos);
          // shade: bases darker than tops, whole cloud tinted by the time of day / storminess
          const top = clamp((q.h - L.spec.baseM) / 1500, 0, 1);
          const k = Math.min(1, look.bright * (0.9 + 0.1 * top) * (0.94 + 0.06 * q.bright));
          col.red = look.puff.red * k; col.green = look.puff.green * k; col.blue = look.puff.blue * k; col.alpha = a * look.puff.alpha;
          c.color = col;
          c.brightness = clamp(look.bright * (0.85 + 0.15 * top), 0.1, 1);
          // camera inside the puff -> whiteout
          const rr = q.w * 0.38, rh = q.hh * 0.4;
          if (d < rr && Math.abs(dz) < rh) inside = Math.max(inside, (1 - d / rr) * (1 - Math.abs(dz) / rh) * 1.6 * vis);
        }
      }
    }
    this.inside = Math.min(1, inside);
  }

  updateDecks(f) {
    const cosLat = Math.cos(f.camLat * D2R);
    let inDeck = 0;
    for (const L of this.layers) {
      const s = L.spec;
      const wantDeck = s && (s.cover >= 0.62 || s.kind === "high") && f.camH < 80000;
      if (!wantDeck) { this.hideDecks(L); continue; }
      const halfM = clamp(45000 + f.camH * 1.4, 45000, 110000);
      const decks = s.kind === "high" ? [[L.deckBottom, s.baseM]] : [[L.deckBottom, s.baseM], [L.deckTop, s.baseM + s.thick]];
      for (const [deck, h] of decks) {
        const c = deck.center;
        const far = !c || Math.abs(c[0] - f.camLat) * M_PER_DEG > halfM * 0.28 || Math.abs(c[1] - f.camLon) * M_PER_DEG * cosLat > halfM * 0.28 || Math.abs(deck.h - h) > 1 || Math.abs(deck.halfM - halfM) > halfM * 0.3;
        if (far) deck.build(f.camLat, f.camLon, h, halfM);
        deck.prim.show = true;
        const u = deck.material.uniforms;
        // noise coordinates are anchored to the world (minus the wind drift) so the pattern is stable
        const offE = (deck.center[1] - this.anchor[1] - L.dLon) * M_PER_DEG * Math.cos(deck.center[0] * D2R);
        const offN = (deck.center[0] - this.anchor[0] - L.dLat) * M_PER_DEG;
        u.u_off = setC2(u.u_off, offE, offN);
        u.u_cov = s.kind === "high" ? clamp(s.cover * 0.85, 0.15, 0.85) : clamp(s.cover, 0, 1);
        u.u_feat = s.kind === "high" ? 14000 : 7000;
        u.u_stretch = s.kind === "high" ? 0.35 : 1;
        const below = f.camH < h;
        const base = s.kind === "high" ? f.look.deckAbove : below ? f.look.deckBelow : f.look.deckAbove;
        const alpha = (s.kind === "high" ? 0.5 * s.cover : (deck === L.deckTop ? 0.6 : 0.55) + 0.35 * s.cover) * L.vis * (1 - smooth(50000, 80000, f.camH));
        // looking down through the layer at the focused airport: open a clearing so it stays visible
        if (f.hole && f.camH > h) {
          const hx = (f.hole.lon - deck.center[1]) * M_PER_DEG * Math.cos(deck.center[0] * D2R), hy = (f.hole.lat - deck.center[0]) * M_PER_DEG;
          u.u_hole = setC3(u.u_hole, hx, hy, f.hole.r);
        } else u.u_hole = setC3(u.u_hole, 0, 0, 0);
        const uc = u.u_color; uc.red = base.red; uc.green = base.green; uc.blue = base.blue; uc.alpha = alpha; u.u_color = uc;
      }
      if (s.kind !== "high" && s.cover >= 0.7) {
        const lo = s.baseM, hi = s.baseM + s.thick;
        if (f.camH > lo - 60 && f.camH < hi + 60) inDeck = Math.max(inDeck, Math.min(smooth(lo - 60, lo + 120, f.camH), 1 - smooth(hi - 120, hi + 60, f.camH)) * s.cover * L.vis);
      }
    }
    this.inside = Math.max(this.inside, inDeck);
  }

  owns(o) { return o === this.coll || this.layers.some(L => (L.deckBottom.prim && o === L.deckBottom.prim) || (L.deckTop.prim && o === L.deckTop.prim)); }

  /** throw away every cloud primitive (puffs + decks) and start from a fresh CloudCollection */
  rebuild() {
    const show = this.coll.show;
    for (const L of this.layers) { L.cells.clear(); L.deckBottom.dispose(); L.deckTop.dispose(); L.deckBottom.center = L.deckTop.center = null; }
    this.scene.primitives.remove(this.coll);
    this.coll = this.scene.primitives.add(new Cesium.CloudCollection({ noiseDetail: 6 }));
    this.coll.show = show;
    this.pool = [];
    this.puffCount = 0;
    this.lastCam = null;
    this.dirtyLook = true;
  }

  setEnabled(v) {
    this.enabled = v;
    if (!v) for (const L of this.layers) { this.clearCells(L); this.hideDecks(L); }
    this.lastCam = null;
  }

  destroy() {
    for (const L of this.layers) { L.deckBottom.destroy(); L.deckTop.destroy(); }
    this.scene.primitives.remove(this.coll);
  }
}

function thicknessFor(s, convective) {
  if (s.kind === "high") return 300;
  if (s.cover >= 0.95) return s.kind === "low" ? 900 : 1100;
  if (s.cover >= 0.62) return 650;
  return convective ? 1500 : 800;
}
function setC3(c, x, y, z) { c = c || new Cesium.Cartesian3(); c.x = x; c.y = y; c.z = z; return c; }
function setC2(c, x, y) { c = c || new Cesium.Cartesian2(); c.x = x; c.y = y; return c; }
