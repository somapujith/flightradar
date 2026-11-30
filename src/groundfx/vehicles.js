// Procedural ground-support vehicles, crew, apron props and jet-bridge parts. Model frame: x forward,
// y left, z up (metres, origin on the ground at the vehicle centre) — the same frame the aircraft
// models use. Each kind is a list of groups; a group becomes one Cesium Primitive (one draw call)
// whose modelMatrix is driven per frame. Parts: box ["b", cx, cy, cz, lx, ly, lz, color, pitchDeg?,
// yawDeg?] and cylinder ["c", cx, cy, cz, radius, length, color, axis("x"|"y"|"z"), topRadius?].

const K = {
  tire: "#17191c", rim: "#5a5f66", dark: "#26292e", glass: "#1d2b3a", steel: "#9aa1a9", silver: "#c9ced4",
  white: "#eef0f2", offwhite: "#dfe3e7", yellow: "#f2c11d", amber: "#ffb000", orange: "#f07b16", blue: "#2a6fd6",
  red: "#d23a2e", green: "#2f9e5b", grey: "#7d838b", rubber: "#2c2d30", belt: "#3a3c40", hazard: "#e8b400",
  bridge: "#b9c0c8", bridgeDk: "#8d959e", bridgeGlass: "#2c3f52",
};

const wheels = (xs, y, r, w = 0.42) => xs.flatMap(x => [["c", x, y, r, r, w, K.tire, "y"], ["c", x, -y, r, r, w, K.tire, "y"]]);
const hubs = (xs, y, r, w) => xs.flatMap(x => [["c", x, y + w * 0.02, r, r * 0.5, w * 1.06, K.rim, "y"], ["c", x, -y - w * 0.02, r, r * 0.5, w * 1.06, K.rim, "y"]]);

/** livery variants (body colours) picked per pooled instance */
export const LIVERY = {
  tug: [K.yellow, K.white, "#e9e9e2", K.orange],
  tractor: [K.orange, K.white, K.blue, K.yellow],
  fuel: [K.white, "#f4f4f4"],
  catering: [K.white],
  belt: [K.yellow, K.grey, K.white],
  gpu: [K.yellow, K.green, K.white],
  lav: [K.white],
  bus: [K.blue, K.green, "#1f4f8f"],
  car: [K.yellow],
  cart: [K.blue, K.grey, K.orange],
  person: ["#d8f02a", "#ff8a1c", "#e4f53a"],
  marshaller: ["#ff8a1c"],
  cone: ["#ff5a00"],
};
const SKIN = ["#d9a27c", "#a8714f", "#f0c8a6", "#7a4e33"];

/** low-poly ground crew figure (~1.78 m) in hi-vis vest + ear defenders; `pose`: 0 standing,
 *  1 marshalling (arms up, wands), 2 walking (one leg forward), 3 holding a towbar headset */
export function person(vest, seed, pose = 0) {
  const skin = SKIN[seed % SKIN.length], trousers = seed % 3 === 1 ? "#1f2a3a" : "#2b3440", reflect = K.silver;
  const step = pose === 2 ? 0.16 : 0;
  const legs = [
    ["b", step, 0.11, 0.43, 0.18, 0.16, 0.86, trousers], ["b", -step, -0.11, 0.43, 0.18, 0.16, 0.86, trousers],
    ["b", step + 0.04, 0.11, 0.05, 0.28, 0.15, 0.1, "#15171a"], ["b", -step + 0.04, -0.11, 0.05, 0.28, 0.15, 0.1, "#15171a"],
    ["b", step, 0.11, 0.3, 0.19, 0.17, 0.05, reflect], ["b", -step, -0.11, 0.3, 0.19, 0.17, 0.05, reflect],
  ];
  const arms = pose === 1
    ? [["b", 0.04, 0.31, 1.62, 0.11, 0.11, 0.6, vest], ["b", 0.04, -0.31, 1.62, 0.11, 0.11, 0.6, vest],
      ["b", 0.1, 0.31, 2.05, 0.06, 0.06, 0.42, "#ff6a00"], ["b", 0.1, -0.31, 2.05, 0.06, 0.06, 0.42, "#ff6a00"]]
    : pose === 3
      ? [["b", 0.18, 0.28, 1.2, 0.12, 0.11, 0.55, vest, 35], ["b", 0, -0.28, 1.1, 0.12, 0.11, 0.6, vest]]
      : [["b", -step * 0.6, 0.28, 1.1, 0.12, 0.11, 0.6, vest, pose === 2 ? -14 : 0], ["b", step * 0.6, -0.28, 1.1, 0.12, 0.11, 0.6, vest, pose === 2 ? 14 : 0]];
  return [
    ...legs,
    ["b", 0, 0, 1.13, 0.27, 0.45, 0.6, vest],
    ["b", 0, 0, 1.0, 0.28, 0.46, 0.05, reflect], ["b", 0, 0, 1.24, 0.28, 0.46, 0.05, reflect],
    ...arms,
    ["b", 0, 0, 1.55, 0.2, 0.19, 0.22, skin],
    ["b", -0.01, 0, 1.69, 0.24, 0.22, 0.07, seed % 2 ? K.white : "#30343a"],
    ["b", 0, 0.11, 1.56, 0.09, 0.05, 0.12, K.red], ["b", 0, -0.11, 1.56, 0.09, 0.05, 0.12, K.red],
  ];
}

