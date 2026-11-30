// Keeps a BillboardCollection from re-allocating its vertex arrays every frame.
//
// Cesium picks STATIC / STREAM buffer usage per billboard property from the set of properties
// changed since the collection's vertex arrays were last created, and re-creates ALL of them (typed
// arrays for every billboard + new GL buffers) whenever that set differs. A collection whose
// billboards change a different mix of properties from frame to frame (most lights move, a few are
// toggled, a few recoloured) therefore re-allocates every frame: measured ~150 MB per 25 s of
// short-lived ArrayBuffers for the city-life night lights alone (a main cause of the JS heap's
// several-hundred-MB GC sawtooth at airports).
//
// streamKeeper() adds one invisible billboard (zero scale, transparent) whose listed properties are
// touched on every call, so the changed set is the same every frame: after one re-creation those
// properties stay STREAM and Cesium only rewrites the billboards that actually changed. Call the
// returned function once per frame before the collection updates (the same frames the collection's
// own billboards are modified in).
import * as Cesium from "cesium";

const { Cartesian3, Color } = Cesium;

/** props: any of "show", "position", "color", "scale" (the properties the owner ever changes) */
export function streamKeeper(collection, image, position, props = ["show", "position", "color", "scale"]) {
  const p0 = Cartesian3.clone(position), p1 = Cartesian3.add(position, new Cartesian3(0.001, 0, 0), new Cartesian3());
  const c0 = new Color(0, 0, 0, 0), c1 = new Color(0, 0, 0, 1 / 1024);
  const bb = collection.add({ position: p0, image, show: false, scale: 0, color: c0 });
  const has = new Set(props);
  let f = false;
  const touch = () => {
    f = !f;
    if (has.has("show")) bb.show = f;
    if (has.has("scale")) bb.scale = f ? 1e-6 : 0;
    if (has.has("color")) bb.color = f ? c1 : c0;
    if (has.has("position")) bb.position = f ? p1 : p0;
  };
  touch.billboard = bb;
  return touch;
}
