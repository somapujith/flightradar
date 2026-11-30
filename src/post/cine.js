// "aero-40-dof" + "aero-45-motionblur": cinematic lens for the drone cam (and camera flights).
// DOF: focus locked on the followed aircraft's view depth (smoothed), thin-lens CoC with a sharp band
// as deep as the aircraft, half-res scatter-as-gather bokeh. Motion blur: per-pixel camera velocity
// from reprojecting each depth sample with the previous frame's view-projection; the tracked
// aircraft (screen disc + depth band) has zero velocity and is never gathered, so it stays sharp.
// The HUD is DOM and never touched; labels are off in the drone cam.
import * as Cesium from "cesium";
import { DOF_PRE, DOF_BLUR, DOF_MIX, MOTION } from "./glsl.js";

const { PostProcessStage: Stage, PostProcessStageComposite: Composite, PostProcessStageSampleMode: SM, Cartesian3, Cartesian4, Matrix4 } = Cesium;
const DOF_PX = [0, 2.5, 3.5, 4.5];  // max background blur radius (full-res px) per tier: soften, not smear
const DOF_TAPS = [0, 16, 24, 32];
const MB_TAPS = [0, 6, 9, 12];
const SHUTTER = 0.5 / 60;          // exposure time (s): a 180° shutter at 60 fps
const s3 = new Cartesian3(), s4 = new Cartesian4(), s4b = new Cartesian4();

export class Cine {
  constructor(viewer) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.focus = 300; this.range = 25; this.maxPx = 8; this.dofK = 0; this.taps = 24;
    this.mbK = 0; this.mbScale = 0; this.mbTaps = 10; this.maxUv = 0.025;
    this.reproj = new Matrix4();
    this.curP = new Matrix4(); // un-jittered current projection (TAA jitters czm_projection)
    this.prevVP = new Matrix4(); this.hasPrev = false;
    this.prevPos = new Cartesian3(); this.prevDir = new Cartesian3();
    this.target = new Cartesian3(0, 0, -1); this.targetR = 0; this.targetM = 0;
    this.subject = new Cartesian3(0, 0, -1);
    this.dofOffT = 0; this.mbOffT = 0;
    this.debug = false; // motion-blur debug view (window.__post.cine.debug = true)

