// Import third-party, openly licensed 3D models into drop-in GLBs + a manifest.
//
//   node scripts/import-models.mjs [--raw <dir>] [--only key1,key2]
//
// Input: raw downloads (see ATTRIBUTION.md for where each came from), by default in
// .agent-tmp/assets/raw/<source>/... — they are treated purely as data (parsed with
// @gltf-transform, never executed).
// Output: public/models/web/<key>.glb, public/models/web/props/<key>.glb and
// public/models/web/manifest.json.
//
// Output convention (same as scripts/build-models.mjs): glTF +Y up, nose toward +Z,
// left wing toward +X, metres. Aircraft origin = bounding-box centre horizontally and the
// fuselage centreline vertically; props have their origin on the ground (min Y = 0) at
// the footprint centre. Manifest light anchors / cabin use the Cesium model frame
// [forward, left, up] exactly like public/models/fleet.json.
import fs from "node:fs";
import path from "node:path";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, flatten, join, prune, weld, simplify, textureCompress, transformMesh } from "@gltf-transform/functions";
import { MeshoptSimplifier } from "meshoptimizer";
import sharp from "sharp";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const args = process.argv.slice(2);
const argVal = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const RAW = path.resolve(ROOT, argVal("--raw", ".agent-tmp/assets/raw"));
const ONLY = argVal("--only", null)?.split(",");
const OUT = path.join(ROOT, "public/models/web");
const MAX_TEX = 1024;
const MAX_TRIS = 40000;

