// Cesium's built-in post slots, owned by src/post: MSAA, HDR + tonemapping (exposure follows day /
// night), FXAA, ambient occlusion and bloom.
//
// AO and bloom replace the stock composites inside PostProcessStageCollection (same slots: they run
// before tonemapping, on the linear HDR scene). The stock versions write 8-bit textures (HDR is
// clamped before the tonemapper), the stock AO is unfiltered per-pixel noise and the stock bloom is
// a contrast/brightness hack without a threshold. Ours: HBAO with a depth-aware blur and distance
// fade, and a thresholded multi-scale bloom, both with half-float outputs.
import * as Cesium from "cesium";
import { AO_GEN, AO_BLUR, AO_APPLY, BLOOM_PRE, BLOOM_DOWN, BLOOM_UP, BLOOM_MIX, TONEMAP } from "./glsl.js";

const { PostProcessStage: Stage, PostProcessStageComposite: Composite, PostProcessStageSampleMode: SM } = Cesium;

// per tier (0 low .. 3 ultra)
const MSAA = [1, 2, 4, 4];
const AO_TIER = [null, { scale: 0.5, dirs: 4, steps: 5 }, { scale: 1, dirs: 5, steps: 6 }, { scale: 1, dirs: 6, steps: 8 }];
const BLOOM_ON = [false, true, true, true];

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** walks a stage / composite tree */
function walk(stage, fn) {
  fn(stage);
  const n = stage.length;
  if (n !== undefined) for (let i = 0; i < n; i++) walk(stage.get(i), fn);
}

/** swaps one of the collection's built-in composites (`_ao` / `_bloom`) for ours */
function swapSlot(col, slot, composite) {
  const old = col[slot];
  if (!old || !col._stageNames || !col._textureCache) throw new Error("post-process internals changed");
  walk(old, s => { if (col._stageNames[s.name] === s) delete col._stageNames[s.name]; });
  walk(composite, s => { col._stageNames[s.name] = s; s._textureCache = col._textureCache; });
  composite.enabled = false;
  col[slot] = composite;
  col._textureCacheDirty = true;
  try { old.destroy(); } catch { /* never initialised */ }
}