/** traffic cone (0.7 m) */
export const CONE = [
  ["b", 0, 0, 0.02, 0.42, 0.42, 0.04, "#ff5a00"],
  ["c", 0, 0, 0.36, 0.17, 0.66, "#ff5a00", "z", 0.025],
  ["c", 0, 0, 0.44, 0.105, 0.12, "#f4f4f4", "z", 0.075],
];
/** wheel chock pair for a gear leg (x across the wheel: front and back wedge) */
export const chocks = (half = 0.55, w = 0.8) => [
  ["b", half, 0, 0.11, 0.26, w, 0.2, K.yellow, -18], ["b", -half, 0, 0.11, 0.26, w, 0.2, K.yellow, 18],
  ["b", 0, w / 2 - 0.05, 0.03, half * 2, 0.04, 0.03, K.dark],
];

/** a vehicle kind in one of its liveries (same colours whether drawn animated or baked) */
export function vehicleDef(kind, livery, seed = 0) {
  const L = LIVERY[kind] || ["#ffffff"];
  const body = L[livery % L.length];
  const accent = kind === "cart" ? body : kind === "fuel" ? "#c8302a" : kind === "catering" || kind === "lav" ? "#2a6fd6" : body;
  return kindDef(kind, body, accent, seed);
}

/** catering truck with its body raised by `lift` (static copy: chassis, lifted body, scissor bars) */
export function cateringRaised(def, lift) {
  const [g0, g1] = def.groups;
  const x0 = -3.5, x1 = 1.7, zb = 1.02, zt = 1.25 + lift;
  const len = Math.hypot(x1 - x0, zt - zb), ang = Math.atan2(zt - zb, x1 - x0) * 180 / Math.PI;
  const cx = (x0 + x1) / 2, cz = (zb + zt) / 2;
  return [...g0, ...g1.map(p => (p[0] === "b" ? [p[0], p[1], p[2], p[3] + lift, ...p.slice(4)] : p)),
    ["b", cx, 0.85, cz, len, 0.12, 0.14, K.steel, ang], ["b", cx, -0.85, cz, len, 0.12, 0.14, K.steel, ang],
    ["b", cx, 0.85, cz, len, 0.12, 0.14, K.steel, -ang], ["b", cx, -0.85, cz, len, 0.12, 0.14, K.steel, -ang]];
}