const CC_BY_4 = { license: "CC-BY-4.0", licenseUrl: "https://creativecommons.org/licenses/by/4.0/" };
const CC_BY_3 = { license: "CC-BY-3.0", licenseUrl: "https://creativecommons.org/licenses/by/3.0/" };
const CC0 = { license: "CC0-1.0", licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/" };

const AMV = { source: "amvlab/aircraft-models (GitHub)", author: "amvlab", ...CC_BY_4, repo: "https://github.com/amvlab/aircraft-models" };
const ZUU = { source: "zuujis-cc0/free-game-assets (GitHub release v1.0.0)", author: "Zuujis", ...CC0, repo: "https://github.com/zuujis-cc0/free-game-assets" };
const GEV = (author, authorUrl, title, url) => ({
  source: "Sketchfab original, optimised copy mirrored in bilawalsidhu/gods-eye-view (GitHub, commit 880a672)",
  title, author, authorUrl, url, ...CC_BY_4,
  mirror: "https://github.com/bilawalsidhu/gods-eye-view/tree/880a672b5e16ad3e41d318801d3a5203f9201923/public/models",
  upstreamMods: "God's Eye View: geometry/material simplification, textures resized to 256 px WebP, orientation/scale baked to metres, origin centred",
});
const KEN = { source: "Kenney Car Kit 3.1 (kenney.nl)", author: "Kenney (www.kenney.nl)", ...CC0, url: "https://kenney.nl/assets/car-kit" };
const PP = (id, title, author, lic) => ({ source: "Poly Pizza", title, author, ...lic, url: `https://poly.pizza/m/${id}` });

// forward = axis the nose/front points along in the source file (all sources are +Y up).
// length = target overall length in metres (uniform scale), or scale = explicit factor.
const AIRCRAFT = [
  { key: "narrow", category: "narrow", primary: true, file: "amvlab/A320_nologo.glb", forward: "+X", length: 37.57,
    meta: { ...AMV, title: "A320 (no-logo variant)", url: "https://github.com/amvlab/aircraft-models/blob/main/models/A320_nologo.glb" },
    icao: ["A318", "A319", "A320", "A321", "A19N", "A20N", "A21N", "BCS1", "BCS3"], hints: { livery: "single texture atlas (fuselage, tail, windows baked in)" } },
  { key: "narrow_b737", category: "narrow", file: "amvlab/B737_nologo.glb", forward: "+X", length: 39.5,
    meta: { ...AMV, title: "B737 (no-logo variant)", url: "https://github.com/amvlab/aircraft-models/blob/main/models/B737_nologo.glb" },
    icao: ["B731", "B732", "B733", "B734", "B735", "B736", "B737", "B738", "B739", "B37M", "B38M", "B39M", "B3XM", "B752", "B753"], hints: { livery: "single texture atlas" } },
  { key: "wide", category: "wide", primary: true, file: "amvlab/A350_nologo.glb", forward: "+X", length: 66.8,
    meta: { ...AMV, title: "A350 (no-logo variant)", url: "https://github.com/amvlab/aircraft-models/blob/main/models/A350_nologo.glb" },
    icao: ["A359", "A35K", "A332", "A333", "A338", "A339", "A342", "A343", "A345", "A346", "B772", "B773", "B77L", "B77W", "B778", "B779", "MD11", "DC10", "IL96"], hints: { livery: "single texture atlas" } },
  { key: "wide_b787", category: "wide", file: "amvlab/B787_nologo.glb", forward: "+X", length: 56.7,
    meta: { ...AMV, title: "B787 (no-logo variant)", url: "https://github.com/amvlab/aircraft-models/blob/main/models/B787_nologo.glb" },
    icao: ["B788", "B762", "B763", "B764", "A306", "A30B", "A310"], hints: { livery: "single texture atlas" } },
  { key: "wide_b789", category: "wide", file: "gev/b789.glb", forward: "-X", length: 62.8,
    meta: GEV("Nobilis 2", "https://sketchfab.com/nobilishornet2", "Boeing 787-9", "https://sketchfab.com/3d-models/boeing-787-9-b6711e2e698e4e469675c1154a50b7a3"),
    icao: ["B789", "B78X"] },
  { key: "heavy", category: "heavy", primary: true, file: "amvlab/A380_nologo.glb", forward: "+X", length: 72.72,
    meta: { ...AMV, title: "A380 (no-logo variant)", url: "https://github.com/amvlab/aircraft-models/blob/main/models/A380_nologo.glb" },
    icao: ["A388", "A124", "A225"], hints: { livery: "single texture atlas" } },
  { key: "heavy_b744", category: "heavy", file: "zuujis/b744.glb", forward: "-Z", length: 70.66,
    meta: { ...ZUU, title: "B744", url: "https://github.com/zuujis-cc0/free-game-assets/releases/download/v1.0.0/b744.glb" },
    icao: ["B741", "B742", "B743", "B744", "B748", "B74S", "B74R"] },
  { key: "regional", category: "regional", primary: true, file: "amvlab/B737_nologo.glb", forward: "+X", length: 31.7,
    meta: { ...AMV, title: "B737 (no-logo variant), scaled to E175 size as a regional-jet stand-in", url: "https://github.com/amvlab/aircraft-models/blob/main/models/B737_nologo.glb" },
    icao: ["E170", "E75L", "E75S", "E190", "E195", "E290", "E295", "CRJ1", "CRJ2", "CRJ7", "CRJ9", "CRJX", "E135", "E145", "F70", "F100", "RJ85", "RJ1H", "SU95", "A148"],
    hints: { livery: "single texture atlas", note: "stand-in: no openly licensed CRJ/E-Jet found" } },
  { key: "bizjet", category: "bizjet", primary: true, file: "gev/citation2.glb", forward: "-X", scale: 1,
    meta: GEV("BlenderCommunityHead", "https://sketchfab.com/maximgad", "1990 Cessna Citation, Texture Detailed, Exterior", "https://sketchfab.com/3d-models/1990-cessna-citation-texture-detailed-exterior-a78839624fe64900a8352cb23462350a"),
    icao: ["C500", "C501", "C510", "C525", "C25A", "C25B", "C25C", "C550", "C560", "C56X", "C650", "C680", "C68A", "C700", "C750", "E50P", "E55P", "PRM1", "HDJT"] },
  { key: "bizjet_lj45", category: "bizjet", file: "zuujis/lj45.glb", forward: "-Z", length: 17.68,
    meta: { ...ZUU, title: "LJ45", url: "https://github.com/zuujis-cc0/free-game-assets/releases/download/v1.0.0/lj45.glb" },
    icao: ["LJ35", "LJ40", "LJ45", "LJ55", "LJ60", "LJ75", "H25B", "H25C", "CL30", "CL35", "G150", "G280", "FA10", "FA20", "ASTR"] },
  { key: "bizjet_g650", category: "bizjet", file: "zuujis/g650.glb", forward: "-Z", length: 30.41,
    meta: { ...ZUU, title: "G650", url: "https://github.com/zuujis-cc0/free-game-assets/releases/download/v1.0.0/g650.glb" },
    icao: ["GLF4", "GLF5", "GLF6", "GA5C", "GA6C", "GL5T", "GL7T", "GLEX", "GLXS", "CL60", "F900", "FA7X", "FA8X", "F2TH", "BBJ1", "BBJ2"] },
  { key: "turboprop", category: "turboprop", primary: true, file: "gev/atr72.glb", forward: "-X", length: 27.17,
    meta: GEV("Sofyan Kurniawan (Oyan3D)", "https://sketchfab.com/sofyankurniawan", "ATR 72 - 600", "https://sketchfab.com/3d-models/atr-72-600-1e1a7186f7444d288675262fcee44744"),
    icao: ["AT43", "AT45", "AT46", "AT72", "AT73", "AT75", "AT76", "DH8A", "DH8B", "DH8C", "DH8D", "SF34", "SB20", "D328", "JS41", "F50", "E120", "AN24", "AN26", "C130", "C30J", "A400"],
    hints: { windowsMaterial: "Jendela", engineMaterial: "Engines_Wing" } },
  { key: "light", category: "light", primary: true, file: "gev/c172.glb", forward: "-X", length: 8.28,
    meta: GEV("Nobilis the Palaeovespa (nobilishornet)", "https://sketchfab.com/nobilishornet", "Cessna 172", "https://sketchfab.com/3d-models/cessna-172-64cddaee5aff470682659a8c08525046"),
    icao: ["C150", "C152", "C162", "C170", "C172", "C177", "C182", "C206", "C210", "P28A", "P28B", "P28R", "PA24", "PA32", "SR20", "SR22", "DA40", "DA42", "BE33", "BE35", "BE36", "M20P", "M20T"] },
  { key: "light_c208", category: "light", file: "zuujis/c208b.glb", forward: "-Z", length: 12.67,
    meta: { ...ZUU, title: "C208B", url: "https://github.com/zuujis-cc0/free-game-assets/releases/download/v1.0.0/c208b.glb" },
    icao: ["C208", "PC6T", "PC12", "TBM7", "TBM8", "TBM9", "KODI", "BE20", "BE9L", "BE99", "DHC6", "P46T"] },
  { key: "heli", category: "heli", primary: true, file: "gev/bell206.glb", forward: "-X", length: 11.82, heli: true,
    meta: GEV("terran4627", "https://sketchfab.com/terran4627", "Bell 206 JetRanger", "https://sketchfab.com/3d-models/bell-206-jetranger-d2f7ba1d671549d4b26aaf834139a1dd"),
    licenseNote: "Sketchfab original returned 404 on 2026-11-29; CC BY 4.0 grant documented by the gods-eye-view and World-Viewer mirrors (CC licences are irrevocable). heli_cc0 is a fully verified CC0 alternative.",
    icao: ["B06", "B06T", "B407", "B412", "B429", "AS50", "AS55", "AS65", "EC20", "EC30", "EC35", "EC45", "EC55", "EC75", "H160", "R22", "R44", "R66", "S76", "A109", "A119", "A139", "A169", "MD52", "MD60", "BK17"],
    hints: { rotorMaterial: "Material.003 (semi-transparent static rotor disc)" } },
  { key: "heli_cc0", category: "heli", file: "pp-EQJ2MECUbx/model.glb", forward: "+Z", length: 12.1, heli: true,
    meta: PP("EQJ2MECUbx", "Helicopter", "kazuma", CC0),
    icao: [], hints: { note: "low-poly CC0 alternative to the primary heli (whose Sketchfab original page is no longer online)" } },
];

const KDIR = "kenney-car-kit/Models/GLB format";
const PROPS = [
  { key: "follow_me", file: `${KDIR}/taxi.glb`, forward: "+Z", length: 4.6, width: 1.95, meta: { ...KEN, title: "taxi (used as follow-me car)" } },
  { key: "catering_truck", file: `${KDIR}/delivery.glb`, forward: "+Z", length: 7.2, width: 2.4, meta: { ...KEN, title: "delivery (box truck, used as catering truck)" } },
  { key: "fire_truck", file: `${KDIR}/firetruck.glb`, forward: "+Z", length: 10.5, width: 2.6, meta: { ...KEN, title: "firetruck (ARFF)" } },
  { key: "ambulance", file: `${KDIR}/ambulance.glb`, forward: "+Z", length: 6.2, width: 2.3, meta: { ...KEN, title: "ambulance" } },
  { key: "police", file: `${KDIR}/police.glb`, forward: "+Z", length: 4.9, width: 1.95, meta: { ...KEN, title: "police" } },
  { key: "service_van", file: `${KDIR}/van.glb`, forward: "+Z", length: 5.0, width: 2.1, meta: { ...KEN, title: "van" } },
  { key: "pickup", file: `${KDIR}/truck.glb`, forward: "+Z", length: 5.3, width: 2.05, meta: { ...KEN, title: "truck (pickup)" } },
  { key: "cone", file: `${KDIR}/cone.glb`, forward: "+Z", scale: 1.15, meta: { ...KEN, title: "cone" } },
  { key: "apron_bus", file: "pp-4CPpvEmrMoF/model.glb", forward: "+Z", length: 13.5, width: 3, meta: PP("4CPpvEmrMoF", "Bus", "Poly by Google", CC_BY_3) },
  { key: "fuel_truck", file: "pp-64ayx6pW3O/model.glb", forward: "-X", length: 9.5, width: 2.55, meta: PP("64ayx6pW3O", "Truck Tank", "KolosStudios", CC_BY_3),
    recolor: { "Material.001": [0.85, 0.86, 0.88], "Material": [0.62, 0.64, 0.66] } },
  { key: "baggage_tractor", file: "pp-cHsYy--qKC0/model.glb", forward: "-X", length: 2.9, width: 1.5, meta: PP("cHsYy--qKC0", "Golf cart", "Eric Wilson", CC_BY_3) },
  { key: "forklift", file: "pp-DTQBuenKJY/model.glb", forward: "+Z", length: 3.3, meta: PP("DTQBuenKJY", "Forklift", "KolosStudios", CC_BY_3) },
];

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.simplifier": MeshoptSimplifier });

// ---------- small math helpers (column-major mat4 like glTF) ----------
const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const translate = (x, y, z) => { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; };
const scaleM = s => { const m = ident(); m[0] = m[5] = m[10] = s; return m; };
function forwardRot(f) {
  // rotation about +Y taking the source forward axis onto +Z (keeps +Y up, right-handed)
  const c = { "+Z": [1, 0], "-Z": [-1, 0], "+X": [0, -1], "-X": [0, 1] }[f];
  if (!c) throw new Error("bad forward " + f);
  const [cs, sn] = c; // Ry: x' = x cos + z sin ; z' = -x sin + z cos
  return [cs, 0, -sn, 0, 0, 1, 0, 0, sn, 0, cs, 0, 0, 0, 0, 1];
}

function points(doc) {
  const pts = [];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    const M = node.getWorldMatrix();
    for (const p of mesh.listPrimitives()) {
      const a = p.getAttribute("POSITION"); const v = [0, 0, 0];
      for (let i = 0; i < a.getCount(); i++) {
        a.getElement(i, v);
        pts.push([M[0] * v[0] + M[4] * v[1] + M[8] * v[2] + M[12], M[1] * v[0] + M[5] * v[1] + M[9] * v[2] + M[13], M[2] * v[0] + M[6] * v[1] + M[10] * v[2] + M[14]]);
      }
    }
  }
  return pts;
}
const bbox = pts => { const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]; for (const p of pts) for (let k = 0; k < 3; k++) { if (p[k] < lo[k]) lo[k] = p[k]; if (p[k] > hi[k]) hi[k] = p[k]; } return { lo, hi }; };
const median = a => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const r2 = v => Array.isArray(v) ? v.map(r2) : Math.round(v * 100) / 100;

