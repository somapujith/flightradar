// Hand-painted miniature palette (Tiny-SFO-like: warm sand, fresh greens, deep teal water,
// dark asphalt with crisp white markings, white/light-grey buildings).
export const PAL = {
  land: "#dcd3b4",
  landuse: {
    aerodrome: "#a4c46c", grass: "#a8c876", meadow: "#b7cb86", park: "#95c36b", golf: "#8fc566", pitch: "#7fbd62",
    farmland: "#dcd59d", farmyard: "#d8c9a2", orchard: "#a9c47e", allotments: "#b8c98c",
    forest: "#73a05c", scrub: "#a9b880", wetland: "#a1c2a3", sand: "#eedfb1", beach: "#f1e2b6", bare: "#d0c8b6",
    residential: "#e4ddd0", industrial: "#d9d3cb", commercial: "#e8dcd3", retail: "#ecd9d1", military: "#d6d3bf",
    railway: "#d4cec4", construction: "#dacfb1", parking: "#c3c0ba", cemetery: "#aec594", pier: "#d6cab2",
  },
  // drawing order (low first): broad covers below, small detailed features on top
  order: ["farmland", "meadow", "scrub", "forest", "wetland", "bare", "sand", "beach", "aerodrome", "residential", "industrial",
    "commercial", "retail", "military", "railway", "construction", "farmyard", "orchard", "allotments", "grass", "cemetery",
    "golf", "park", "pitch", "parking", "pier"],
  forestDot: "rgba(64,112,58,0.55)", forestHi: "rgba(160,205,120,0.35)",
  stripe: "rgba(255,255,255,0.075)", stripeDark: "rgba(40,70,20,0.05)",
  water: "#2c8b98", waterDeep: "#23798b", waterShallow: "rgba(110,196,196,0.55)", waterEdge: "rgba(190,236,226,0.75)",
  road: { motorway: "#55585f", trunk: "#5a5d64", primary: "#5f6269", secondary: "#64676e", tertiary: "#6a6d73", minor: "#7d8086", service: "#94969a", ped: "#c9c2b4" },
  casing: "#3d3f45", curb: "rgba(250,248,240,0.55)",
  mark: "#f6f5ef", markYellow: "#f1c64a",
  ballast: "#a49e94", rail: "#4f5156", sleeper: "#7a6c5e",
  roof: ["#f3f1ec", "#ebe9e3", "#e3e2de", "#efe6d6", "#dfe3e6", "#e8e4dc"],
  shadow: "rgba(38,44,62,0.30)",
};

/** building colour by kind (+ stable per-building variation) */
export function buildingColor(kind, seed) {
  const r = PAL.roof;
  if (kind === "industrial" || kind === "warehouse" || kind === "hangar" || kind === "manufacture") return seed % 3 ? "#dfe2e4" : "#d4d8db";
  if (kind === "commercial" || kind === "office" || kind === "retail" || kind === "hotel") return seed % 4 ? "#eef0f1" : "#dde5ea";
  if (kind === "terminal" || kind === "transportation") return "#f4f4f2";
  if (kind === "house" || kind === "detached" || kind === "residential" || kind === "semidetached_house" || kind === "terrace") return r[seed % r.length];
  return r[(seed >> 2) % r.length];
}