/** Vehicle kinds. `len` = overall length, `lights` in model frame. */
export function kindDef(kind, body, accent, seed = 0) {
  switch (kind) {
    case "cone": return { len: 0.5, small: true, groups: [CONE], lights: { beacons: [], heads: [], tails: [] } };
    case "person": return { len: 0.5, groups: [person(body, seed, 2)], lights: { beacons: [], heads: [], tails: [] }, small: true };
    case "headset": return { len: 0.5, groups: [person(body, seed, 3)], lights: { beacons: [], heads: [], tails: [] }, small: true };
    case "marshaller": return { len: 0.5, groups: [person(body, seed, 1)], lights: { beacons: [], heads: [], tails: [], wands: [[0.1, 0.31, 2.12], [0.1, -0.31, 2.12]] }, small: true };
    case "tug": return {
      // conventional towbar tractor facing the aircraft (+x); the towbar head (x = 7.2) sits on the nose gear
      len: 5.4,
      groups: [[
        ["b", 0, 0, 0.72, 5.2, 2.44, 0.78, body],
        ["b", 0, 0, 0.32, 5.3, 2.3, 0.22, K.dark],
        ["b", 2.62, 0, 0.58, 0.22, 2.36, 0.62, K.dark], // front ballast / bumper
        ["b", -2.62, 0, 0.62, 0.22, 2.36, 0.66, K.dark],
        ["b", -1.35, 0.55, 1.68, 1.45, 1.15, 1.12, K.glass], // low cab
        ["b", -1.35, 0.55, 2.28, 1.6, 1.3, 0.1, body],
        ["b", -0.65, 0.55, 1.68, 0.06, 1.22, 1.12, K.dark], ["b", -2.05, 0.55, 1.68, 0.06, 1.22, 1.12, K.dark],
        ["b", -1.0, -0.62, 1.22, 2.3, 0.95, 0.24, K.dark], // engine deck
        ["b", 1.3, 0, 1.13, 2.2, 2.3, 0.06, K.hazard], // ballast deck stripe
        ["b", 0, 1.23, 0.98, 4.6, 0.04, 0.12, K.dark], ["b", 0, -1.23, 0.98, 4.6, 0.04, 0.12, K.dark],
        ...wheels([1.75, -1.75], 1.05, 0.52, 0.42), ...hubs([1.75, -1.75], 1.05, 0.52, 0.42),
        // towbar: A-frame from the hitch, main bar to the nose-gear head
        ["b", 3.45, 0.34, 0.5, 1.75, 0.12, 0.12, K.yellow, 0, -13], ["b", 3.45, -0.34, 0.5, 1.75, 0.12, 0.12, K.yellow, 0, 13],
        ["b", 5.6, 0, 0.52, 3.2, 0.16, 0.16, K.yellow],
        ["b", 7.05, 0, 0.46, 0.5, 0.42, 0.3, K.dark],
        ["c", 4.3, 0.36, 0.17, 0.17, 0.1, K.tire, "y"], ["c", 4.3, -0.36, 0.17, 0.17, 0.1, K.tire, "y"],
      ]],
      lights: { beacons: [[-1.35, 0.55, 2.4]], heads: [[2.75, 0.9, 0.85], [2.75, -0.9, 0.85]], tails: [[-2.75, 0.95, 0.85], [-2.75, -0.95, 0.85]] },
    };
    case "tractor": return {
      len: 2.9,
      groups: [[
        ["b", 0.15, 0, 0.62, 2.7, 1.5, 0.66, body],
        ["b", 0.95, 0, 1.02, 1.0, 1.42, 0.18, body],
        ["b", -0.55, 0, 1.25, 0.32, 1.3, 0.75, K.dark], // seat back
        ["b", -0.25, 0, 2.02, 1.55, 1.55, 0.08, body], // roof
        ["b", 0.42, 0.7, 1.55, 0.07, 0.07, 0.95, K.dark], ["b", 0.42, -0.7, 1.55, 0.07, 0.07, 0.95, K.dark],
        ["b", -0.9, 0.7, 1.55, 0.07, 0.07, 0.95, K.dark], ["b", -0.9, -0.7, 1.55, 0.07, 0.07, 0.95, K.dark],
        ["b", 0.5, 0, 1.55, 0.06, 1.4, 0.7, K.glass], // windscreen
        ["b", -1.35, 0, 0.45, 0.2, 0.3, 0.2, K.dark], // hitch
        ...wheels([0.95, -0.85], 0.72, 0.33, 0.3),
      ]],
      lights: { beacons: [[-0.25, 0, 2.14]], heads: [[1.52, 0.55, 0.78], [1.52, -0.55, 0.78]], tails: [[-1.22, 0.6, 0.7], [-1.22, -0.6, 0.7]] },
    };
    case "cart": return {
      len: 3.0,
      groups: [[
        ["b", 0, 0, 0.56, 3.0, 1.62, 0.14, accent],
        ["b", 0, 0, 1.41, 1.56, 1.53, 1.55, K.silver], // LD3-style container
        ["b", 0.79, 0, 1.4, 0.03, 1.4, 1.4, K.grey],
        ["b", 0, 0.79, 1.15, 1.3, 0.02, 0.06, K.grey], ["b", 0, -0.79, 1.15, 1.3, 0.02, 0.06, K.grey],
        ["b", 1.95, 0, 0.42, 1.05, 0.1, 0.08, K.dark], // tow bar
        ...wheels([1.05, -1.05], 0.68, 0.22, 0.18),
      ]],
      lights: { beacons: [], heads: [], tails: [] },
    };
    case "gpu": return {
      // self-propelled ground power unit: small cab + generator housing + cable reel
      len: 4.4,
      groups: [[
        ["b", 0, 0, 0.55, 4.3, 1.9, 0.4, K.dark],
        ["b", 1.5, 0, 1.25, 1.25, 1.9, 1.3, body], // cab
        ["b", 2.1, 0, 1.45, 0.06, 1.7, 0.7, K.glass], ["b", 1.5, 0.96, 1.45, 0.9, 0.04, 0.6, K.glass], ["b", 1.5, -0.96, 1.45, 0.9, 0.04, 0.6, K.glass],
        ["b", -0.7, 0, 1.3, 2.7, 1.95, 1.2, body], // generator housing
        ["b", -0.7, 0.985, 1.3, 2.2, 0.02, 0.8, K.grey], ["b", -0.7, -0.985, 1.3, 2.2, 0.02, 0.8, K.grey], // louvres
        ["b", -0.7, 0, 1.93, 2.75, 2.0, 0.06, K.offwhite],
        ["c", -1.85, 0, 2.2, 0.45, 0.9, K.dark, "y"], // cable reel
        ["c", 0.2, -0.6, 2.25, 0.09, 0.5, K.dark, "z"], // exhaust
        ...wheels([1.45, -1.45], 0.88, 0.38, 0.32),
      ]],
      lights: { beacons: [[1.5, 0, 1.98]], heads: [[2.17, 0.7, 0.75], [2.17, -0.7, 0.75]], tails: [[-2.17, 0.75, 0.7], [-2.17, -0.75, 0.7]] },
    };
    case "lav": return {
      // lavatory service truck: cab, waste tank, rear operator platform (backs up to the aircraft)
      len: 5.8,
      groups: [[
        ["b", 0, 0, 0.62, 5.6, 2.0, 0.42, K.dark],
        ["b", 1.95, 0, 1.4, 1.6, 2.1, 1.75, body], // cab
        ["b", 2.77, 0, 1.75, 0.06, 1.9, 0.75, K.glass], ["b", 1.95, 1.06, 1.75, 1.2, 0.04, 0.65, K.glass], ["b", 1.95, -1.06, 1.75, 1.2, 0.04, 0.65, K.glass],
        ["c", -0.55, 0, 1.55, 0.8, 2.9, accent, "x"], // waste tank
        ["c", -0.55, 0, 1.55, 0.83, 0.12, K.steel, "x"],
        ["b", -2.35, 0, 1.2, 0.9, 1.9, 0.08, K.steel], // rear platform
        ["b", -2.75, 0.9, 1.75, 0.05, 0.05, 1.0, K.yellow], ["b", -2.75, -0.9, 1.75, 0.05, 0.05, 1.0, K.yellow],
        ["b", -2.75, 0, 2.23, 0.05, 1.85, 0.05, K.yellow],
        ["c", -1.9, 0.75, 1.0, 0.12, 1.0, K.dark, "x"], // hose
        ...wheels([1.85, -1.6], 0.95, 0.42, 0.34),
      ]],
      lights: { beacons: [[1.95, 0, 2.35]], heads: [[2.82, 0.75, 0.85], [2.82, -0.75, 0.85]], tails: [[-2.85, 0.8, 0.8], [-2.85, -0.8, 0.8]] },
    };
    case "fuel": return {
      len: 10,
      groups: [[
        ["b", 3.95, 0, 1.45, 2.1, 2.5, 2.2, accent], // cab
        ["b", 5.0, 0, 1.85, 0.08, 2.3, 0.85, K.glass],
        ["b", 3.95, 1.26, 1.9, 1.2, 0.04, 0.7, K.glass], ["b", 3.95, -1.26, 1.9, 1.2, 0.04, 0.7, K.glass],
        ["b", -0.6, 0, 0.78, 9.7, 2.25, 0.42, K.dark], // chassis
        ["c", -1.35, 0, 2.15, 1.18, 6.6, body, "x"], // tank
        ["c", -1.35, 0, 2.15, 1.21, 0.18, K.steel, "x"],
        ["b", -1.35, 0, 3.36, 5.6, 0.5, 0.06, K.steel], // walkway
        ["b", -1.35, 0, 1.48, 6.7, 2.42, 0.18, accent], // stripe skirt
        ["b", -5.0, 0, 1.45, 0.7, 2.3, 1.4, K.grey], // hose reel cabinet
        ["c", -5.0, 0, 1.55, 0.5, 1.6, K.dark, "y"],
        ...wheels([3.65, -2.3, -3.65], 1.06, 0.54, 0.46),
      ]],
      lights: { beacons: [[3.95, 0, 2.62]], heads: [[5.03, 0.95, 1.0], [5.03, -0.95, 1.0]], tails: [[-5.36, 1.0, 0.9], [-5.36, -1.0, 0.9]] },
    };
    case "catering": return {
      len: 8.6,
      // 0: chassis + cab, 1: lifting body (z offset), 2/3: scissor bars (computed)
      groups: [[
        ["b", 3.2, 0, 1.35, 2.0, 2.5, 2.0, body],
        ["b", 4.22, 0, 1.75, 0.06, 2.3, 0.8, K.glass],
        ["b", -0.6, 0, 0.75, 7.8, 2.3, 0.4, K.dark],
        ["b", -0.9, 0, 1.0, 5.6, 2.1, 0.1, K.grey],
        ...wheels([3.0, -2.8], 1.06, 0.5, 0.44),
      ], [
        ["b", -0.9, 0, 2.6, 5.9, 2.5, 2.6, body],
        ["b", -0.9, 0, 1.75, 5.95, 2.55, 0.32, accent],
        ["b", -0.9, 0, 3.93, 5.9, 2.5, 0.06, K.offwhite],
        ["b", 3.0, 0, 1.36, 2.8, 2.3, 0.1, K.steel], // platform, extends over the cab to the door
        ["b", 4.3, 1.12, 1.88, 0.06, 0.06, 1.0, K.yellow], ["b", 4.3, -1.12, 1.88, 0.06, 0.06, 1.0, K.yellow],
        ["b", 3.0, 1.12, 2.38, 2.7, 0.06, 0.06, K.yellow], ["b", 3.0, -1.12, 2.38, 2.7, 0.06, 0.06, K.yellow],
      ], [
        ["b", 0.5, 0.85, 0, 1, 0.12, 0.14, K.steel], ["b", 0.5, -0.85, 0, 1, 0.12, 0.14, K.steel],
      ], [
        ["b", 0.5, 0.85, 0, 1, 0.12, 0.14, K.steel], ["b", 0.5, -0.85, 0, 1, 0.12, 0.14, K.steel],
      ]],
      lights: { beacons: [[3.2, 0, 2.46]], heads: [[4.26, 0.95, 0.95], [4.26, -0.95, 0.95]], tails: [[-4.95, 1.0, 0.9], [-4.95, -1.0, 0.9]] },
    };
    case "belt": return {
      len: 7.6,
      groups: [[
        ["b", 0, 0, 0.58, 6.0, 1.8, 0.56, body],
        ["b", -2.25, 0.5, 1.28, 1.0, 0.8, 0.9, K.glass],
        ["b", -2.25, 0.5, 1.78, 1.1, 0.9, 0.08, body],
        ["b", 0.4, 0, 1.55, 8.0, 0.9, 0.18, K.belt, 13],
        ["b", 0.4, 0.5, 1.68, 8.0, 0.06, 0.3, K.steel, 13], ["b", 0.4, -0.5, 1.68, 8.0, 0.06, 0.3, K.steel, 13],
        ["b", 1.9, 0, 1.25, 0.2, 0.6, 1.1, K.grey],
        ...wheels([2.2, -2.2], 0.84, 0.36, 0.3),
      ]],
      lights: { beacons: [[-2.25, 0.5, 1.92]], heads: [[3.02, 0.7, 0.7], [3.02, -0.7, 0.7]], tails: [[-3.02, 0.7, 0.7], [-3.02, -0.7, 0.7]] },
    };
    case "bus": return {
      len: 13.6,
      groups: [[
        ["b", 0, 0, 1.78, 13.5, 3.0, 2.6, K.white],
        ["b", 0, 0, 0.5, 13.3, 2.9, 0.4, K.dark],
        ["b", 0, 0, 2.2, 13.56, 3.06, 1.15, K.glass],
        ["b", 0, 0, 1.22, 13.56, 3.06, 0.28, body],
        ["b", -2.0, 0, 3.2, 5.0, 2.0, 0.25, K.offwhite],
        ["b", 2.2, 0, 1.6, 1.4, 3.08, 2.0, K.glass], ["b", -2.2, 0, 1.6, 1.4, 3.08, 2.0, K.glass],
        ...wheels([4.6, -4.6], 1.32, 0.5, 0.4),
      ]],
      lights: { beacons: [[5.4, 0, 3.17]], heads: [[6.8, 1.1, 0.9], [6.8, -1.1, 0.9]], tails: [[-6.8, 1.1, 0.9], [-6.8, -1.1, 0.9]] },
    };
    case "car": return {
      len: 4.6,
      groups: [[
        ["b", 0, 0, 0.66, 4.6, 1.85, 0.68, body],
        ["b", -0.35, 0, 1.3, 2.5, 1.72, 0.62, K.glass],
        ["b", -0.35, 0, 1.63, 2.45, 1.66, 0.06, body],
        ["b", 0.6, 0.93, 0.7, 0.45, 0.02, 0.3, K.dark], ["b", -0.3, 0.93, 0.7, 0.45, 0.02, 0.3, K.dark], ["b", -1.2, 0.93, 0.7, 0.45, 0.02, 0.3, K.dark],
        ["b", 0.15, -0.93, 0.7, 0.45, 0.02, 0.3, K.dark], ["b", -0.75, -0.93, 0.7, 0.45, 0.02, 0.3, K.dark], ["b", 1.05, -0.93, 0.7, 0.45, 0.02, 0.3, K.dark],
        ["b", -0.25, 0, 1.78, 0.35, 1.45, 0.22, K.dark], // light bar / FOLLOW ME sign
        ["b", -0.25, 0, 1.78, 0.37, 0.9, 0.16, "#3a3216"],
        ...wheels([1.4, -1.4], 0.82, 0.33, 0.26),
      ]],
      lights: { beacons: [[-0.25, 0.62, 1.94], [-0.25, -0.62, 1.94]], heads: [[2.32, 0.65, 0.72], [2.32, -0.65, 0.72]], tails: [[-2.32, 0.7, 0.75], [-2.32, -0.7, 0.75]], sign: [[-0.25, 0, 1.8]] },
    };
    // ---- jet bridge moving parts (the rotunda + fixed link are baked per airport, see bridgeStatic)
    case "bridge": return {
      len: 30,
      groups: [
        [ // 0 outer tunnel: unit length along +x, floor at z = 0
          ["b", 0.5, 0, 1.45, 1, 2.9, 2.9, K.bridge],
          ["b", 0.5, 0, 1.78, 1, 2.96, 0.82, K.bridgeGlass],
          ["b", 0.5, 0, 2.94, 1, 2.7, 0.08, K.offwhite],
          ["b", 0.5, 0, 0.07, 1, 3.04, 0.14, K.bridgeDk],
        ],
        [ // 1 inner tunnel (telescopes out of the outer one)
          ["b", 0.5, 0, 1.3, 1, 2.48, 2.56, K.offwhite],
          ["b", 0.5, 0, 1.68, 1, 2.54, 0.74, K.bridgeGlass],
          ["b", 0.5, 0, 0.07, 1, 2.6, 0.14, K.bridgeDk],
        ],
        [ // 2 cab + canopy (x toward the fuselage, floor at z = 0)
          ["b", -0.35, 0, 1.45, 3.3, 3.7, 2.9, K.bridge],
          ["b", -0.35, 0, 1.8, 3.36, 3.76, 0.8, K.bridgeGlass],
          ["b", -0.35, 0, 2.94, 3.4, 3.8, 0.1, K.offwhite],
          ["b", 1.72, 0, 1.4, 0.85, 3.3, 2.72, K.rubber], // bellows canopy
          ["b", 1.5, 0, 1.4, 0.05, 3.36, 2.78, K.grey], ["b", 1.8, 0, 1.4, 0.05, 3.36, 2.78, K.grey], ["b", 2.08, 0, 1.4, 0.05, 3.36, 2.78, K.grey],
          ["b", 2.05, 0, 0.06, 0.35, 2.6, 0.1, K.hazard], // floor bumper
          ["b", 0.6, 1.62, 2.05, 1.3, 0.5, 0.9, K.bridgeGlass], // operator console window
          ["b", -0.35, 1.9, 0.6, 1.6, 0.06, 0.9, K.bridgeDk], // service door (stairs side)
        ],
        [ // 3 drive bogie (on the ground, under the inner tunnel)
          ["b", 0, 0, 0.62, 0.8, 3.4, 0.42, K.bridgeDk],
          ["b", 0, 0, 0.88, 0.85, 3.45, 0.1, K.hazard],
          ["c", 0, 1.45, 0.48, 0.48, 0.42, K.tire, "y"], ["c", 0, -1.45, 0.48, 0.48, 0.42, K.tire, "y"],
          ["c", 0, 1.67, 0.48, 0.22, 0.06, K.rim, "y"], ["c", 0, -1.67, 0.48, 0.22, 0.06, K.rim, "y"],
          ["b", 0.55, 0.9, 0.62, 0.35, 0.6, 0.5, K.dark], ["b", 0.55, -0.9, 0.62, 0.35, 0.6, 0.5, K.dark], // drive motors
        ],
        [ // 4 lift columns, unit height (scaled from the bogie to the tunnel floor)
          ["b", 0, 0.95, 0.5, 0.3, 0.3, 1, K.bridgeDk], ["b", 0, -0.95, 0.5, 0.3, 0.3, 1, K.bridgeDk],
          ["b", 0, 0.95, 0.85, 0.22, 0.22, 0.3, K.steel], ["b", 0, -0.95, 0.85, 0.22, 0.22, 0.3, K.steel],
        ],
        [ // 5 service stairs on the cab's aft side, unit height (scaled to the cab floor), down and away from the aircraft
          ["b", -0.9, -2.3, 0.985, 1.1, 0.95, 0.03, K.bridgeDk], // landing
          ["b", -2.6, -2.3, 0.5, 2.62, 0.8, 0.05, K.grey, 22.5], // treads (slab)
          ["b", -2.6, -1.88, 0.52, 2.7, 0.06, 0.07, K.hazard, 22.5], ["b", -2.6, -2.72, 0.52, 2.7, 0.06, 0.07, K.hazard, 22.5], // stringers
          ["b", -0.45, -2.75, 0.5, 0.07, 0.07, 1, K.bridgeDk], ["b", -1.35, -2.75, 0.5, 0.07, 0.07, 1, K.bridgeDk], // landing posts
        ],
      ],
      lights: { beacons: [], heads: [], tails: [] },
    };
  }
  return null;
}