    const pre = new Stage({ name: "aero-40-dof-pre", fragmentShader: DOF_PRE, textureScale: 0.5, sampleMode: SM.LINEAR,
      uniforms: { u_focus: () => this.focus, u_range: () => this.range } });
    const blur = new Stage({ name: "aero-40-dof-blur", fragmentShader: DOF_BLUR, textureScale: 0.5, sampleMode: SM.LINEAR,
      uniforms: { u_maxPx: () => this.maxPx * 0.5, u_taps: () => this.taps } });
    const chain = new Composite({ name: "aero-40-dof-chain", stages: [pre, blur], inputPreviousStageTexture: true });
    const mix = new Stage({ name: "aero-40-dof-mix", fragmentShader: DOF_MIX,
      uniforms: { u_blur: "aero-40-dof-chain", u_focus: () => this.focus, u_range: () => this.range, u_maxPx: () => this.maxPx, u_strength: () => this.dofK, u_subject: () => this.subject } });
    this.dof = new Composite({ name: "aero-40-dof", stages: [chain, mix], inputPreviousStageTexture: false });
    this.motion = new Stage({ name: "aero-45-motionblur", fragmentShader: MOTION,
      uniforms: {
        u_reproj: () => this.reproj, u_curP: () => this.curP, u_scale: () => this.mbScale, u_maxUv: () => this.maxUv, u_strength: () => this.mbK, u_taps: () => this.mbTaps,
        u_target: () => this.target, u_targetR: () => this.targetR, u_targetM: () => this.targetM, u_debug: () => (this.debug ? 1 : 0),
      } });
    this.dof.enabled = false;
    this.motion.enabled = false;
    const col = this.scene.postProcessStages;
    col.add(this.dof);
    col.add(this.motion);
  }

  /**
   * f: { tier, dio, drone: { id, entry, flying, len } | null, flight (0..1 camera flight / cut
   * strength), reduced (prefers-reduced-motion) }
   */
  update(f, dt) {
    const scene = this.scene, cam = scene.camera, now = performance.now();
    const t = f.tier;
    const d = f.drone;
    // ------------------------------------------------ subject (screen position, depth, size)
    let subj = false;
    if (d?.entry?.pos) {
      const p = d.entry.pos;
      const rel = Cartesian3.subtract(p, cam.positionWC, s3);
      const z = Cartesian3.dot(rel, cam.directionWC);
      if (z > 1) {
        const dist = Cartesian3.magnitude(rel);
        // focus: the aircraft's view depth (critically smoothed, snaps on a big jump)
        const k = Math.abs(z - this.focus) > this.focus * 0.6 ? 1 : Math.min(1, dt * 7);
        this.focus += (z - this.focus) * k;
        this.range = Math.max(6, d.len * 0.55 + z * 0.02);
        const vEC = Matrix4.multiplyByPoint(cam.viewMatrix, p, s3);
        s4.x = vEC.x; s4.y = vEC.y; s4.z = vEC.z; s4.w = 1;
        const clip = Matrix4.multiplyByVector(cam.frustum.projectionMatrix, s4, s4b);
        if (clip.w > 1e-6) {
          this.target.x = clip.x / clip.w * 0.5 + 0.5;
          this.target.y = clip.y / clip.w * 0.5 + 0.5;
          this.target.z = z;
          const P11 = cam.frustum.projectionMatrix[5];
          this.targetR = (d.len * 0.62 / dist) * P11 * 0.5 + 0.004;
          this.targetM = d.len * 0.65 + 4;
          subj = true;
        }
      }
    }
    if (!subj) this.target.z = -1;
    this.subject.x = this.target.x; this.subject.y = this.target.y; this.subject.z = subj ? this.targetR : -1;

    // ------------------------------------------------ DOF: drone cam only
    const dofWant = t >= 1 && !f.dio && subj && !!d;
    const dofT = dofWant ? (d.flying ? 0.35 : 1) : 0;
    this.dofK += (dofT - this.dofK) * Math.min(1, dt * 2.5);
    this.maxPx = DOF_PX[t] || 0;
    this.taps = DOF_TAPS[t] || 16;
    if (dofWant) this.dofOffT = now;
    const dofOn = dofWant || (this.dof.enabled && now - this.dofOffT < 1200 && this.dofK > 0.01);
    if (this.dof.enabled !== dofOn) this.dof.enabled = dofOn;

    // ------------------------------------------------ motion blur: reprojection of last frame
    const V = cam.viewMatrix, P = cam.frustum.projectionMatrix;
    const moveDir = Cartesian3.dot(cam.directionWC, this.prevDir);
    const moved = Cartesian3.distance(cam.positionWC, this.prevPos);
    const h = Math.max(30, f.camH);
    // a cut (teleport / instant view change) is not motion
    const cut = !this.hasPrev || moveDir < 0.94 || moved > h * 0.5 + 200;
    Matrix4.multiply(this.prevVP, cam.inverseViewMatrix, this.reproj);
    Matrix4.clone(P, this.curP);
    Matrix4.multiply(P, V, this.prevVP);
    Cartesian3.clone(cam.positionWC, this.prevPos);
    Cartesian3.clone(cam.directionWC, this.prevDir);
    this.hasPrev = true;
    const mbWant = t >= 1 && !f.dio && !f.reduced && (d ? 1 : f.flight) > 0;
    const mbT = mbWant && !cut ? (d ? 1 : 0.6 * f.flight) : 0;
    this.mbK += (mbT - this.mbK) * Math.min(1, dt * 5);
    if (cut) this.mbK = 0;
    this.mbScale = SHUTTER / Math.max(1 / 240, dt);
    this.mbTaps = MB_TAPS[t] || 6;
    if (mbWant) this.mbOffT = now;
    const mbOn = mbWant || (this.motion.enabled && now - this.mbOffT < 1500);
    if (this.motion.enabled !== mbOn) this.motion.enabled = mbOn;
  }
}
