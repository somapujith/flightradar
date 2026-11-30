// Constants and tile math shared by the worker (build.js) and the main thread (layer.js).

/** bytes per vertex (see build.js for the layout) */
export const STRIDE = 20;
/** position quantisation (1/Q m) and window-bay coordinate quantisation */
export const Q = 20;
export const UQ = 32;
/** size classes (m) for the LOD prefix: prefix[k] = index count of buildings with size >= SIZES[k] */
export const SIZES = [160, 100, 64, 40, 26, 17, 11, 7, 4.5, 0];

const D2R = Math.PI / 180;

/** centre (degrees) of the Web Mercator tile z/x/y */
export function tileCenter(z, x, y) {
  const n = 2 ** z;
  const lon = ((x + 0.5) / n) * 360 - 180;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) / D2R;
  return { lat, lon };
}