function applyToAllMeshes(doc, M) {
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    transformMesh(mesh, M);
  }
}

// Bake every node transform and the import matrix into vertex data; leaves a flat list of identity nodes.
function bake(doc, importM) {
  const root = doc.getRoot();
  // give each mesh-node its own mesh so baking a world matrix never hits a shared mesh twice
  const seen = new Set();
  for (const node of root.listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    if (seen.has(mesh)) {
      const m2 = doc.createMesh(mesh.getName());
      for (const p of mesh.listPrimitives()) m2.addPrimitive(p.clone());
      node.setMesh(m2);
    } else seen.add(mesh);
  }
  for (const node of root.listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    transformMesh(mesh, mul(importM, node.getWorldMatrix()));
  }
  // rebuild a flat hierarchy under the scene with identity transforms
  const scene = root.getDefaultScene() || root.listScenes()[0];
  const meshNodes = root.listNodes().filter(n => n.getMesh());
  for (const n of root.listNodes()) { for (const c of n.listChildren()) n.removeChild(c); }
  for (const c of scene.listChildren()) scene.removeChild(c);
  for (const n of meshNodes) { n.setTranslation([0, 0, 0]).setRotation([0, 0, 0, 1]).setScale([1, 1, 1]); scene.addChild(n); }
  for (const n of root.listNodes()) if (!n.getMesh()) n.dispose();
  for (const s of root.listScenes()) if (s !== scene) s.dispose();
  root.setDefaultScene(scene);
}

