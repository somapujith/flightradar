import * as THREE from "three";

/** A self-contained, asset-free aircraft for the preflight screen. */
export function mountStartupAircraft(container) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
  const geometries = new Set(), materials = new Set();
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const hover = window.matchMedia("(hover: hover) and (pointer: fine)");
  let renderer, observer, raf = 0, disposed = false, departing = false;
  let heading = 0, bank = 0, pitch = 0, last = 0;
  let targetHeading = -0.13, targetBank = 0, targetPitch = 0;
  let cruiseHeading = targetHeading;
  const scene = new THREE.Scene();
  const plane = new THREE.Group();
  scene.add(plane);
  const camera = new THREE.OrthographicCamera(-5.1, 5.1, 3.8, -3.8, 0.1, 80);
  camera.position.set(9, 8, 12);
  camera.lookAt(0, 0.05, 0);
  const material = options => {
    const m = new THREE.MeshPhysicalMaterial(options);
    materials.add(m);
    return m;
  };
  const pearl = material({ color: 0xe7eef4, metalness: 0.22, roughness: 0.28, clearcoat: 0.7 });
  const wing = material({ color: 0xc6d3de, metalness: 0.3, roughness: 0.34 });
  const cyan = material({ color: 0x39bfd9, metalness: 0.25, roughness: 0.3, clearcoat: 0.6 });
  const glass = material({ color: 0x132d40, metalness: 0.45, roughness: 0.18, clearcoat: 1 });
  const titanium = material({ color: 0x9faebd, metalness: 0.75, roughness: 0.27 });
  const dark = material({ color: 0x101c29, metalness: 0.2, roughness: 0.65 });
  const mesh = (geometry, mat, parent = plane) => {
    geometries.add(geometry);
    const object = new THREE.Mesh(geometry, mat);
    parent.add(object);
    return object;
  };
  const lathe = (points, mat, parent = plane) => {
    const object = mesh(new THREE.LatheGeometry(points.map(([radius, z]) => new THREE.Vector2(radius, z)), 48), mat, parent);
    object.rotation.x = Math.PI / 2;
    return object;
  };
  // Flat shapes are drawn in the wing's X/Z plane, then given a soft, physical edge.
  const aerofoil = (points, mat, parent = plane, thickness = 0.045) => {
    const shape = new THREE.Shape();
    points.forEach(([x, z], i) => i ? shape.lineTo(x, z) : shape.moveTo(x, z));
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: thickness, bevelEnabled: true, bevelSize: 0.025, bevelThickness: 0.02, bevelSegments: 2, steps: 1,
    });
    const object = mesh(geometry, mat, parent);
    object.rotation.x = Math.PI / 2;
    return object;
  };

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    observer?.disconnect();
    container.removeEventListener("pointermove", move);
    container.removeEventListener("pointerleave", leave);
    container.removeEventListener("click", turn);
    document.removeEventListener("visibilitychange", visibility);
    motion.removeEventListener("change", motionChange);
    for (const geometry of geometries) geometry.dispose();
    for (const mat of materials) mat.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
    canvas.remove();
    container.classList.remove("has-aircraft");
  }

  function render(now = performance.now()) {
    raf = 0;
    if (disposed || document.hidden) return;
    if (!container.isConnected) { dispose(); return; }
    const dt = Math.min(0.06, Math.max(0, (now - (last || now)) / 1000));
    last = now;
    const ease = motion.matches ? 1 : 1 - Math.exp(-dt * 7);
    heading += (targetHeading - heading) * ease;
    bank += (targetBank - bank) * ease;
    pitch += (targetPitch - pitch) * ease;
    plane.rotation.set(pitch, heading, bank);
    plane.position.y = motion.matches || departing ? 0 : Math.sin(now * 0.0014) * 0.065;
    renderer.render(scene, camera);
    container.classList.add("has-aircraft");
    if (!motion.matches) raf = requestAnimationFrame(render);
  }

  function requestRender() {
    if (!disposed && !document.hidden && !raf) raf = requestAnimationFrame(render);
  }

  function resize() {
    const width = Math.max(1, container.clientWidth || 320);
    const height = Math.max(1, container.clientHeight || 240);
    renderer.setSize(width, height, false);
    const aspect = width / height;
    const halfHeight = Math.max(3.55, 4.8 / aspect);
    camera.left = -halfHeight * aspect;
    camera.right = halfHeight * aspect;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
    requestRender();
  }

  function move(event) {
    if (departing || !hover.matches || motion.matches) return;
    const bounds = container.getBoundingClientRect();
    targetBank = -((event.clientX - bounds.left) / Math.max(1, bounds.width) - 0.5) * 0.2;
    targetPitch = ((event.clientY - bounds.top) / Math.max(1, bounds.height) - 0.5) * 0.13;
    requestRender();
  }

  function leave() { if (departing) return; targetBank = targetPitch = 0; requestRender(); }
  function turn() { if (departing) return; targetHeading += Math.PI / 3; requestRender(); }
  function depart() {
    if (disposed || departing) return;
    departing = true;
    cruiseHeading = targetHeading;
    if (!motion.matches) {
      targetHeading += 0.12;
      targetBank = -0.17;
      targetPitch = -0.055;
    }
    requestRender();
  }
  function cancelDeparture() {
    if (disposed || !departing) return;
    departing = false;
    targetHeading = cruiseHeading;
    targetBank = targetPitch = 0;
    requestRender();
  }
  function visibility() {
    cancelAnimationFrame(raf); raf = 0; last = 0;
    if (!document.hidden) requestRender();
  }
  function motionChange() {
    cancelAnimationFrame(raf); raf = 0; last = 0;
    if (motion.matches) {
      bank = pitch = targetBank = targetPitch = 0;
      if (departing) heading = targetHeading = cruiseHeading;
    }
    requestRender();
  }

  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.setClearColor(0x000000, 0);
    scene.add(new THREE.HemisphereLight(0xeaf4ff, 0x1a2737, 2.5));
    const key = new THREE.DirectionalLight(0xfff7ea, 3.7);
    key.position.set(-4, 8, 7); scene.add(key);
    const fill = new THREE.DirectionalLight(0x9adfff, 2);
    fill.position.set(7, 3, -5); scene.add(fill);

    lathe([[0, -3.35], [0.12, -3.18], [0.26, -2.65], [0.38, -1.9], [0.44, -0.8], [0.45, 1.65], [0.42, 2.2], [0.34, 2.78], [0.22, 3.22], [0.08, 3.48], [0, 3.53]], pearl);

    for (const side of [-1, 1]) {
      const assembly = new THREE.Group(); assembly.scale.x = side; plane.add(assembly);
      const mainWing = aerofoil([[0.31, 0.83], [3.45, -1.45], [3.53, -1.89], [2.98, -1.86], [0.31, -0.77]], wing, assembly);
      mainWing.position.y = -0.1;
      const tip = mesh(new THREE.BoxGeometry(0.045, 0.42, 0.29), cyan, assembly);
      tip.position.set(3.46, 0.08, -1.67); tip.rotation.z = -0.24; tip.rotation.y = -0.13;
      const tail = aerofoil([[0.15, -2.04], [1.45, -2.8], [1.52, -3.08], [0.14, -2.81]], wing, assembly);
      tail.position.y = 0.18;

      const engine = new THREE.Group(); engine.position.set(1.18, -0.49, -0.01); assembly.add(engine);
      lathe([[0.17, -0.62], [0.25, -0.36], [0.3, 0.25], [0.29, 0.48], [0.25, 0.54]], pearl, engine);
      const intake = mesh(new THREE.CircleGeometry(0.249, 32), dark, engine); intake.position.z = 0.535;
      const lip = mesh(new THREE.TorusGeometry(0.263, 0.025, 8, 40), titanium, engine); lip.position.z = 0.52;
      const spinner = mesh(new THREE.ConeGeometry(0.075, 0.17, 20), titanium, engine);
      spinner.rotation.x = Math.PI / 2; spinner.position.z = 0.58;
      for (let i = 0; i < 11; i++) {
        const angle = i / 11 * Math.PI * 2;
        const blade = mesh(new THREE.BoxGeometry(0.025, 0.16, 0.012), titanium, engine);
        blade.position.set(Math.sin(angle) * 0.15, Math.cos(angle) * 0.15, 0.545);
        blade.rotation.z = -angle + 0.28;
      }
      const pylon = mesh(new THREE.BoxGeometry(0.1, 0.32, 0.5), wing, assembly);
      pylon.position.set(1.18, -0.26, -0.15);
      for (let i = 0; i < 17; i++) {
        const window = mesh(new THREE.SphereGeometry(1, 8, 6), glass, assembly);
        window.position.set(0.442, 0.12, 1.94 - i * 0.225);
        window.scale.set(0.018, 0.055, 0.064);
      }
    }

    // The fin uses the same beveled construction, rotated into the centre plane.
    const fin = aerofoil([[2.03, 0.2], [2.72, 1.65], [3.12, 1.67], [3.05, 0.14]], cyan);
    fin.rotation.set(0, Math.PI / 2, 0); fin.position.x = -0.025;

    const cockpitGeometry = new THREE.BufferGeometry();
    cockpitGeometry.setAttribute("position", new THREE.Float32BufferAttribute([
      -0.25, 0.285, 2.92, 0.25, 0.285, 2.92, 0.31, 0.35, 2.55,
      -0.25, 0.285, 2.92, 0.31, 0.35, 2.55, -0.31, 0.35, 2.55,
    ], 3));
    cockpitGeometry.computeVertexNormals();
    glass.side = THREE.DoubleSide;
    mesh(cockpitGeometry, glass);
    const divider = mesh(new THREE.BoxGeometry(0.025, 0.013, 0.39), pearl);
    divider.position.set(0, 0.325, 2.735); divider.rotation.x = 0.17;

    heading = targetHeading;
    container.appendChild(canvas);
    container.addEventListener("pointermove", move);
    container.addEventListener("pointerleave", leave);
    container.addEventListener("click", turn);
    document.addEventListener("visibilitychange", visibility);
    motion.addEventListener("change", motionChange);
    observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    // A synchronous first draw lets the caller retain its fallback on GPU failure.
    cancelAnimationFrame(raf); raf = 0;
    render();
    dispose.depart = depart;
    dispose.cancelDeparture = cancelDeparture;
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
