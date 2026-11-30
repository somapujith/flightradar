// Optional glTF props for ground vehicles from public/models/web/manifest.json (sourced separately as
// CC0 / CC-BY assets; credits in public/models/web/ATTRIBUTION.md). Manifest convention: glTF +Y up,
// nose +Z, left +X, metres, origin = footprint centre on the ground — i.e. after Cesium's default
// axis conversion the model frame is x forward, y left, z up, exactly like our procedural vehicles.
// Absent or unrecognised manifests are fine: the procedural vehicles are used instead.
import * as Cesium from "cesium";
import { staticLighting } from "../render/aircraftLayer.js";

/** vehicle kind -> manifest prop keys to try (first match wins). Kinds not listed stay procedural
 *  (tug, belt loader, catering high-loader, fuel, GPU, lavatory truck and baggage train are animated
 *  or purpose-built, and share one look). */
const WANT = { car: ["follow_me"], bus: ["apron_bus"] };

export class PropLibrary {
  constructor() { this.entries = new Map(); this.loaded = false; }

  async load() {
    let man;
    try {
      const r = await fetch("/models/web/manifest.json", { cache: "no-cache" });
      if (!r.ok || !/json/.test(r.headers.get("content-type") || "")) return;
      man = await r.json();
    } catch { return; }
    const props = man?.props && typeof man.props === "object" ? man.props : null;
    if (!props) return;
    for (const [kind, keys] of Object.entries(WANT)) {
      const key = keys.find(k => props[k]?.file);
      if (!key) continue;
      const e = props[key];
      const url = /^(https?:)?\//.test(e.file) ? e.file : `/${e.file.replace(/^\.?\//, "")}`;
      this.entries.set(kind, new Prop(kind, url, e));
    }
    this.loaded = true;
  }

  /** a prop for this kind, or null (procedural fallback) */
  modelFor(kind) {
    const p = this.entries.get(kind);
    return p && !p.failed ? p : null;
  }
}

class Prop {
  constructor(kind, url, e) {
    this.kind = kind; this.url = url; this.e = e; this.failed = false;
    const len = +e.length || 4, span = +e.span || 2, h = +e.height || 2;
    this.len = len;
    // light anchors in the model frame (x fwd, y left, z up) derived from the prop's bounding box
    const hy = Math.max(0.3, span / 2 - 0.35);
    this.lights = {
      beacons: kind === "cone" ? [] : kind === "car" ? [[-0.3, 0.45, h + 0.04], [-0.3, -0.45, h + 0.04]] : [[len * 0.3, 0, h + 0.06]],
      heads: kind === "cone" ? [] : [[len / 2 + 0.05, hy, 0.8], [len / 2 + 0.05, -hy, 0.8]],
      tails: kind === "cone" ? [] : [[-len / 2 - 0.05, hy, 0.85], [-len / 2 - 0.05, -hy, 0.85]],
    };
  }

  /** start loading a Model for a slot; calls back with it once ready (null on failure) */
  create(onReady) {
    // static sky lighting: no per-vehicle dynamic environment map (re-rendered as the vehicle moves)
    Cesium.Model.fromGltfAsync({ url: this.url, show: false, shadows: Cesium.ShadowMode.ENABLED, incrementallyLoadTextures: false, ...staticLighting() })
      .then(m => onReady(m))
      .catch(err => {
        if (!this.failed) console.warn(`[groundfx] prop ${this.kind} unavailable, using procedural model:`, err?.message || err);
        this.failed = true;
        onReady(null);
      });
  }
}