function triCount(doc) {
  let t = 0;
  for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) {
    if (p.getMode() !== 4) continue;
    const idx = p.getIndices(); t += (idx ? idx.getCount() : p.getAttribute("POSITION").getCount()) / 3;
  }
  return Math.round(t);
}

// ---------- geometry analysis for aircraft anchors (glTF frame: +Z nose, +Y up, +X left) ----------
function analyseAircraft(pts, spec) {
  const { lo, hi } = bbox(pts);
  const L = hi[2] - lo[2], span = hi[0] - lo[0];
  const noseZ = hi[2];
  // fuselage slice 20–35 % aft of the nose, near the centreline
  const slice = pts.filter(p => p[2] < noseZ - 0.2 * L && p[2] > noseZ - 0.35 * L && Math.abs(p[0]) < Math.max(0.6, 0.06 * span));
  let fTop = Math.max(...slice.map(p => p[1])), fBot = Math.min(...slice.map(p => p[1]));
  if (spec.heli) { // ignore the rotor mast / disc and skids
    const body = pts.filter(p => p[1] < hi[1] - 0.18 * (hi[1] - lo[1]) && p[1] > lo[1] + 0.12 * (hi[1] - lo[1]) && Math.abs(p[2] - (noseZ - 0.25 * L)) < 0.12 * L && Math.abs(p[0]) < 0.7);
    fTop = Math.max(...body.map(p => p[1])); fBot = Math.min(...body.map(p => p[1]));
  }
  const yc = (fTop + fBot) / 2, R = (fTop - fBot) / 2;
  const sliceMid = slice.filter(p => Math.abs(p[1] - yc) < 0.35 * R && Math.abs(p[0]) < 1.6 * R);
  const halfW = Math.max(R * 0.7, ...sliceMid.map(p => Math.abs(p[0])));
  return { lo, hi, L, span, noseZ, yc, R, halfW, fTop, fBot };
}

