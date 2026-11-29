// Procedural ground-support vehicles + jet-bridge parts. Model frame: x forward, y left, z up
// (metres, origin on the ground at the vehicle centre) — the same frame the aircraft models use.
// Each kind is a list of groups; a group becomes one Cesium Primitive (one draw call) whose
// modelMatrix is driven per frame. Parts: box ["b", cx, cy, cz, lx, ly, lz, color, pitchDeg?, yawDeg?]
// and cylinder ["c", cx, cy, cz, radius, length, color, axis("x"|"y"|"z")].

const K = {
  tire: "#17191c", rim: "#5a5f66", dark: "#26292e", glass: "#1d2b3a", steel: "#9aa1a9", silver: "#c9ced4",
  white: "#eef0f2", offwhite: "#dfe3e7", yellow: "#f2c11d", amber: "#ffb000", orange: "#f07b16", blue: "#2a6fd6",
  red: "#d23a2e", green: "#2f9e5b", grey: "#7d838b", rubber: "#2c2d30", belt: "#3a3c40",
};

const wheels = (xs, y, r, w = 0.42) => xs.flatMap(x => [["c", x, y, r, r, w, K.tire, "y"], ["c", x, -y, r, r, w, K.tire, "y"]]);

/** livery variants (body colours) picked per pooled instance */
export const LIVERY = {
  tug: [K.yellow, K.white, "#e9e9e2"],
  tractor: [K.orange, K.white, K.blue, K.yellow],
  fuel: [K.white, "#f4f4f4"],
  catering: [K.white],
  belt: [K.yellow, K.grey, K.white],
  bus: [K.blue, K.green, "#1f4f8f"],
  car: [K.yellow],
  cart: [K.blue, K.grey, K.orange],
  person: ["#d8f02a", "#ff8a1c", "#e4f53a"],
  marshaller: ["#ff8a1c"],
  cone: ["#ff5a00"],
};
const SKIN = ["#d9a27c", "#a8714f", "#f0c8a6", "#7a4e33"];

/** low-poly ground crew figure (~1.75 m) in a high-vis vest; `up` = marshalling pose */
function person(vest, seed, up) {
  const skin = SKIN[seed % SKIN.length], trousers = "#2b3440";
  const arms = up
    ? [["b", 0.04, 0.3, 1.62, 0.11, 0.11, 0.6, vest], ["b", 0.04, -0.3, 1.62, 0.11, 0.11, 0.6, vest],
      ["b", 0.1, 0.3, 2.05, 0.06, 0.06, 0.4, "#ff6a00"], ["b", 0.1, -0.3, 2.05, 0.06, 0.06, 0.4, "#ff6a00"]]
    : [["b", 0, 0.28, 1.1, 0.12, 0.11, 0.6, vest], ["b", 0, -0.28, 1.1, 0.12, 0.11, 0.6, vest]];
  return [
    ["b", 0, 0.11, 0.42, 0.18, 0.16, 0.84, trousers], ["b", 0, -0.11, 0.42, 0.18, 0.16, 0.84, trousers],
    ["b", 0.03, 0.11, 0.04, 0.26, 0.15, 0.08, "#15171a"], ["b", 0.03, -0.11, 0.04, 0.26, 0.15, 0.08, "#15171a"],
    ["b", 0, 0, 1.13, 0.26, 0.44, 0.6, vest],
    ["b", 0, 0, 1.0, 0.27, 0.45, 0.05, K.silver], ["b", 0, 0, 1.24, 0.27, 0.45, 0.05, K.silver],
    ...arms,
    ["b", 0, 0, 1.55, 0.2, 0.19, 0.22, skin],
    ["b", 0, 0, 1.69, 0.23, 0.22, 0.07, seed % 2 ? K.white : "#30343a"],
    ["b", 0, 0.11, 1.56, 0.08, 0.05, 0.11, K.red], ["b", 0, -0.11, 1.56, 0.08, 0.05, 0.11, K.red],
  ];
}

