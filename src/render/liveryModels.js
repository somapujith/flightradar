// Paint-mask geometry for the web models (public/models/web/*.glb), measured from their vertex data
// (glTF frame: +Y up, nose +Z, left wing +X, metres; aircraft origin on the fuselage centreline).
// Same layout as fleet.json "paint" for the procedural fleet (scripts/build-models.mjs):
//   R/W   fuselage vertical / horizontal radius     zt/zn  tail / nose z
//   fin   [yRoot, yTip, leRoot, leTip, teRoot, teTip, halfThickness]
//   eng   [[|x|, y, zCentre, radius, halfLength], ...] (mirrored)
//   mode  1 = textured (keep dark+unsaturated texels: baked windows/doors), 2 = flat materials (keep glossy
//         glass materials and near-black parts)
//   ga    true: general-aviation / rotorcraft model - only painted when an operator is known
export const WEB_MASKS = {
  narrow: { R: 2.1, W: 1.95, zt: -18.2, zn: 18.78, fin: [2.1, 8.0, -11.2, -16.1, -17.0, -18.78, 0.45], eng: [[5.1, -2.25, 5.4, 1.12, 2.1]], mode: 1 },
  narrow_b737: { R: 2.11, W: 2.0, zt: -19.65, zn: 19.75, fin: [2.15, 9.5, -12.6, -17.95, -18.1, -19.75, 0.55], eng: [[5.25, -1.75, 4.0, 1.12, 2.0]], mode: 1 },
  regional: { R: 1.7, W: 1.61, zt: -15.77, zn: 15.85, fin: [1.72, 7.6, -10.15, -14.4, -14.55, -15.85, 0.45], eng: [[4.25, -1.4, 3.2, 0.92, 1.6]], mode: 1 },
  wide: { R: 3.19, W: 3.07, zt: -32.5, zn: 33.4, fin: [3.2, 11.7, -22.4, -30.55, -29.5, -33.3, 0.4], eng: [[10.4, -3.55, 7.9, 1.8, 3.5]], mode: 1 },
  wide_b787: { R: 3.06, W: 2.95, zt: -28.1, zn: 28.35, fin: [3.1, 11.7, -17.0, -25.7, -24.8, -28.35, 0.4], eng: [[9.4, -2.95, 6.9, 1.75, 3.4]], mode: 1 },
  wide_b789: { R: 3.19, W: 2.92, zt: -31.4, zn: 31.4, fin: [3.1, 11.2, -20.6, -27.7, -28.5, -30.9, 0.3], eng: [[9.75, -2.6, 6.4, 1.85, 3.8]], mode: 1 },
  heavy: { R: 4.0, W: 3.6, zt: -34.5, zn: 36.36, fin: [4.3, 16.6, -21.5, -33.6, -32.2, -36.36, 0.6], eng: [[16.0, -3.7, 9.2, 1.6, 3.7], [26.0, -3.0, 1.1, 1.6, 3.7]], mode: 1 },
  heavy_b744: { R: 3.4, W: 3.2, zt: -35.3, zn: 35.33, fin: [3.67, 13.84, -20.4, -25.44, -33.9, -32.72, 0.6], eng: [[10.25, -1.9, 3.6, 1.35, 3.3], [20.75, -1.25, -2.66, 1.3, 3.3]], mode: 2 },
  turboprop: { R: 1.31, W: 1.4, zt: -13.53, zn: 13.59, fin: [1.4, 5.56, -9.0, -11.5, -13.0, -13.6, 0.4], eng: [[4.1, 0.7, 2.2, 0.75, 2.6]], mode: 1 },
  bizjet: { R: 1.0, W: 0.89, zt: -7.0, zn: 7.9, fin: [1.0, 3.86, -4.3, -5.9, -7.0, -7.4, 0.5], eng: [[1.3, 0.65, -3.2, 0.45, 1.3]], mode: 1, ga: true },
  bizjet_lj45: { R: 1.0, W: 0.73, zt: -8.6, zn: 8.84, fin: [1.0, 4.34, -3.9, -5.9, -7.78, -8.4, 0.4], eng: [[1.3, 1.0, -4.9, 0.45, 1.55]], mode: 2, ga: true },
  bizjet_g650: { R: 1.35, W: 1.27, zt: -14.75, zn: 15.2, fin: [2.5, 6.2, -7.1, -10.0, -14.6, -14.6, 0.4], eng: [[2.35, 1.65, -8.0, 0.78, 2.8]], mode: 2, ga: true },
  light: { R: 0.74, W: 0.56, zt: -3.9, zn: 4.14, fin: [0.6, 1.46, -2.5, -3.2, -3.9, -4.1, 0.25], eng: [], mode: 1, ga: true },
  light_c208: { R: 1.03, W: 0.87, zt: -6.34, zn: 6.34, fin: [0.87, 2.84, -3.4, -4.6, -6.2, -6.2, 0.3], eng: [], mode: 2, ga: true },
  heli_cc0: { R: 1.1, W: 0.77, zt: -5.49, zn: 6.05, fin: [0.9, 1.91, -3.2, -3.2, -5.4, -6.1, 0.3], eng: [], mode: 1, ga: true },
};

/** Generic estimate for a web model without a measured entry (no engine mask). */
export function estimateMask(meta) {
  const R = meta.fuselageRadius || meta.radius * 0.08, W = meta.fuselageHalfWidth || R;
  const L = meta.length, H = meta.height || R * 5;
  const top = H - (meta.groundOffset || R);
  return {
    R, W, zt: -L / 2, zn: L / 2,
    fin: [R, Math.max(R * 1.5, top), -L * 0.3, -L * 0.43, -L * 0.47, -L * 0.5, 0.45], eng: [], mode: 1, ga: true,
  };
}