function anchors(pts, a, spec) {
  // pts are already re-centred (origin at bbox centre horizontally, fuselage centreline vertically)
  const { lo, hi } = bbox(pts);
  const L = hi[2] - lo[2], half = (hi[0] - lo[0]) / 2, R = a.R, hw = a.halfW;
  const C = p => [p[2], p[0], p[1]]; // glTF (x,y,z) -> Cesium model frame [forward, left, up]
  const groundY = lo[1];
  let navL, navR, wingZ;
  if (spec.heli) {
    const body = pts.filter(p => p[1] < a.fTop - a.yc + 0.05 && p[1] > a.fBot - a.yc - 0.05);
    const zAt = hi[2] - 0.3 * L;
    const side = body.filter(p => Math.abs(p[2] - zAt) < 0.8);
    const w = Math.max(hw, ...side.map(p => Math.abs(p[0])));
    navL = [w + 0.05, 0, zAt]; navR = [-w - 0.05, 0, zAt]; wingZ = zAt;
  } else {
    // wingtip: outermost 0.4 m of the span; light sits at the tip's leading edge, at wing-chord height (below any winglet)
    const tipL = pts.filter(p => p[0] > hi[0] - 0.4), tipR = pts.filter(p => p[0] < lo[0] + 0.4);
    const tip = (t, x) => [x, Math.min(...t.map(p => p[1])), Math.max(...t.map(p => p[2]))];
    navL = tip(tipL, hi[0]); navR = tip(tipR, lo[0]);
    const inner = pts.filter(p => Math.abs(p[0]) > hw + 0.15 * (half - hw) && Math.abs(p[0]) < hw + 0.5 * (half - hw) && p[2] > lo[2] + 0.25 * L);
    wingZ = median(inner.map(p => p[2]));
  }
  // rear-most point on the centreline (tail cone / fin trailing edge)
  const cl = pts.filter(p => Math.abs(p[0]) < Math.max(0.35, 0.15 * R) && p[1] < R * 1.3);
  let tail = cl[0]; for (const p of cl) if (p[2] < tail[2]) tail = p;
  // beacons over/under the wing box
  const wb = cl.filter(p => Math.abs(p[2] - wingZ) < Math.max(0.6, 0.03 * L));
  const top = Math.max(...wb.map(p => p[1]).filter(y => y < R * 1.6), R);
  const bot = -R;
  // landing lights at the wing roots, leading edge
  const root = pts.filter(p => Math.abs(p[0]) > hw + 0.2 && Math.abs(p[0]) < hw + 0.2 + Math.max(0.5, 0.08 * half) && Math.abs(p[1]) < R * 1.5 && p[2] < wingZ + 0.25 * L && p[2] > wingZ - 0.25 * L);
  const rootLE = root.length ? Math.max(...root.map(p => p[2])) : wingZ + 0.05 * L;
  const landY = spec.heli ? bot + 0.1 : -0.55 * R;
  // nose gear: front-most point within 25 % of the height above the ground
  const low = pts.filter(p => p[1] < groundY + 0.6 * (bot - groundY) + 0.05 && Math.abs(p[0]) < Math.max(0.8, R));
  let ng = low[0]; for (const p of low) if (!ng || p[2] > ng[2]) ng = p;
  const taxiZ = ng ? ng[2] : hi[2] - 0.12 * L;
  // logo light: on the tailplane, ahead of the fin
  const logoZ = lo[2] + 0.2 * L;
  const lights = {
    navL: C(navL), navR: C(navR),
    tail: C([0, tail[1], tail[2]]),
    beaconTop: C([0, top + 0.05, wingZ]),
    beaconBot: C([0, bot - 0.05, wingZ + Math.max(0.5, 0.03 * L)]),
    landL: C([hw + 0.4, landY, rootLE - 0.2]), landR: C([-(hw + 0.4), landY, rootLE - 0.2]),
    taxi: C([0, Math.max(groundY + 0.6, bot + 0.05), taxiZ + 0.1]),
    logo: C([0, R * 0.8, logoZ]),
  };
  // cabin windows strip, same formula family as build-models.mjs: [aftZ, fwdZ, y, windowSize, halfWidthAtWindows]
  const big = ["narrow", "wide", "heavy", "regional", "bizjet", "turboprop"].includes(spec.category);
  const cabin = big ? [-L / 2 + L * 0.3, L / 2 - L * 0.16, R * 0.3, Math.max(0.13, R * 0.085), R * 0.55] : [0, 0, 0, 0, 99];
  return { lights: Object.fromEntries(Object.entries(lights).map(([k, v]) => [k, r2(v)])), cabin: r2(cabin) };
}

