// Airframe effect anchors in the Cesium model frame [forward, left, up] (metres, before the model
// scale): engine exhausts, wingtips, flap tips, wing upper surface, main / nose gear contact points.
// Derived from the shared fleet metadata (models/fleet.json + the web model manifest that the
// aircraft layer registers on the same table), so they match the 3D models; per-type engine counts
// (quads, tri-jets) on top. entry.fx.enginePositionsMC from the render add-on wins when present.

// procedural model build parameters (scripts/build-models.mjs): wing root leading edge, root chord
// and tip chord as fractions of the length, gear lateral offset (m) and wheel radius (m)
const WING = {
  narrow: { le: 0.085, rc: 0.175, tc: 0.043, gear: 3.8, wheel: 0.57, sweep: 25 },
  wide: { le: 0.107, rc: 0.18, tc: 0.038, gear: 5.5, wheel: 0.66, sweep: 31.6 },
  heavy: { le: 0.12, rc: 0.184, tc: 0.042, gear: 5.5, wheel: 0.63, sweep: 37.5 },
  regional: { le: 0.079, rc: 0.158, tc: 0.041, gear: 2.8, wheel: 0.45, sweep: 23 },
  bizjet: { le: 0.025, rc: 0.172, tc: 0.049, gear: 1.8, wheel: 0.33, sweep: 28 },
  turboprop: { le: 0.088, rc: 0.096, tc: 0.055, gear: 1.25, wheel: 0.42, sweep: 2 },
  light: { le: 0.1, rc: 0.17, tc: 0.15, gear: 1.1, wheel: 0.24, sweep: 0 },
  heli: { le: 0, rc: 0.1, tc: 0.1, gear: 1.0, wheel: 0.2, sweep: 0 },
};
const MAIN_GEAR_X = { narrow: -0.024, wide: -0.005, heavy: 0.006, regional: -0.019, bizjet: -0.082, turboprop: 0.036, light: 0.05, heli: 0 };

// engine count by ICAO type where it differs from the category default
const QUADS = /^(A34[2356]|A38|B74|A124|A225|IL96|IL76|C17|B52|A400|BA46|RJ[18]|C130|C30J|AN12|AN22|DHC7|AN7)/;
const TRIJETS = /^(MD11|DC10|L101|B72|TU54|YK40|F900|FA7X|FA8X|FA50)/;
const PROPS = /^(AT4|AT7|DH8|SF34|SB20|D328|JS41|F50|E120|AN2[46]|C130|C30J|A400|C208|PC12|B350|BE20|DHC6|L410)/;

const cache = new Map();

/** is this aircraft a jet (can make contrails)? */
export function isJet(cat, type) {
  if (cat === "turboprop" || cat === "light" || cat === "heli") return false;
  return !PROPS.test(type || "");
}

/**
 * Anchors for a model key (e.g. "narrow", "web:narrow_b737") + ICAO type.
 * Result (cached): { len, span, go (ground offset), engR, engines: [[x,y,z]...] exhaust exits,
 *   tipL, tipR, flapL, flapR, gearL, gearR, nose, wing: { rootY, rootLE, rootC, tipLE, tipC, tipZ, rootZ } }
 */
