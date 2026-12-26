// Landing-page hero: an open book whose pages turn on their own, lit like a
// reading lamp, with dust drifting up through the light.
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.min.js';

function pageTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 680;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 512, 0);
  grad.addColorStop(0, '#d9c9a6');
  grad.addColorStop(0.08, '#f1e5c9');
  grad.addColorStop(1, '#f6ecd5');
  g.fillStyle = grad;
  g.fillRect(0, 0, 512, 680);
  g.fillStyle = 'rgba(70, 52, 30, 0.32)';
  let y = 70;
  let seed = 7;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  while (y < 620) {
    const paragraphEnd = rnd() < 0.14;
    const w = paragraphEnd ? 120 + rnd() * 180 : 360 + rnd() * 30;
    g.fillRect(70, y, w, 7);
    y += paragraphEnd ? 34 : 20;
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function glowSprite() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  r.addColorStop(0, 'rgba(255,220,160,1)');
  r.addColorStop(0.35, 'rgba(255,190,110,0.45)');
  r.addColorStop(1, 'rgba(255,170,80,0)');
  g.fillStyle = r;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

const W = 1.55; // page width (spine -> edge)
const H = 2.1; // page height
const SEG = 28;
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// Angle of the page surface at fraction u from the spine, for a page resting on the right.
const restRight = (u, lift) => lift * Math.pow(1 - u, 3);

function shapePage(geo, s, lift, lag) {
  // s: 0 = resting right, 1 = resting left. lag curls the free edge backwards mid-flip.
  const pos = geo.attributes.position;
  const cols = SEG + 1;
  const du = 1 / SEG;
  const xs = new Float32Array(cols);
  const ys = new Float32Array(cols);
  let x = 0;
  let y = 0;
  for (let i = 0; i < cols; i++) {
    xs[i] = x;
    ys[i] = y;
    const u = i * du;
    const right = restRight(u, lift);
    const left = Math.PI - right;
    const a = right + (left - right) * s - lag * Math.sin(Math.PI * s) * Math.pow(u, 1.4);
    x += Math.cos(a) * du * W;
    y += Math.sin(a) * du * W;
  }
  for (let v = 0; v < pos.count; v++) {
    const i = v % cols;
    pos.setX(v, xs[i]);
    pos.setY(v, ys[i]);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
}

function makePageGeometry() {
  const geo = new THREE.PlaneGeometry(W, H, SEG, 1);
  // Plane lies in XY; we only need its z (height) coordinate and uv, x/y are rewritten in shapePage.
  const pos = geo.attributes.position;
  for (let v = 0; v < pos.count; v++) {
    const z = pos.getY(v);
    pos.setZ(v, z);
  }
  return geo;
}

function init(canvas) {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch {
    canvas.remove();
    return;
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
  camera.position.set(0, 5.3, 6.3);
  // Aim below and right of the book so it sits in the upper left, clear of the chat bubbles.
  camera.lookAt(0.15, -0.45, 0.9);

  scene.add(new THREE.AmbientLight(0xffe6c4, 0.35));
  const lamp = new THREE.PointLight(0xffc27a, 34, 12, 1.6);
  lamp.position.set(1.4, 3.2, 1.6);
  scene.add(lamp);
  const rim = new THREE.DirectionalLight(0x93b8a8, 0.5);
  rim.position.set(-4, 2, -3);
  scene.add(rim);

  const book = new THREE.Group();
  book.rotation.y = -0.35;
  scene.add(book);

  // Covers
  const coverMat = new THREE.MeshStandardMaterial({ color: 0x5c2a1f, roughness: 0.75, metalness: 0.05 });
  for (const side of [1, -1]) {
    const cover = new THREE.Mesh(new THREE.BoxGeometry(W + 0.12, 0.05, H + 0.16), coverMat);
    cover.position.set((side * (W + 0.12)) / 2, -0.06, 0);
    cover.rotation.z = side * 0.04;
    book.add(cover);
  }
  const spine = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, H + 0.16, 16, 1, false, Math.PI, Math.PI), coverMat);
  spine.rotation.x = Math.PI / 2;
  spine.position.y = -0.04;
  book.add(spine);

  // Page stacks
  const tex = pageTexture();
  const pageMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.92, side: THREE.DoubleSide });
  const STACK = 5;
  for (let k = 0; k < STACK; k++) {
    for (const s of [0, 1]) {
      const geo = makePageGeometry();
      shapePage(geo, s, 0.5 - k * 0.07, 0);
      const m = new THREE.Mesh(geo, pageMat);
      m.position.y = -k * 0.012;
      book.add(m);
    }
  }
  const flipGeo = makePageGeometry();
  const flipper = new THREE.Mesh(flipGeo, pageMat);
  flipper.position.y = 0.004;
  book.add(flipper);
  shapePage(flipGeo, reduce ? 0.42 : 0, 0.5, 0.9);

  // Dust motes
  const N = 160;
  const dust = new Float32Array(N * 3);
  const speed = new Float32Array(N);
  const resetMote = (i, anywhere) => {
    dust[i * 3] = (Math.random() - 0.5) * 4;
    dust[i * 3 + 1] = anywhere ? Math.random() * 3 : -0.1;
    dust[i * 3 + 2] = (Math.random() - 0.5) * 3;
    speed[i] = 0.08 + Math.random() * 0.22;
  };
  for (let i = 0; i < N; i++) resetMote(i, true);
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dust, 3));
  const motes = new THREE.Points(
    dustGeo,
    new THREE.PointsMaterial({ size: 0.07, map: glowSprite(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.8 })
  );
  scene.add(motes);

  // Pointer parallax
  let targetX = 0;
  let targetY = 0;
  addEventListener('pointermove', (e) => {
    targetX = (e.clientX / innerWidth - 0.5) * 0.5;
    targetY = (e.clientY / innerHeight - 0.5) * 0.25;
  });

  function resize() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  if (reduce) {
    renderer.render(scene, camera);
    return;
  }

  let visible = true;
  new IntersectionObserver(([e]) => (visible = e.isIntersecting)).observe(canvas);

  let last = performance.now();
  let elapsed = 0;
  const FLIP = 1.9;
  const PAUSE = 1.6;
  function frame() {
    requestAnimationFrame(frame);
    const now = performance.now();
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    if (!visible || document.hidden) return;
    elapsed += dt;
    const t = elapsed;

    const cycle = t % (FLIP + PAUSE);
    const s = cycle < FLIP ? ease(cycle / FLIP) : 0;
    shapePage(flipGeo, s, 0.5, 0.9);
    flipper.visible = cycle < FLIP;

    book.rotation.y += (-0.35 + targetX - book.rotation.y) * 0.04;
    book.rotation.x += (targetY * 0.6 - book.rotation.x) * 0.04;
    book.position.y = Math.sin(t * 0.8) * 0.04;
    lamp.intensity = 34 + Math.sin(t * 7.3) * 0.8 + Math.sin(t * 2.1) * 1.2;

    for (let i = 0; i < N; i++) {
      dust[i * 3 + 1] += speed[i] * dt;
      dust[i * 3] += Math.sin(t * 0.6 + i) * 0.0015;
      if (dust[i * 3 + 1] > 3) resetMote(i, false);
    }
    dustGeo.attributes.position.needsUpdate = true;

    renderer.render(scene, camera);
  }
  frame();
}

const heroCanvas = document.getElementById('book-canvas');
if (heroCanvas) init(heroCanvas);