async function processOne(spec, isProp) {
  const src = path.join(RAW, spec.file);
  if (!fs.existsSync(src)) { console.warn("missing", src); return null; }
  const doc = await io.read(src);
  const root = doc.getRoot();
  for (const a of root.listAnimations()) a.dispose();
  for (const s of root.listSkins()) s.dispose();
  // strip material extensions Cesium 1.147 does not list (they are optional, but keep files clean)
  for (const ext of root.listExtensionsUsed()) if (["KHR_materials_ior", "KHR_materials_volume", "KHR_materials_transmission", "KHR_materials_iridescence", "KHR_materials_sheen", "KHR_materials_dispersion", "KHR_materials_variants"].includes(ext.extensionName)) ext.dispose();

  const rawPts = points(doc);
  const rawBox = bbox(rawPts);
  const R0 = forwardRot(spec.forward);
  // length along the source forward axis
  const fAxis = spec.forward[1] === "X" ? 0 : 2;
  const rawLen = rawBox.hi[fAxis] - rawBox.lo[fAxis];
  const s = spec.scale ?? spec.length / rawLen;
  // optional width (lateral) fit for stylised props: squeezes only the lateral axis, so wheels stay round
  const latAxis = fAxis === 0 ? 2 : 0;
  const wx = spec.width ? spec.width / ((rawBox.hi[latAxis] - rawBox.lo[latAxis]) * s) : 1;
  const Wm = ident(); Wm[0] = wx;
  bake(doc, mul(Wm, mul(scaleM(s), R0)));

  // centre
  let pts = points(doc);
  let { lo, hi } = bbox(pts);
  let a = null, shift;
  if (isProp) shift = [-(lo[0] + hi[0]) / 2, -lo[1], -(lo[2] + hi[2]) / 2];
  else { a = analyseAircraft(pts, spec); shift = [-(lo[0] + hi[0]) / 2, -a.yc, -(lo[2] + hi[2]) / 2]; }
  applyToAllMeshes(doc, translate(...shift));

  if (spec.recolor) for (const m of root.listMaterials()) { const c = spec.recolor[m.getName()]; if (c) m.setBaseColorFactor([...c, 1]); }

  await doc.transform(
    dedup(), prune(), weld(),
    join({ keepNamed: false }),
    dedup(), prune({ keepAttributes: false }),
  );
  if (triCount(doc) > MAX_TRIS) await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: MAX_TRIS / triCount(doc), error: 0.002 }), prune());
  const bigTex = root.listTextures().some(t => { const sz = t.getSize(); return sz && (sz[0] > MAX_TEX || sz[1] > MAX_TEX); });
  if (bigTex) await doc.transform(textureCompress({ encoder: sharp, resize: [MAX_TEX, MAX_TEX] }));

  // provenance inside the file
  const m = spec.meta;
  root.getAsset().copyright = `"${m.title}" by ${m.author} — ${m.license} (${m.licenseUrl}) — ${m.url || m.repo}. Modified for AeroScope 3D (see ATTRIBUTION.md).`;
  root.getAsset().generator = "AeroScope 3D scripts/import-models.mjs (glTF-Transform)";

  pts = points(doc); ({ lo, hi } = bbox(pts));
  const outRel = isProp ? `props/${spec.key}.glb` : `${spec.key}.glb`;
  const outPath = path.join(OUT, outRel);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const glb = await io.writeBinary(doc);
  for (let tries = 0; ; tries++) { // Windows: a dev server / viewer may briefly hold the file
    try { fs.writeFileSync(outPath, glb); break; } catch (e) { if (e.code !== "EBUSY" || tries > 20) throw e; await new Promise(r => setTimeout(r, 500)); }
  }
  const bytes = fs.statSync(outPath).size;
  const size = hi.map((v, k) => v - lo[k]);
  const entry = {
    file: `models/web/${outRel}`,
    ...(isProp ? {} : { category: spec.category, primary: !!spec.primary }),
    paintable: false,
    groundOffset: r2(-lo[1]),
    length: r2(size[2]), span: r2(size[0]), height: r2(size[1]),
    radius: r2(Math.hypot(...size) / 2),
    radiusFromOrigin: r2(Math.sqrt(Math.max(...pts.map(p => p[0] * p[0] + p[1] * p[1] + p[2] * p[2])))),
  };
  if (!isProp) {
    const an = analyseAircraft(pts, spec); // after re-centring: yc ~ 0
    Object.assign(entry, anchors(pts, an, spec), { fuselageRadius: r2(an.R), fuselageHalfWidth: r2(an.halfW) });
    entry.icaoTypes = spec.icao;
  }
  entry.triangles = triCount(doc);
  entry.bytes = bytes;
  entry.materials = root.listMaterials().map(x => x.getName() || "(unnamed)");
  entry.textures = root.listTextures().map(t => `${t.getMimeType()} ${(t.getSize() || []).join("x")}`);
  if (spec.hints) entry.hints = spec.hints;
  if (m.author === "Zuujis") { // flat-colour models: material 0 = body, 1 = livery accent (tail/cheatline), #233747 = glazing
    const names = entry.materials;
    entry.hints = { bodyMaterial: names[0], tailAccentMaterial: names[1], windowsMaterial: names.find(n => n === "#233747") || null, ...(spec.hints || {}) };
  }
  entry.title = m.title; entry.author = m.author; if (m.authorUrl) entry.authorUrl = m.authorUrl;
  entry.license = m.license; entry.licenseUrl = m.licenseUrl;
  if (spec.licenseNote) entry.licenseNote = spec.licenseNote;
  entry.source = m.source; entry.url = m.url || m.repo; if (m.mirror) entry.mirror = m.mirror;
  entry.importScale = r2(s); if (wx !== 1) entry.widthScale = r2(wx); entry.sourceForwardAxis = spec.forward;
  console.log(`${outRel.padEnd(28)} tris ${String(entry.triangles).padStart(6)}  ${(bytes / 1024).toFixed(0).padStart(5)} KB  L ${entry.length} S ${entry.span} H ${entry.height} g ${entry.groundOffset}`);
  return entry;
}