export class Builtins {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.col = viewer.scene.postProcessStages;
    const ctx = this.scene.context;
    this.half = !!(ctx.halfFloatingPointTexture && ctx.colorBufferHalfFloat) ? Cesium.PixelDatatype.HALF_FLOAT : Cesium.PixelDatatype.UNSIGNED_BYTE;
    this.tier = -1;
    this.exposure = 1;
    this.ao = { strength: 0, on: false, radius: 3.4, bias: 0.1, fadeNear: 350, fadeFar: 1500, dirs: 6, steps: 8, intensity: 1.0, debug: false };
    this.bloom = { threshold: 1.6, knee: 0.5, intensity: 0.05, spread: 1.0 };
    this.custom = { ao: false, bloom: false };
    this.tonemapperName = "AERO_NEUTRAL";
    this.installAo();
    this.installBloom();
    this.setTonemapper(this.tonemapperName);
  }

  installAo() {
    const A = this.ao;
    try {
      const gen = new Stage({
        name: "aero_ao_gen", fragmentShader: AO_GEN,
        uniforms: { u_radius: () => A.radius, u_bias: () => A.bias, u_fadeNear: () => A.fadeNear, u_fadeFar: () => A.fadeFar, u_dirs: () => A.dirs, u_steps: () => A.steps },
      });
      const bx = new Stage({ name: "aero_ao_bx", fragmentShader: AO_BLUR, uniforms: { u_dir: new Cesium.Cartesian2(1, 0) }, sampleMode: SM.LINEAR });
      const by = new Stage({ name: "aero_ao_by", fragmentShader: AO_BLUR, uniforms: { u_dir: new Cesium.Cartesian2(0, 1) }, sampleMode: SM.LINEAR });
      const chain = new Composite({ name: "aero_ao_chain", stages: [gen, bx, by], inputPreviousStageTexture: true });
      const apply = new Stage({ name: "aero_ao_apply", fragmentShader: AO_APPLY, pixelDatatype: this.half, uniforms: { u_ao: "aero_ao_chain", u_strength: () => A.strength, u_debug: () => (A.debug ? 1 : 0) } });
      this.aoStages = [gen, bx, by];
      swapSlot(this.col, "_ao", new Composite({ name: "aero_ao", stages: [chain, apply], inputPreviousStageTexture: false }));
      this.custom.ao = true;
    } catch (e) { console.warn("[post] custom AO unavailable, using Cesium's:", e.message); }
  }

  installBloom() {
    const B = this.bloom, L = SM.LINEAR, H = this.half;
    try {
      const pre = new Stage({ name: "aero_bloom_pre", fragmentShader: BLOOM_PRE, textureScale: 0.5, sampleMode: L, pixelDatatype: H,
        uniforms: { u_threshold: () => B.threshold, u_knee: () => B.knee, u_exposure: () => this.exposure } });
      const down = (i, s) => new Stage({ name: `aero_bloom_d${i}`, fragmentShader: BLOOM_DOWN, textureScale: s, sampleMode: L, pixelDatatype: H });
      const up = (i, s, level) => new Stage({ name: `aero_bloom_u${i}`, fragmentShader: BLOOM_UP, textureScale: s, sampleMode: L, pixelDatatype: H,
        uniforms: { u_level: level, u_spread: () => B.spread } });
      const stages = [pre, down(1, 0.25), down(2, 0.125), down(3, 0.0625), down(4, 0.03125),
        up(3, 0.0625, "aero_bloom_d3"), up(2, 0.125, "aero_bloom_d2"), up(1, 0.25, "aero_bloom_d1"), up(0, 0.5, "aero_bloom_pre")];
      const chain = new Composite({ name: "aero_bloom_chain", stages, inputPreviousStageTexture: true });
      const mix = new Stage({ name: "aero_bloom_mix", fragmentShader: BLOOM_MIX, pixelDatatype: H, uniforms: { u_bloom: "aero_bloom_chain", u_intensity: () => B.intensity } });
      swapSlot(this.col, "_bloom", new Composite({ name: "aero_bloom", stages: [chain, mix], inputPreviousStageTexture: false }));
      this.custom.bloom = true;
    } catch (e) { console.warn("[post] custom bloom unavailable, using Cesium's:", e.message); }
  }

  /** "AERO_NEUTRAL" (ours, default) or one of Cesium's Tonemapper names (comparisons) */
  setTonemapper(name) {
    const T = Cesium.Tonemapper;
    try {
      if (name === "AERO_NEUTRAL") {
        const stage = new Stage({ name: "aero_tonemap", fragmentShader: TONEMAP, uniforms: { exposure: this.exposure } });
        const col = this.col, old = col._tonemapping;
        if (!old || !col._stageNames) throw new Error("post-process internals changed");
        delete col._stageNames[old.name];
        stage._textureCache = col._textureCache;
        col._stageNames[stage.name] = stage;
        stage.enabled = old.enabled;
        col._tonemapping = stage;
        col._textureCacheDirty = true;
        try { old.destroy(); } catch { /* never initialised */ }
      } else if (T && name in T) {
        if (this.tonemapperName === "AERO_NEUTRAL") this.col._tonemapper = undefined; // force the rebuild
        this.col.tonemapper = T[name];
      } else return;
      this.tonemapperName = name;
      this.col.exposure = this.exposure;
    } catch (e) { console.warn("[post] tonemapper", e.message); }
  }

  /**
   * tier change: MSAA samples, AO quality / resolution. HDR follows the device, not the frame rate:
   * it is off only for software renderers or an explicit "low" choice. Flipping it recompiles
   * every visible shader and changes the look, so the auto tier (which steps down under load)
   * never toggles it.
   */
  setTier(t, pref = "auto") {
    if (t === this.tier && pref === this.pref) return;
    this.tier = t;
    this.pref = pref;
    const s = this.scene;
    if (s.msaaSupported) s.msaaSamples = MSAA[t];
    if (s.highDynamicRangeSupported) {
      if (this.hdrBase === undefined) this.hdrBase = t >= 1; // the device's starting tier
      s.highDynamicRange = pref === "low" ? false : pref === "auto" ? this.hdrBase : true;
    }
    const q = AO_TIER[t];
    if (q) {
      this.ao.dirs = q.dirs;
      this.ao.steps = q.steps;
      if (this.aoStages) for (const st of this.aoStages) {
        if (st._textureScale !== q.scale) { st._textureScale = q.scale; this.col._textureCacheDirty = true; }
      }
    }
  }

  /**
   * per frame. f = { camH (m above ground), night 0..1, dio (diorama active), ill (illustrated
   * strength), space 0..1, taa (TAA resolving this frame) }
   */
  update(f, dt) {
    const t = this.tier;
    // ---- FXAA only without TAA (on a temporally resolved image it would only blur)
    const fxaa = !f.taa;
    if (this.col.fxaa.enabled !== fxaa) this.col.fxaa.enabled = fxaa;

    // ---- exposure: neutral by day and from orbit (the light levels belong to the sky model); a
    // little lower at night close to the ground - linear-light HDR lifts moonlit surfaces compared
    // with the old display-space lighting, and lights still read through the night bloom
    const target = 1.0 - 0.08 * f.night * (1 - f.space);
    this.exposure += (target - this.exposure) * Math.min(1, dt * 2);
    if (Math.abs(this.col.exposure - this.exposure) > 1e-4) this.col.exposure = this.exposure;

    // ---- AO: close views only, faded by height, tier-scaled; off in the diorama (tabletop look)
    const A = this.ao, aoTier = !!AO_TIER[t] && this.custom.ao;
    const want = aoTier && !f.dio && f.camH < (A.on ? 5500 : 4800);
    const k = want ? (1 - smooth(1500, 5000, f.camH)) * A.intensity * (1 - 0.35 * f.ill) : 0;
    A.strength += (k - A.strength) * Math.min(1, dt * 3);
    const on = want || A.strength > 0.01;
    if (on !== A.on) { A.on = on; this.col.ambientOcclusion.enabled = on; }

    // ---- bloom: a high threshold by day (only the sun, glints and specular hits), a low one at
    // night so runway lights, strobes and city lights glow photographically
    const B = this.bloom;
    const n = f.night;
    B.threshold = 1.9 - 1.35 * n;
    B.knee = 0.45 - 0.2 * n;
    B.intensity = 0.045 + 0.16 * n;
    const bloomOn = BLOOM_ON[t] && this.custom.bloom;
    if (this.col.bloom.enabled !== bloomOn) this.col.bloom.enabled = bloomOn;
  }

  stages() {
    return { ao: this.col.ambientOcclusion, bloom: this.col.bloom, tonemap: this.col._tonemapping, fxaa: this.col.fxaa };
  }
}