/** Vehicle kinds. `len` = overall length, `lights` in model frame. */
export function kindDef(kind, body, accent, seed = 0) {
  switch (kind) {
    case "cone": return {
      len: 0.5, small: true,
      groups: [[
        ["b", 0, 0, 0.02, 0.42, 0.42, 0.04, "#ff5a00"],
        ["c", 0, 0, 0.36, 0.17, 0.66, "#ff5a00", "z", 0.025],
        ["c", 0, 0, 0.44, 0.105, 0.12, "#f4f4f4", "z", 0.075],
      ]],
      lights: { beacons: [], heads: [], tails: [] },
    };
    case "person": return { len: 0.5, groups: [person(body, seed, false)], lights: { beacons: [], heads: [], tails: [] }, small: true };
    case "marshaller": return { len: 0.5, groups: [person(body, seed, true)], lights: { beacons: [], heads: [], tails: [], wands: [[0.1, 0.3, 2.1], [0.1, -0.3, 2.1]] }, small: true };
    case "tug": return {
      len: 6.4,
      groups: [[
        ["b", 0, 0, 0.78, 6.4, 3.2, 0.86, body],
        ["b", 0, 0, 0.32, 6.5, 3.0, 0.24, K.dark],
        ["b", 3.0, 0, 0.42, 0.6, 2.8, 0.42, K.dark], // front bumper (aircraft side)
        ["b", -3.15, 0, 0.52, 0.22, 3.0, 0.5, K.dark],
        ["b", 2.1, 0, 1.24, 1.5, 1.7, 0.08, K.dark], // nose-wheel cradle
        ["b", -1.9, 0.85, 1.85, 1.55, 1.3, 1.3, K.glass], // cab
        ["b", -1.9, 0.85, 2.56, 1.7, 1.45, 0.12, body],
        ["b", -1.9, -0.6, 1.36, 1.6, 1.1, 0.3, K.dark], // engine deck
        ["b", 0, 1.62, 0.95, 5.6, 0.05, 0.14, K.dark], ["b", 0, -1.62, 0.95, 5.6, 0.05, 0.14, K.dark],
        ...wheels([2.05, -2.05], 1.42, 0.56, 0.5),
      ]],
      lights: { beacons: [[-1.9, 0.85, 2.72]], heads: [[3.33, 1.2, 0.9], [3.33, -1.2, 0.9]], tails: [[-3.3, 1.2, 0.8], [-3.3, -1.2, 0.8]] },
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
        ["b", 2.2, 0, 1.6, 1.4, 3.08, 2.0, K.glass], ["b", -2.2, 0, 1.6, 1.4, 3.08, 2.0, K.glass], // door bays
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
    // ---- jet bridge parts (see bridges in system.js)
    case "bridge": return {
      len: 30,
      groups: [
        [ // 0 rotunda (static, origin at rotunda centre on the ground)
          ["c", 0, 0, 1.9, 0.85, 3.8, K.grey, "z"],
          ["c", 0, 0, 5.15, 2.35, 3.1, K.silver, "z"],
          ["c", 0, 0, 6.75, 2.45, 0.12, K.offwhite, "z"],
        ],
        [ // 1 outer tunnel: unit length along +x, floor at z = 0
          ["b", 0.5, 0, 1.38, 1, 2.75, 2.76, K.silver],
          ["b", 0.5, 0, 1.68, 1, 2.8, 0.8, K.glass],
          ["b", 0.5, 0, 2.78, 1, 2.62, 0.05, K.offwhite],
        ],
        [ // 2 inner tunnel (telescopes inside the outer one)
          ["b", 0.5, 0, 1.24, 1, 2.42, 2.46, K.offwhite],
          ["b", 0.5, 0, 1.58, 1, 2.47, 0.7, K.glass],
        ],
        [ // 3 cab + bellows (x toward the fuselage, floor at z = 0)
          ["b", -0.2, 0, 1.42, 3.2, 3.5, 2.84, K.silver],
          ["b", -0.2, 0, 1.75, 3.25, 3.55, 0.75, K.glass],
          ["b", 1.75, 0, 1.4, 0.75, 3.1, 2.6, K.rubber],
          ["b", -0.2, 0, 2.88, 3.3, 3.6, 0.08, K.offwhite],
        ],
        [ // 4 drive column + wheel bogie, unit height (scaled to the tunnel floor)
          ["b", 0, 0.9, 0.55, 0.34, 0.34, 0.9, K.grey], ["b", 0, -0.9, 0.55, 0.34, 0.34, 0.9, K.grey],
          ["b", 0, 0, 0.09, 1.3, 2.9, 0.12, K.dark],
          ["b", 0.45, 1.3, 0.12, 0.7, 0.4, 0.2, K.tire], ["b", 0.45, -1.3, 0.12, 0.7, 0.4, 0.2, K.tire],
          ["b", -0.45, 1.3, 0.12, 0.7, 0.4, 0.2, K.tire], ["b", -0.45, -1.3, 0.12, 0.7, 0.4, 0.2, K.tire],
        ],
      ],
      lights: { beacons: [], heads: [], tails: [] },
    };
  }
  return null;
}

export const COLORS = K;