/** static jet-bridge parts in the rotunda frame (x toward the bridge, y left, z up; ground at 0) */
export function bridgeStatic(zr, link) {
  const parts = [
    ["c", 0, 0, zr / 2, 0.75, zr, K.bridgeDk, "z"], // column
    ["c", 0, 0, zr - 0.1, 2.5, 0.2, K.bridgeDk, "z"],
    ["c", 0, 0, zr + 1.5, 2.38, 3.0, K.bridge, "z"], // rotunda drum
    ["c", 0, 0, zr + 1.75, 2.42, 0.8, K.bridgeGlass, "z"],
    ["c", 0, 0, zr + 3.06, 2.5, 0.14, K.offwhite, "z"],
  ];
  if (link > 0.5) {
    // fixed link from the terminal facade (behind the rotunda, -x) to the drum
    const cx = -(2.2 + link / 2);
    parts.push(["b", cx, 0, zr + 1.45, link + 0.6, 2.8, 2.9, K.bridge], ["b", cx, 0, zr + 1.78, link + 0.62, 2.86, 0.8, K.bridgeGlass],
      ["b", cx, 0, zr + 2.94, link + 0.6, 2.6, 0.08, K.offwhite]);
    if (link > 4) parts.push(["b", cx, 0, zr / 2, 0.5, 0.5, zr, K.bridgeDk]); // link support
  }
  return parts;
}

export const COLORS = K;