const manifestPath = path.join(OUT, "manifest.json");
const prev = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
const aircraft = { ...(prev.aircraft || {}) }, props = { ...(prev.props || {}) };
for (const spec of AIRCRAFT) if (!ONLY || ONLY.includes(spec.key)) { const e = await processOne(spec, false); if (e) aircraft[spec.key] = e; }
for (const spec of PROPS) if (!ONLY || ONLY.includes(spec.key)) { const e = await processOne(spec, true); if (e) props[spec.key] = e; }

const categories = {};
for (const [k, v] of Object.entries(aircraft)) if (v.primary) categories[v.category] = k;
const typeToModel = {};
for (const [k, v] of Object.entries(aircraft)) for (const t of v.icaoTypes || []) typeToModel[t] = k;
const manifest = {
  version: 1,
  generated: new Date().toISOString(),
  convention: "glTF +Y up, nose +Z, left wing +X, metres (same as models/fleet.json). Aircraft origin: bbox centre horizontally, fuselage centreline vertically. Prop origin: footprint centre on the ground. lights/cabin are in the Cesium model frame [forward, left, up] like fleet.json.",
  notes: "paintable=false: these models carry their own materials/textures (no part-id paint). radius = half bbox diagonal; radiusFromOrigin = farthest vertex from the origin. See ATTRIBUTION.md for licences (CC-BY requires the credit to stay visible somewhere in the app, e.g. an About/credits panel).",
  categories,
  typeToModel,
  aircraft,
  props,
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
console.log("wrote", path.relative(ROOT, manifestPath), Object.keys(aircraft).length, "aircraft,", Object.keys(props).length, "props");