export function airframeOf(fleet, key, cat, type) {
  const k = `${key}|${type || ""}`;
  let a = cache.get(k);
  if (a) return a;
  const meta = fleet[key] || fleet[cat] || fleet.narrow;
  const base = fleet[cat] || fleet.narrow; // procedural model of the category (paint.eng)
  const W = WING[cat] || WING.narrow;
  const L = meta.length || base.length, span = meta.span || base.span;
  const kx = L / (base.length || L), ky = span / (base.span || span);
  const go = meta.groundOffset || base.groundOffset || 3;
  const lights = meta.lights || base.lights;
  const navL = lights?.navL || [-0.12 * L, span / 2, 0.3];
  // wing planform: tips from the nav lights, root from the procedural build parameters
  const tipY = Math.abs(navL[1]), tipZ = navL[2];
  const tipLE = navL[0] + W.tc * L * 0.25;
  const rootY = Math.max(meta.fuselageHalfWidth || 0, L * 0.055);
  const rootLE = W.le * L;
  const rootZ = tipZ - (tipY - rootY) * Math.tan(5 * Math.PI / 180) * (cat === "turboprop" ? -0.2 : 1);
  const wing = { rootY, rootLE, rootC: W.rc * L, tipY, tipLE, tipC: W.tc * L, tipZ, rootZ };
  const at = u => { // point on the trailing edge at fraction u of the semi-span
    const y = rootY + (tipY - rootY) * u;
    const le = rootLE + (tipLE - rootLE) * u, c = wing.rootC + (wing.tipC - wing.rootC) * u;
    return [le - c, y, rootZ + (tipZ - rootZ) * u];
  };
  // engines: procedural layout of the category, scaled to this model
  let engR = 1;
  const eng = [];
  const src = base.paint?.eng || [];
  for (const [ex, ey, ez, er, eh] of src) {
    engR = er;
    for (const sgn of [-1, 1]) eng.push([(ez - eh) * kx, sgn * ex * ky, ey * ky]);
  }
  engR *= ky;
  const t = (type || "").toUpperCase();
  if (QUADS.test(t) && eng.length === 2) {
    // quad on a twin-category airframe (A340, 747 variants on "wide"...): inner + outer pairs
    const [x, y, z] = eng[1];
    eng.length = 0;
    for (const f of [0.62, 1.12]) for (const sgn of [-1, 1]) eng.push([x - (f - 0.62) * L * 0.09, sgn * Math.abs(y) * f * 1.05, z]);
    engR *= 0.85;
  }
  if (TRIJETS.test(t) && eng.length === 2) eng.push([-L * 0.49, 0, (meta.height || 15) * 0.28]);
  if (!eng.length && cat !== "light" && cat !== "heli") eng.push([-L * 0.3, -2, 0], [-L * 0.3, 2, 0]);
  const gx = (MAIN_GEAR_X[cat] ?? 0) * L;
  const gy = W.gear * ky;
  const ground = -go + W.wheel * ky * 0.4;
  a = {
    len: L, span, go, engR, engines: eng, wing,
    tipL: [tipLE - wing.tipC * 0.8, tipY, tipZ], tipR: [tipLE - wing.tipC * 0.8, -tipY, tipZ],
    flapL: at(0.63), flapR: (() => { const p = at(0.63); return [p[0], -p[1], p[2]]; })(),
    gearL: [gx, gy, ground], gearR: [gx, -gy, ground], nose: [L * 0.39, 0, ground],
    at,
  };
  cache.set(k, a);
  return a;
}

/** sanitised list of model-frame points ([x,y,z] or {x,y,z}), or null */
function pts(E, max) {
  if (!Array.isArray(E) || !E.length || E.length > max) return null;
  const out = [];
  for (const p of E) {
    const x = Array.isArray(p) ? p[0] : p?.x, y = Array.isArray(p) ? p[1] : p?.y, z = Array.isArray(p) ? p[2] : p?.z;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || Math.abs(x) + Math.abs(y) + Math.abs(z) > 300) return null;
    out.push([x, y, z]);
  }
  return out;
}

const fxCache = new WeakMap();
/**
 * Anchors from the render add-on's entry.fx (aircraftLayer.js contract: exhaustMC / enginesMC /
 * wheelsMC / wingtipsMC, Cesium model frame), cached per source array. null fields = not provided.
 */
export function fxAnchors(fx) {
  if (!fx) return null;
  const src = fx.exhaustMC || fx.enginesMC || fx.enginePositionsMC;
  const key = src || fx.wheelsMC;
  if (!key || typeof key !== "object") return null;
  let a = fxCache.get(key);
  if (a && a.wheelsSrc === fx.wheelsMC) return a;
  let engines = pts(fx.exhaustMC, 8);
  if (!engines && Array.isArray(fx.enginesMC)) engines = pts(fx.enginesMC.filter(e => !e?.prop).map(e => e?.rear), 8);
  if (!engines) engines = pts(fx.enginePositionsMC, 8);
  const r = Array.isArray(fx.enginesMC) ? fx.enginesMC.find(e => Number.isFinite(e?.r) && !e.prop)?.r : undefined;
  const wheels = pts(fx.wheelsMC, 40);
  let mains = null, nose = null;
  if (wheels && wheels.length >= 2) {
    const fwdMax = Math.max(...wheels.map(w => w[0]));
    const m = wheels.filter(w => w[0] < fwdMax - 2.5), n = wheels.filter(w => w[0] >= fwdMax - 1);
    if (m.length) {
      const L = m.filter(w => w[1] > 0), R = m.filter(w => w[1] <= 0);
      const avg = A => A.length ? [A.reduce((s, w) => s + w[0], 0) / A.length, A.reduce((s, w) => s + w[1], 0) / A.length, Math.min(...A.map(w => w[2]))] : null;
      mains = { L: avg(L), R: avg(R) };
      nose = avg(n);
    }
  }
  a = { engines: engines && engines.length ? engines : null, engR: Number.isFinite(r) && r > 0.2 && r < 4 ? r : null, mains, nose, wheelsSrc: fx.wheelsMC };
  fxCache.set(key, a);
  return a;
}

/** engine exits from the render add-on's entry.fx, when it provides them */
export function fxEngines(fx) { return fxAnchors(fx)?.engines || null; }
