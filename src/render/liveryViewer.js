// Flight-card 3D viewer: the selected aircraft's actual model with its baked airline livery, slowly
// turning, drag to orbit. three.js (GLTFLoader + the same baked livery pixels the globe uses).
// Lazy-loaded by the card; dispose() frees the WebGL context.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { liveryViewerAssets } from "./livery.js";

/**
 * @param {HTMLElement} el container (positioned; the canvas fills it)
 * @param {{al?: string, type?: string, category?: string}} info airline ICAO, ICAO aircraft type, category
 * @returns {Promise<{canvas: HTMLCanvasElement, key: string, dispose(): void} | null>} null when WebGL is unavailable
 */
export async function mountLiveryViewer(el, info) {
  const assets = await liveryViewerAssets(info);
  let renderer;
  const canvas = document.createElement("canvas");
  canvas.className = "fc-3d";
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab;outline:none";
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "low-power", preserveDrawingBuffer: false });
  } catch { return null; }
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = env;
  scene.add(new THREE.HemisphereLight(0xe4eeff, 0x2a2e35, 0.7));
  const sun = new THREE.DirectionalLight(0xfff6ea, 2.4);
  sun.position.set(-6, 10, 7);
  scene.add(sun);
  const rim = new THREE.DirectionalLight(0x9fd4ff, 1.1);
  rim.position.set(5, 3, -9);
  scene.add(rim);

  const ab = assets.glb.buffer.slice(assets.glb.byteOffset, assets.glb.byteOffset + assets.glb.byteLength);
  const gltf = await new GLTFLoader().parseAsync(ab, "");
  const model = gltf.scene;
  let map = null;
  if (assets.pixels) {
    const px = assets.pixels;
    map = new THREE.DataTexture(px.data, px.width, px.height, THREE.RGBAFormat);
    map.colorSpace = THREE.SRGBColorSpace;
    map.flipY = false;
    map.generateMipmaps = true;
    map.minFilter = THREE.LinearMipmapLinearFilter;
    map.magFilter = THREE.LinearFilter;
    map.anisotropy = renderer.capabilities.getMaxAnisotropy();
    map.channel = assets.uvSet;
    map.needsUpdate = true;
  }
  const disposables = [];
  model.traverse(o => {
    if (!o.isMesh) return;
    disposables.push(o.geometry);
    const olds = Array.isArray(o.material) ? o.material : [o.material];
    if (map) {
      o.material = new THREE.MeshStandardMaterial({ map, roughness: 0.36, metalness: 0.1, envMapIntensity: 0.85, side: THREE.DoubleSide });
      disposables.push(o.material);
      for (const m of olds) { for (const k of Object.keys(m)) if (m[k]?.isTexture) m[k].dispose(); m.dispose(); }
    } else for (const m of olds) {
      m.envMapIntensity = 0.85;
      if (m.vertexColors === false && o.geometry.attributes.color) m.vertexColors = true;
      disposables.push(m);
      for (const k of Object.keys(m)) if (m[k]?.isTexture) disposables.push(m[k]);
    }
  });
  // centre + frame
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  model.position.sub(center);
  const pivot = new THREE.Group();
  pivot.add(model);
  scene.add(pivot);
  // soft contact shadow under the aircraft
  const sh = document.createElement("canvas"); sh.width = sh.height = 128;
  const sg = sh.getContext("2d"), grd = sg.createRadialGradient(64, 64, 4, 64, 64, 64);
  grd.addColorStop(0, "rgba(0,0,0,0.42)"); grd.addColorStop(1, "rgba(0,0,0,0)");
  sg.fillStyle = grd; sg.fillRect(0, 0, 128, 128);
  const shTex = new THREE.CanvasTexture(sh);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(size.x * 1.1, size.z * 1.1), new THREE.MeshBasicMaterial({ map: shTex, transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -size.y / 2 - 0.02;
  pivot.add(shadow);
  disposables.push(shadow.geometry, shadow.material, shTex);
  const mixer = gltf.animations?.length ? new THREE.AnimationMixer(model) : null;
  if (mixer) for (const clip of gltf.animations) mixer.clipAction(clip).play();

  const radius = Math.max(size.x, size.z, size.y) * 0.62;
  const camera = new THREE.PerspectiveCamera(26, 1, radius * 0.05, radius * 40);
  let yaw = -2.2, pitch = 0.24, dragging = false, lastX = 0, lastY = 0, idleUntil = 0;
  const place = () => {
    // fill the hero: frame by the visible extent at this yaw (wide heroes crop less vertically)
    const d = radius / Math.tan((camera.fov * Math.PI) / 360) * (camera.aspect > 1.6 ? 0.66 : 0.9);
    camera.position.set(Math.sin(yaw) * Math.cos(pitch) * d, Math.sin(pitch) * d, Math.cos(yaw) * Math.cos(pitch) * d);
    camera.lookAt(0, 0, 0);
  };
  const resize = () => {
    const w = Math.max(1, el.clientWidth), h = Math.max(1, el.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // keep the whole aircraft in view on wide, short heroes
    camera.fov = w / h > 1.6 ? 22 : 28;
    camera.updateProjectionMatrix();
  };
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
  ro?.observe(el);
  const down = e => { dragging = true; lastX = e.clientX; lastY = e.clientY; canvas.setPointerCapture?.(e.pointerId); canvas.style.cursor = "grabbing"; };
  const move = e => {
    if (!dragging) return;
    yaw -= (e.clientX - lastX) * 0.012;
    pitch = Math.min(1.2, Math.max(-0.35, pitch + (e.clientY - lastY) * 0.008));
    lastX = e.clientX; lastY = e.clientY;
    idleUntil = performance.now() + 2500;
  };
  const up = () => { dragging = false; canvas.style.cursor = "grab"; idleUntil = performance.now() + 2500; };
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
  el.appendChild(canvas);
  resize();

  let raf = 0, last = performance.now(), dead = false;
  const loop = now => {
    if (dead) return;
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!canvas.isConnected || !canvas.offsetParent || document.hidden) return;
    if (!dragging && now > idleUntil) yaw += dt * 0.32;
    mixer?.update(dt);
    place();
    renderer.render(scene, camera);
  };
  raf = requestAnimationFrame(loop);

  return {
    canvas,
    key: `${info.al || ""}|${info.type || ""}|${info.category || ""}`,
    dispose() {
      if (dead) return;
      dead = true;
      cancelAnimationFrame(raf);
      ro?.disconnect();
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
      mixer?.stopAllAction();
      for (const d of disposables) d.dispose?.();
      map?.dispose();
      env.dispose(); pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
