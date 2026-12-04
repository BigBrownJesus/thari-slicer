// Thari Slicer 1A: interface, 3D view and digital twin.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DEFAULTS } from './core.js';
import { createHandler } from './handler.js';

/* global __WORKER__, __REPO__, __HOSTED__, __HOST_KEY__, __EXAMPLES_URL__ */
{
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '–' : Number(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d }));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ------------------------------------------------------------ state
const P = { ...DEFAULTS };
const M = { pivot: 60, speed: 25, fil: 1.75 };
const S = {
  tab: 'prepare', info: null, examples: [], exampleKey: null, mask: null, metrics: null, sliced: false,
  stale: true, busy: false, autoSlice: true, firstSlice: true, layerSel: 0, nLayers: 0,
  showStress: true, showGhost: true, showStl: true, stlCheck: null, sliceMs: null,
  mode: 'thari', both: null,
};
const sets = {};          // slice results: sets.thari, sets.flat (flat 3-axis reference)

// ------------------------------------------------------------ worker
let worker = null, usingLocal = false, exBin = null;
const b64 = document.getElementById('vms-examples').textContent.trim();
const initMsg = () => (exBin ? { cmd: 'init', bin: exBin } : { cmd: 'init', b64 });
function localWorker() {
  usingLocal = true;
  const handle = createHandler((m) => setTimeout(() => onMsg(m), 0));
  return { postMessage: (d) => setTimeout(() => handle(d), 0) };
}
function startWorker() {
  try {
    const url = URL.createObjectURL(new Blob([__WORKER__], { type: 'text/javascript' }));
    const w = new Worker(url);
    w.onmessage = (e) => onMsg(e.data);
    w.onerror = (e) => {
      e.preventDefault();
      if (!S.examples.length && !usingLocal) { worker = localWorker(); worker.postMessage(initMsg()); }
    };
    return w;
  } catch (err) {
    return localWorker();
  }
}

// ------------------------------------------------------------ three
const canvas = $('#gl');
let renderer = null;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
} catch (err) {
  renderer = null;
  document.getElementById('nogl').hidden = false;
}
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 0.5, 20000);
camera.up.set(0, 0, 1);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x1c1f24, 1.15));
const sun = new THREE.DirectionalLight(0xffffff, 1.7);
sun.position.set(180, -260, 380);
scene.add(sun);
const rim = new THREE.DirectionalLight(0x8fb6ff, 0.55);
rim.position.set(-260, 220, 140);
scene.add(rim);

const world = new THREE.Group();
const bed = new THREE.Group();
const machine = new THREE.Group();
world.add(bed, machine);
scene.add(world);

const lin = (hex) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
const srgbLin = (r, g, b) => { const c = new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace); return [c.r, c.g, c.b]; };
function ramp(stops, t) {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, a] = stops[i - 1], [t1, b] = stops[i];
      const u = (t - t0) / (t1 - t0 || 1);
      const ca = new THREE.Color(a), cb = new THREE.Color(b);
      const sa = ca.getRGB(new THREE.Color(), THREE.SRGBColorSpace), sb = cb.getRGB(new THREE.Color(), THREE.SRGBColorSpace);
      return srgbLin(sa.r + (sb.r - sa.r) * u, sa.g + (sb.g - sa.g) * u, sa.b + (sb.b - sa.b) * u);
    }
  }
  return lin(stops[stops.length - 1][1]);
}
const STRESS_RAMP = [[0, 0x2b3240], [0.35, 0x1f5fc4], [0.7, 0x4fa8ff], [1, 0xeaf5ff]];
const LAYER_RAMP = [[0, 0x163a8c], [0.5, 0x2f7cf6], [1, 0xa8d5ff]];
const C_STL = 0xffb347;
const C_TEN = lin(0xff7a59), C_COM = lin(0x2ec4b6), C_OFF = lin(0x5b616b), C_UNL = lin(0x6b7380);
// bead angle to the load: 0 deg along the load, 45 deg, 90 deg across it
const ANGLE_RAMP = [[0, 0x2f7cf6], [0.22, 0x4fb0ff], [0.5, 0xf2b33d], [1, 0xff4d4d]];
const ANGLE_LUT = Array.from({ length: 91 }, (_, a) => ramp(ANGLE_RAMP, a / 90));

const obj = {};          // scene objects by name
const data = {};         // data from the worker
function dispose(o) {
  if (!o) return;
  o.parent && o.parent.remove(o);
  o.traverse((c) => { if (c.geometry) c.geometry.dispose(); if (c.material) c.material.dispose(); });
}

// ------------------------------------------------------------ build: plate and part
function buildPlate(info) {
  dispose(obj.plate);
  const { lo, hi } = info;
  const cx = (lo[0] + hi[0]) / 2, cy = (lo[1] + hi[1]) / 2;
  const W = Math.max(220, 1.7 * Math.max(hi[0] - lo[0], hi[1] - lo[1]));
  const g = new THREE.Group();
  const plate = new THREE.Mesh(new THREE.BoxGeometry(W, W, 4),
    new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.85, metalness: 0.1 }));
  plate.position.set(cx, cy, lo[2] - 2.05);
  g.add(plate);
  const grid = new THREE.GridHelper(W, Math.round(W / 10), 0x3a3e46, 0x2d3036);
  grid.rotation.x = Math.PI / 2;
  grid.position.set(cx, cy, lo[2] - 0.02);
  grid.material.transparent = true; grid.material.opacity = 0.9;
  g.add(grid);
  const edge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(W, W)),
    new THREE.LineBasicMaterial({ color: 0x2f7cf6, transparent: true, opacity: 0.5 }));
  edge.position.set(cx, cy, lo[2] - 0.01);
  g.add(edge);
  obj.plate = g;
  bed.add(g);
  data.plate = { cx, cy, W, z0: lo[2] };
}

function buildSkin(skin) {
  dispose(obj.skin); dispose(obj.ghost);
  data.skin = skin;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(skin.pos, 3));
  g.setIndex(new THREE.BufferAttribute(skin.tri, 1));
  const creased = toCreasedNormals(g, (35 * Math.PI) / 180);
  creased.setAttribute('color', new THREE.BufferAttribute(new Float32Array(skin.tri.length * 3), 3));
  g.dispose();
  obj.skin = new THREE.Mesh(creased, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.05 }));
  obj.ghost = new THREE.Mesh(creased, new THREE.MeshBasicMaterial({ color: 0x9fb5d6, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide }));
  bed.add(obj.skin, obj.ghost);
  colourSkin();
}

function colourSkin() {
  if (!obj.skin || !data.nodeMag) return;
  const col = obj.skin.geometry.getAttribute('color');
  const tri = data.skin.tri, ref = S.mask ? S.mask.referenceMPa : 1;
  const plain = lin(0x8d99ab);
  for (let k = 0; k < tri.length; k++) {
    const c = S.showStress ? ramp(STRESS_RAMP, data.nodeMag[tri[k]] / (ref * 1.25)) : plain;
    col.array[k * 3] = c[0]; col.array[k * 3 + 1] = c[1]; col.array[k * 3 + 2] = c[2];
  }
  col.needsUpdate = true;
}

// ------------------------------------------------------------ STL reference
function parseStl(buf) {
  const dv = new DataView(buf);
  if (buf.byteLength >= 84) {
    const n = dv.getUint32(80, true);
    if (84 + 50 * n === buf.byteLength) {
      const pos = new Float32Array(n * 9);
      for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) pos[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true);
      return pos;
    }
  }
  const text = new TextDecoder().decode(buf);
  const out = [];
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  let m;
  while ((m = re.exec(text))) out.push(+m[1], +m[2], +m[3]);
  if (!out.length || out.length % 9) throw new Error('Not a readable STL file');
  return Float32Array.from(out);
}
function buildStl() {
  dispose(obj.stl);
  if (!data.stl) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(data.stl.pos, 3));
  const grp = new THREE.Group();
  grp.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: C_STL, transparent: true, opacity: 0.14, depthWrite: false, side: THREE.DoubleSide })));
  grp.add(new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), new THREE.LineBasicMaterial({ color: C_STL })));
  obj.stl = grp;
  bed.add(grp);
}
function stlCheck() {
  if (!data.stl || !S.info) { S.stlCheck = null; return; }
  const p = data.stl.pos, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { if (p[i + k] < lo[k]) lo[k] = p[i + k]; if (p[i + k] > hi[k]) hi[k] = p[i + k]; }
  let dc = 0, ds = 0;
  for (let k = 0; k < 3; k++) {
    dc += (((lo[k] + hi[k]) - (S.info.lo[k] + S.info.hi[k])) / 2) ** 2;
    ds = Math.max(ds, Math.abs((hi[k] - lo[k]) - (S.info.hi[k] - S.info.lo[k])));
  }
  dc = Math.sqrt(dc);
  S.stlCheck = { name: data.stl.name, tris: p.length / 9, offset: dc, sizeDiff: ds, ok: dc <= 0.5 && ds <= 0.5 };
}
async function loadStl(file) {
  try {
    const pos = parseStl(await file.arrayBuffer());
    data.stl = { pos, name: file.name };
    S.showStl = true;
    buildStl(); stlCheck(); applyVisibility(); renderToggles(); renderStats(); renderLegend();
    if (!S.info) toast('STL loaded. Now open the .frd: the STL has no stress data.');
    else if (S.stlCheck && !S.stlCheck.ok) toast('The STL does not line up with the FEA mesh: see the Prepare card', true);
  } catch (err) { toast(`${file.name}: ${err.message}`, true); }
}

function buildGlyphs(gl) {
  dispose(obj.glyphs);
  const n = gl.cls.length, half = 0.42 * gl.voxel;
  const pos = new Float32Array(n * 6), col = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      pos[i * 6 + k] = gl.pos[i * 3 + k] - half * gl.dir[i * 3 + k];
      pos[i * 6 + 3 + k] = gl.pos[i * 3 + k] + half * gl.dir[i * 3 + k];
    }
    const c = gl.cls[i] === 1 ? C_TEN : gl.cls[i] === 2 ? C_COM : C_OFF;
    col.set(c, i * 6); col.set(c, i * 6 + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  obj.glyphs = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
  bed.add(obj.glyphs);
}

// ------------------------------------------------------------ build: layers and paths
function buildLayers(L) {
  dispose(obj.layers); dispose(obj.layerHi);
  data.layers = L;
  const nL = L.levels.length;
  const nv = L.pos.length / 3;
  const col = new Float32Array(nv * 3);
  for (let k = 0; k < nL; k++) {
    const c = ramp(LAYER_RAMP, nL > 1 ? k / (nL - 1) : 0);
    for (let v = L.vStart[k]; v < L.vStart[k + 1]; v++) col.set(c, v * 3);
  }
  const g = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(L.pos, 3);
  g.setAttribute('position', posAttr);
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(new THREE.BufferAttribute(L.tri, 1));
  g.computeVertexNormals();
  obj.layers = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.55, metalness: 0.05, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 }));
  const h = new THREE.BufferGeometry();
  h.setAttribute('position', posAttr);
  h.setAttribute('normal', g.getAttribute('normal'));
  h.setIndex(new THREE.BufferAttribute(L.tri, 1));
  obj.layerHi = new THREE.Mesh(h, new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x2f7cf6, emissiveIntensity: 0.45, side: THREE.DoubleSide, roughness: 0.4 }));
  bed.add(obj.layers, obj.layerHi);
}

// layer lines on the part skin, every few layers, from per-corner layer-field values
function buildSkinLines(skinG, levels, mTurn) {
  dispose(obj.skinLines);
  const sk = data.skin, tri = sk.tri, X = sk.pos;
  const step = levels.length > 1 ? levels[1] - levels[0] : 1;
  const want = Math.max(1, Math.round(2 / step));
  let N = want;
  if (mTurn) N = [want, 5, 4, 6, 3, 8, 2, 10, 1].find((k) => Math.abs(mTurn) % k === 0);
  const nf = tri.length / 3;
  const segs = [], cols = [], lvlStart = [];
  const c0 = levels[0];
  for (let k = 0; k < levels.length; k += N) {
    lvlStart.push([k, segs.length / 6]);
    const c = levels[k];
    const col = ramp(LAYER_RAMP, levels.length > 1 ? k / (levels.length - 1) : 0).map((v) => v * 0.35);
    for (let f = 0; f < nf; f++) {
      const g0 = skinG[f * 3], g1 = skinG[f * 3 + 1], g2 = skinG[f * 3 + 2];
      const s0 = g0 > c, s1 = g1 > c, s2 = g2 > c;
      const ns = s0 + s1 + s2;
      if (ns === 0 || ns === 3) continue;
      let a, b, d;
      if (s0 !== s1 && s0 !== s2) { a = 0; b = 1; d = 2; } else if (s1 !== s0 && s1 !== s2) { a = 1; b = 2; d = 0; } else { a = 2; b = 0; d = 1; }
      const ga = skinG[f * 3 + a];
      for (const o of [b, d]) {
        const go = skinG[f * 3 + o], t = (c - ga) / (go - ga || 1e-15);
        const ia = tri[f * 3 + a], io = tri[f * 3 + o];
        segs.push(X[ia * 3] + t * (X[io * 3] - X[ia * 3]), X[ia * 3 + 1] + t * (X[io * 3 + 1] - X[ia * 3 + 1]), X[ia * 3 + 2] + t * (X[io * 3 + 2] - X[ia * 3 + 2]));
        cols.push(col[0], col[1], col[2]);
      }
    }
  }
  lvlStart.push([levels.length, segs.length / 6]);
  void c0;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(segs), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cols), 3));
  obj.skinLines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
  data.skinLvl = lvlStart;
  bed.add(obj.skinLines);
}

function buildPaths(Pth) {
  dispose(obj.paths); dispose(obj.pathHi); dispose(obj.twinPaths);
  data.paths = Pth;
  const nPath = Pth.pathLayer.length;
  const segStart = new Int32Array(nPath + 1);
  for (let j = 0; j < nPath; j++) segStart[j + 1] = segStart[j] + Math.max(0, Pth.pathStart[j + 1] - Pth.pathStart[j] - 1);
  const nSeg = segStart[nPath];
  const pos = new Float32Array(nSeg * 6), col = new Float32Array(nSeg * 6);
  let s = 0;
  for (let j = 0; j < nPath; j++) {
    for (let i = Pth.pathStart[j]; i < Pth.pathStart[j + 1] - 1; i++, s++) {
      pos.set(Pth.pts.subarray(i * 3, i * 3 + 6), s * 6);
      const a = Pth.angle[i + 1], c = a === 255 ? C_UNL : ANGLE_LUT[Math.min(90, a)];
      col.set(c, s * 6); col.set(c, s * 6 + 3);
    }
  }
  const pa = new THREE.BufferAttribute(pos, 3), ca = new THREE.BufferAttribute(col, 3);
  const mk = (mat) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', pa); g.setAttribute('color', ca); return new THREE.LineSegments(g, mat); };
  obj.paths = mk(new THREE.LineBasicMaterial({ vertexColors: true }));
  obj.pathHi = mk(new THREE.LineBasicMaterial({ color: 0xffffff }));
  obj.twinPaths = mk(new THREE.LineBasicMaterial({ vertexColors: true }));
  bed.add(obj.paths, obj.pathHi, obj.twinPaths);
  // layer -> path ranges (paths are in layer order)
  const nL = S.nLayers;
  const layerPathStart = new Int32Array(nL + 1);
  let j = 0;
  for (let k = 0; k <= nL; k++) { while (j < nPath && Pth.pathLayer[j] < k) j++; layerPathStart[k] = j; }
  // per point: path index, segment count before it, cumulative bead length
  const nPt = Pth.pts.length / 3;
  const ptPath = new Int32Array(nPt), cum = new Float64Array(nPt);
  for (let jj = 0; jj < nPath; jj++) {
    for (let i = Pth.pathStart[jj]; i < Pth.pathStart[jj + 1]; i++) {
      ptPath[i] = jj;
      if (i === Pth.pathStart[jj]) { cum[i] = i ? cum[i - 1] : 0; continue; }
      cum[i] = cum[i - 1] + Math.hypot(Pth.pts[i * 3] - Pth.pts[i * 3 - 3], Pth.pts[i * 3 + 1] - Pth.pts[i * 3 - 2], Pth.pts[i * 3 + 2] - Pth.pts[i * 3 - 1]);
    }
  }
  Object.assign(data, { segStart, layerPathStart, ptPath, cum, totalLen: nPt ? cum[nPt - 1] : 0 });
  computeAxes();
}

// head axes per waypoint: B tilt from vertical, C azimuth (unwrapped), in degrees
function computeAxes() {
  const Pth = data.paths;
  const n = Pth.pts.length / 3;
  const B = new Float32Array(n), Cc = new Float32Array(n);
  let prevC = 0;
  for (let i = 0; i < n; i++) {
    const nx = Pth.nrm[i * 3], ny = Pth.nrm[i * 3 + 1], nz = Pth.nrm[i * 3 + 2];
    const b = (Math.acos(Math.max(-1, Math.min(1, nz))) * 180) / Math.PI;
    let c = prevC;
    if (b > 0.5) {
      c = (Math.atan2(ny, nx) * 180) / Math.PI;
      c += 360 * Math.round((prevC - c) / 360);
    }
    B[i] = b; Cc[i] = c; prevC = c;
  }
  data.B = B; data.C = Cc;
}

function setLayer(k) {
  if (!S.sliced) return;
  k = Math.max(0, Math.min(S.nLayers - 1, k | 0));
  S.layerSel = k;
  $('#layer-range').value = k;
  $('#layer-top').textContent = k + 1;
  const L = data.layers;
  obj.layers.geometry.setDrawRange(0, L.tStart[k] * 3);
  obj.layerHi.geometry.setDrawRange(L.tStart[k] * 3, (L.tStart[k + 1] - L.tStart[k]) * 3);
  if (obj.skinLines) {
    let cnt = 0;
    for (const [lk, si] of data.skinLvl) { if (lk > k) break; cnt = si; }
    const next = data.skinLvl.find(([lk]) => lk > k);
    obj.skinLines.geometry.setDrawRange(0, (next ? next[1] : cnt) * 2);
  }
  const s0 = data.segStart[data.layerPathStart[k]], s1 = data.segStart[data.layerPathStart[k + 1]];
  obj.paths.geometry.setDrawRange(0, s0 * 2);
  obj.pathHi.geometry.setDrawRange(s0 * 2, (s1 - s0) * 2);
  if (S.tab === 'layers' || S.tab === 'toolpath') renderStats();
}

// ------------------------------------------------------------ machine (digital twin)
function buildMachine() {
  dispose(obj.machineParts);
  machine.clear();
  const { cx, cy, W, z0 } = data.plate;
  const L = M.pivot;
  const H = (S.info.hi[2] - z0) + L + 95;
  const frame = new THREE.MeshStandardMaterial({ color: 0x3a3e46, roughness: 0.45, metalness: 0.6 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x23262b, roughness: 0.7, metalness: 0.3 });
  const blue = new THREE.MeshStandardMaterial({ color: 0x2f7cf6, roughness: 0.35, metalness: 0.35 });
  const alu = new THREE.MeshStandardMaterial({ color: 0xaeb6c1, roughness: 0.35, metalness: 0.8 });
  const brass = new THREE.MeshStandardMaterial({ color: 0xd2a45a, roughness: 0.3, metalness: 0.9 });
  const box = (w, d, h, m) => new THREE.Mesh(new THREE.BoxGeometry(w, d, h), m);
  const cyl = (r1, r2, h, m, axis = 'z') => {
    const g = new THREE.CylinderGeometry(r1, r2, h, 32);
    if (axis === 'z') g.rotateX(Math.PI / 2);
    return new THREE.Mesh(g, m);
  };
  const parts = new THREE.Group();
  const half = W / 2 + 30;
  // base and Y rails under the moving bed
  const base = box(W + 80, W * 1.9, 14, dark); base.position.set(cx, cy, z0 - 30); parts.add(base);
  for (const sx of [-1, 1]) {
    const rail = box(12, W * 1.8, 10, frame); rail.position.set(cx + sx * W * 0.3, cy, z0 - 18); parts.add(rail);
    const up = box(24, 40, H + 40, frame); up.position.set(cx + sx * half, cy + 6, z0 - 20 + (H + 40) / 2); parts.add(up);
  }
  const top = box(2 * half + 24, 40, 24, frame); top.position.set(cx, cy + 6, z0 + H + 20); parts.add(top);
  machine.add(parts);
  // gantry beam (moves in Z), carriage (moves in X), head with C then B
  const gantry = new THREE.Group();
  const beam = box(2 * half, 22, 26, frame); beam.position.set(0, 18, 0); gantry.add(beam);
  machine.add(gantry);
  const carriage = new THREE.Group();
  const cBox = box(50, 26, 40, dark); cBox.position.set(0, 14, 0); carriage.add(cBox);
  machine.add(carriage);
  const headC = new THREE.Group();
  const housing = cyl(17, 17, 22, blue); housing.position.set(0, 0, 38); headC.add(housing);
  for (const sy of [-1, 1]) { const arm = box(8, 5, 34, blue); arm.position.set(0, sy * 15, 14); headC.add(arm); }
  const axle = cyl(4, 4, 34, alu, 'y'); headC.add(axle);
  const headB = new THREE.Group();
  const sink = cyl(10, 10, L * 0.42, alu); sink.position.set(0, 0, -L * 0.21); headB.add(sink);
  for (let i = 1; i < 6; i++) { const fin = cyl(12, 12, 1.2, alu); fin.position.set(0, 0, -L * 0.07 * i); headB.add(fin); }
  const throat = cyl(3, 3, L * 0.18, alu); throat.position.set(0, 0, -L * 0.51); headB.add(throat);
  const block = box(18, 16, 11, alu); block.position.set(0, 0, -L * 0.72); headB.add(block);
  const sock = box(19, 17, 6, blue); sock.position.set(0, 0, -L * 0.72 - 3); headB.add(sock);
  const nozzle = cyl(4.5, 0.6, L * 0.17, brass); nozzle.position.set(0, 0, -L * 0.915); headB.add(nozzle);
  const glow = new THREE.Mesh(new THREE.SphereGeometry(1.4, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffb347 }));
  glow.position.set(0, 0, -L); headB.add(glow);
  headC.add(headB);
  machine.add(headC);
  Object.assign(obj, { gantry, carriage, headC, headB, glow, machineParts: parts });
  data.machineH = H;
}

function poseAt(dist) {
  const Pth = data.paths, cum = data.cum, n = cum.length;
  if (!n) return null;
  dist = Math.max(0, Math.min(data.totalLen, dist));
  let lo = 0, hi = n - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= dist) lo = m; else hi = m - 1; }
  let i = lo, j = Math.min(n - 1, i + 1), u = 0;
  if (j !== i && data.ptPath[j] === data.ptPath[i] && cum[j] > cum[i]) u = (dist - cum[i]) / (cum[j] - cum[i]);
  else j = i;
  const lerp = (a, k) => a[i * 3 + k] + (a[j * 3 + k] - a[i * 3 + k]) * u;
  const p = [lerp(Pth.pts, 0), lerp(Pth.pts, 1), lerp(Pth.pts, 2)];
  let nv = [lerp(Pth.nrm, 0), lerp(Pth.nrm, 1), lerp(Pth.nrm, 2)];
  const m = Math.hypot(...nv) || 1; nv = nv.map((v) => v / m);
  const B = data.B[i] + (data.B[j] - data.B[i]) * u, C = data.C[i] + (data.C[j] - data.C[i]) * u;
  const path = data.ptPath[i];
  const segDone = data.segStart[path] + (i - Pth.pathStart[path]) + (u > 0 ? 1 : 0);
  return { p, n: nv, B, C, i, segDone, layer: Pth.pathLayer[path] };
}

const twin = { playing: false, dist: 0, last: 0 };
function applyPose(q) {
  if (!q || !obj.headC) return;
  const { cx, cy } = data.plate;
  const L = M.pivot;
  const y0 = cy;
  const px = q.p[0] + L * q.n[0], pz = q.p[2] + L * q.n[2];
  const yb = y0 - L * q.n[1] - q.p[1];
  bed.position.y = yb;
  obj.headC.position.set(px, y0, pz);
  obj.headC.rotation.set(0, 0, (q.C * Math.PI) / 180);
  obj.headB.rotation.set(0, (q.B * Math.PI) / 180, 0);
  obj.carriage.position.set(px, y0, pz + 52);
  obj.gantry.position.set(cx, y0, pz + 52);
  obj.twinPaths.geometry.setDrawRange(0, q.segDone * 2);
  obj.glow.material.color.set(twin.playing ? 0xffb347 : 0x8a6a3a);
  const r = $('#readout');
  r.innerHTML = `Layer <b>${q.layer + 1}</b>/${S.nLayers} · X <b>${fmt(px)}</b> Y <b>${fmt(-yb)}</b> Z <b>${fmt(pz)}</b> · B <b>${fmt(q.B)}°</b> C <b>${fmt(((q.C % 360) + 360) % 360)}°</b>`;
  $('#scrub').value = Math.round((1000 * twin.dist) / Math.max(data.totalLen, 1e-9));
}

function setPlaying(on) {
  twin.playing = on && S.sliced;
  $('#play').classList.toggle('playing', twin.playing);
  $('#play').setAttribute('aria-label', twin.playing ? 'Pause' : 'Play');
  twin.last = performance.now();
}

// ------------------------------------------------------------ camera
function boundsOf(objs) {
  const b = new THREE.Box3();
  for (const o of objs) if (o && o.visible !== false) b.expandByObject(o);
  return b;
}
function frame(view = 'iso') {
  let b;
  if (S.tab === 'twin' && obj.plate) {
    const { lo, hi } = S.info;
    b = new THREE.Box3(new THREE.Vector3(lo[0] - 45, lo[1] - 45, lo[2] - 10), new THREE.Vector3(hi[0] + 45, hi[1] + 45, hi[2] + M.pivot + 60));
  }
  else b = obj.skin ? new THREE.Box3().setFromBufferAttribute(obj.skin.geometry.getAttribute('position')) : new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 50));
  const c = b.getCenter(new THREE.Vector3()), r = b.getSize(new THREE.Vector3()).length() / 2;
  const dirs = { iso: [0.95, -1.35, 0.85], front: [0, -1, 0.12], top: [0.0001, -0.0001, 1], fit: null };
  let d = dirs[view];
  if (!d) d = camera.position.clone().sub(controls.target).normalize().toArray();
  const v = new THREE.Vector3(...d).normalize();
  const vf = (camera.fov * Math.PI) / 180, hf = 2 * Math.atan(Math.tan(vf / 2) * camera.aspect);
  const dist = (r / Math.sin(Math.min(vf, hf) / 2)) * (S.tab === 'twin' ? 0.95 : 1.12);
  camera.position.copy(c).addScaledVector(v, dist);
  controls.target.copy(c);
  camera.near = Math.max(0.1, dist / 200); camera.far = dist * 20;
  camera.updateProjectionMatrix();
  controls.update();
}

// ------------------------------------------------------------ tabs and visibility
const TABS = ['prepare', 'mask', 'layers', 'toolpath', 'twin'];
function setTab(t) {
  if (!S.sliced && ['layers', 'toolpath', 'twin'].includes(t)) return;
  const prev = S.tab;
  S.tab = t;
  document.body.dataset.tab = t;
  $$('.tabs button').forEach((b) => { b.classList.toggle('on', b.dataset.tab === t); b.setAttribute('aria-selected', b.dataset.tab === t); });
  if (t !== 'twin') setPlaying(false);
  applyVisibility();
  renderToggles(); renderStats(); renderLegend();
  $('#layerbar').hidden = !(S.sliced && (t === 'layers' || t === 'toolpath'));
  $('#playbar').hidden = !(S.sliced && t === 'twin');
  if (t === 'twin' && S.sliced) {
    if (!obj.headC) buildMachine();
    applyPose(poseAt(twin.dist));
  }
  if ((prev === 'twin') !== (t === 'twin')) frame('iso');
  sizeSlider();
}

function applyVisibility() {
  const t = S.tab, has = (o) => !!o;
  if (has(obj.skin)) obj.skin.visible = t === 'prepare';
  if (has(obj.ghost)) obj.ghost.visible = t !== 'prepare' && S.showGhost;
  if (has(obj.glyphs)) obj.glyphs.visible = t === 'mask';
  if (has(obj.stl)) obj.stl.visible = t === 'prepare' && S.showStl;
  if (has(obj.layers)) { obj.layers.visible = t === 'layers'; obj.layerHi.visible = t === 'layers'; }
  if (has(obj.skinLines)) obj.skinLines.visible = t === 'layers';
  if (has(obj.paths)) { obj.paths.visible = t === 'toolpath'; obj.pathHi.visible = t === 'toolpath'; obj.twinPaths.visible = t === 'twin'; }
  machine.visible = t === 'twin';
  if (t !== 'twin') bed.position.y = 0;
}

function renderToggles() {
  const box = $('#toggles');
  if (S.tab === 'prepare') {
    box.innerHTML = `<button data-tg="stress" class="${S.showStress ? 'on' : ''}">Stress</button><button data-tg="plain" class="${S.showStress ? '' : 'on'}">Plain</button>` +
      (data.stl ? `<button data-tg="stl" class="${S.showStl ? 'on' : ''}">STL overlay</button>` : '');
  } else if (S.sliced && S.tab !== 'mask') {
    box.innerHTML = `<button data-tg="thari" class="${S.mode === 'thari' ? 'on' : ''}" title="Stress-aligned slice">Thari</button>` +
      `<button data-tg="flat" class="${S.mode === 'flat' ? 'on' : ''}" title="Flat layers, ±45° lines, as a 3-axis slicer prints it">Flat slicer</button>`;
    $('#toggles2').innerHTML = `<button data-tg="ghost" class="${S.showGhost ? 'on' : ''}">Part outline</button>`;
    return;
  } else {
    box.innerHTML = `<button data-tg="ghost" class="${S.showGhost ? 'on' : ''}">Part outline</button>`;
  }
  $('#toggles2').innerHTML = '';
}

function renderLegend() {
  const lg = $('#legend');
  const sw = (c, t) => `<span><i style="background:${c}"></i>${t}</span>`;
  const rampCss = (stops) => `linear-gradient(90deg,${stops.map(([t, c]) => `#${c.toString(16).padStart(6, '0')} ${t * 100}%`).join(',')})`;
  if (!S.info) { lg.innerHTML = ''; return; }
  if (S.tab === 'prepare') lg.innerHTML = (S.showStress ? `<span><i class="ramp" style="background:${rampCss(STRESS_RAMP)}"></i>Principal stress, low to high</span>` : '') +
    (data.stl && S.showStl ? sw('#ffb347', 'STL overlay') : '');
  else if (S.tab === 'mask') lg.innerHTML = sw('#ff7a59', 'Loaded, tension') + sw('#2ec4b6', 'Loaded, compression') + sw('#5b616b', 'Below threshold');
  else if (S.tab === 'layers') lg.innerHTML = `<span><i class="ramp" style="background:${rampCss(LAYER_RAMP)}"></i>First to last layer</span>` + sw('#ffffff', 'Selected layer');
  else lg.innerHTML = `<span><i class="ramp" style="background:${rampCss(ANGLE_RAMP)}"></i>Bead angle to load, 0° to 90°</span>` +
    sw('#6b7380', 'Outside loaded zone') + (S.tab === 'toolpath' ? sw('#ffffff', 'Selected layer') : '');
}

// Thari against the flat reference for one metric; the row on screen is marked
function cmpBars(title, key) {
  const a = S.both.thari[key], b = S.both.flat[key];
  const w = (v) => `${Math.min(100, (100 * (v || 0)) / 90)}%`;
  const row = (mode, name, v, c) => `<div class="r${S.mode === mode ? ' cur' : ''}"><span>${name}</span><span class="t"><i style="width:${w(v)};background:${c}"></i></span><b>${fmt(v)}°</b></div>`;
  return `<div class="cmp"><div class="ct">${title}</div>${row('thari', 'Thari', a, '#2f7cf6')}${row('flat', 'Flat slicer', b, '#8a919c')}</div>`;
}

function renderStats() {
  const el = $('#stats');
  const i = S.info, m = S.metrics, k = S.mask;
  if (!i) { el.innerHTML = '<h3>No model</h3><p class="lead">Open a CalculiX .frd results file to start.</p>' + (data.stl ? `<p class="note">STL ready: ${esc(data.stl.name)}</p>` : ''); return; }
  const rows = (pairs) => `<dl class="rows">${pairs.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('')}</dl>`;
  let h = '';
  if (S.tab === 'prepare') {
    h = `<h3>${esc(i.label)}</h3><p class="lead">FEA result loaded. Every node carries its full stress tensor.</p>` +
      rows([['Nodes', fmt(i.nodes, 0)], ['Tetrahedra', fmt(i.tets, 0)], ['Size, mm', `${fmt(i.size[0], 0)} × ${fmt(i.size[1], 0)} × ${fmt(i.size[2], 0)}`],
        ['Peak principal stress', `${fmt(k.maxMPa, 2)} MPa`], ['Stress blocks in file', fmt(i.stressBlocks, 0)]]) +
      (i.skipped ? `<p class="note warn">${fmt(i.skipped, 0)} non-tetrahedral elements skipped.</p>` : '') +
      (S.stlCheck ? (S.stlCheck.ok
        ? `<p class="note">STL ${esc(S.stlCheck.name)} lines up with the FEA mesh: centres ${fmt(S.stlCheck.offset, 2)} mm apart, sizes within ${fmt(S.stlCheck.sizeDiff, 2)} mm.</p>`
        : `<p class="note warn">STL ${esc(S.stlCheck.name)} does not line up with the FEA mesh: centres ${fmt(S.stlCheck.offset, 1)} mm apart, sizes differ by up to ${fmt(S.stlCheck.sizeDiff, 1)} mm. Run the FEA on the part in the same position and units as the STL.</p>`) : '');
  } else if (S.tab === 'mask') {
    h = `<h3>Vector mask</h3><p class="lead">Each node gets the direction its beads should run: main tension, or compression where it dominates.</p>
      <div class="big">${fmt(k.flaggedPct)}%<small>of nodes loaded</small></div>` +
      rows([['Loaded nodes in tension', `${fmt(k.flaggedTensionPct)}%`], ['Threshold', `${fmt(k.thresholdMPa, 3)} MPa`],
        ['Reference, 95th percentile', `${fmt(k.referenceMPa, 3)} MPa`], ['Undefined direction', `${fmt(k.lowConfidencePct)}%`]]);
  } else if (S.tab === 'layers' && m && S.mode === 'flat') {
    h = `<h3>Flat layers</h3><p class="lead">The same part cut as a 3-axis slicer cuts it: planar layers, nozzle vertical.</p>` +
      cmpBars('Load to layer, loaded zone, median', 'angleMedian') + cmpBars('Bead to load, loaded zone, median', 'beadAngleMedian') +
      rows([['Layers', `${fmt(m.layers, 0)} × ${fmt(m.layerMm, 2)} mm`], ['Showing', `${S.layerSel + 1} of ${m.layers}`],
        ['Skin overhang faults', `${fmt(m.overhangPct)}%`]]) +
      '<p class="note">Lower angles keep the load along the beads and inside the layers, off the weak joints between them.</p>';
  } else if (S.tab === 'layers' && m) {
    const seam = m.seamLayersPerTurn ? `${Math.abs(m.seamLayersPerTurn)}-start helix` : 'none';
    h = `<h3>Curved layers</h3><p class="lead">Lower angles keep the load inside the layers and along the beads, off the weak joints.</p>` +
      cmpBars('Load to layer, loaded zone, median', 'angleMedian') +
      rows([['Layers', `${fmt(m.layers, 0)} × ${fmt(m.layerMm, 2)} mm`], ['Showing', `${S.layerSel + 1} of ${m.layers}`], ['Seam', seam],
        ['Nozzle tilt, median', `${fmt(m.tiltMedian)}°`], ['Tilt over 60°', `${fmt(m.tiltOver60Pct)}%`],
        ['Skin overhang faults', `${fmt(m.overhangPct)}% <span style="color:var(--ink-3)">(flat ${fmt(m.overhangFlatPct)}%)</span>`],
        ['Layer spacing', `${fmt(m.spacingP5)} to ${fmt(m.spacingP95)} mm`]]) +
      (m.tiltOver60Pct > 20 ? '<p class="note warn">Much of the part needs a steep nozzle. A different build orientation may print better.</p>' : '') +
      (m.flatAngleMedian != null && m.flatAngleMedian < 5 ? '<p class="note">The load already lies in flat layers here, so the layers stay flat. The gain is in bead direction: see Toolpath.</p>' : '');
  } else if (S.tab === 'toolpath' && m && S.mode === 'flat') {
    const tmin = m.pathLengthM * 1000 / M.speed / 60;
    h = `<h3>Toolpath, flat slicer</h3><p class="lead">Every layer filled with straight lines at +45° and −45° on alternate layers, as a 3-axis slicer fills a solid part.</p>` +
      cmpBars('Bead to load, loaded zone, median', 'beadAngleMedian') +
      rows([['Bead length', `${fmt(m.pathLengthM)} m`], ['Paths', fmt(m.paths, 0)],
        ['Print time at speed', `${Math.floor(tmin / 60)} h ${Math.round(tmin % 60)} min`], ['Showing layer', `${S.layerSel + 1} of ${m.layers}`]]) +
      '<p class="note">Perimeters are left out on both sides of the comparison.</p>';
  } else if (S.tab === 'toolpath' && m) {
    const tmin = m.pathLengthM * 1000 / M.speed / 60;
    h = `<h3>Toolpath</h3><p class="lead">Inside each layer the beads follow the mask, one bead width apart.</p>` +
      cmpBars('Bead to load, loaded zone, median', 'beadAngleMedian') +
      rows([['Bead length', `${fmt(m.pathLengthM)} m`], ['Paths', fmt(m.paths, 0)], ['Waypoints', fmt(m.waypoints, 0)], ['Bead in loaded zone', `${fmt(m.loadedPointPct)}%`],
        ['Print time at speed', `${Math.floor(tmin / 60)} h ${Math.round(tmin % 60)} min`], ['Showing layer', `${S.layerSel + 1} of ${m.layers}`]]);
  } else if (S.tab === 'twin' && m) {
    h = `<h3>Digital twin${S.mode === 'flat' ? ', flat slicer' : ''}</h3><p class="lead">5-axis head: B tilts the nozzle, C turns it about the vertical. Bed in Y, gantry in Z, head in X.</p>` +
      cmpBars('Bead to load, loaded zone, median', 'beadAngleMedian') +
      rows([['Head pivot to tip', `${fmt(M.pivot, 0)} mm`], ['Nozzle tilt, median', `${fmt(m.tiltMedian)}°`], ['Nozzle tilt, 99th percentile', `${fmt(m.tiltP99)}°`], ['Bead length', `${fmt(m.pathLengthM)} m`]]) +
      '<p class="note">Travel moves between beads are not drawn.</p>';
  }
  el.innerHTML = h;
}

function renderStatus() {
  const i = S.info;
  $('#status').innerHTML = i ? `<span><b>${esc(i.label)}</b></span><span>${fmt(i.nodes, 0)} nodes</span><span>${fmt(i.tets, 0)} tets</span>` +
    (S.sliceMs != null ? `<span>Sliced in ${fmt(S.sliceMs / 1000, 1)} s</span>` : '') +
    `<span class="sp">Method after S3-Slicer and Reinforced FDM</span>` : '<span>No model loaded</span>';
}

function setTabsEnabled() {
  $$('.tabs button').forEach((b) => { b.disabled = !S.sliced && ['layers', 'toolpath', 'twin'].includes(b.dataset.tab); });
}

// ------------------------------------------------------------ busy, toast
let toastTimer = 0;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false; t.classList.toggle('err', err);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3000);
}
function busy(stage, frac) {
  S.busy = stage != null;
  $('#busy').hidden = !S.busy;
  $('#btn-slice').disabled = S.busy;
  if (S.busy) { $('#busy-stage').textContent = stage; $('#busy-fill').style.width = `${Math.round(100 * (frac || 0))}%`; }
  $('#btn-slice .bar').style.width = S.busy ? `${Math.round(100 * (frac || 0))}%` : '0';
}
function markStale(v = true) { S.stale = v; $('#btn-slice').classList.toggle('stale', v && !!S.info); }

// ------------------------------------------------------------ messages
let sliceT0 = 0;
function onMsg(m) {
  if (m.type === 'progress') { busy(m.stage, m.frac); return; }
  if (m.type === 'error') { busy(null); toast(m.message, true); return; }
  if (m.type === 'examples') {
    S.examples = m.list;
    if (!m.list.length) { $('#examples').hidden = true; $('#welcome').hidden = false; renderStats(); return; }
    $('#examples').innerHTML = m.list.map((e) => `<button class="ex" data-ex="${esc(e.key)}"><b>${esc(e.label)}</b><small>${esc(e.desc)}</small></button>`).join('');
    loadExample(m.list[0].key);
    return;
  }
  if (m.type === 'loaded') {
    busy(null);
    S.info = m.info; S.mask = m.mask; S.sliced = false; S.metrics = null; S.sliceMs = null;
    data.nodeMag = m.nodeMag;
    for (const k of ['layers', 'layerHi', 'paths', 'pathHi', 'twinPaths', 'skinLines']) { dispose(obj[k]); obj[k] = null; }
    dispose(obj.machineParts); machine.clear(); obj.headC = null; bed.position.y = 0;
    $('#welcome').hidden = true;
    buildPlate(m.info); buildSkin(m.skin); buildGlyphs(m.glyphs);
    stlCheck();
    if (S.stlCheck && !S.stlCheck.ok) toast('The STL does not line up with the FEA mesh: see the Prepare card', true);
    $$('.ex').forEach((b) => b.classList.toggle('on', b.dataset.ex === m.example));
    S.exampleKey = m.example || null;
    setTabsEnabled(); markStale(true);
    setTab(S.tab === 'mask' ? 'mask' : 'prepare');
    frame('iso'); renderStatus();
    if (S.autoSlice) slice();
    return;
  }
  if (m.type === 'mask') {
    S.mask = m.mask; data.nodeMag = m.nodeMag;
    buildGlyphs(m.glyphs); colourSkin(); applyVisibility(); renderStats(); markStale(true);
    return;
  }
  if (m.type === 'sliced') {
    busy(null);
    sets.thari = m.thari; sets.flat = m.flat;
    S.both = { thari: m.thari.metrics, flat: m.flat.metrics };
    S.sliced = true; S.sliceMs = performance.now() - sliceT0;
    dispose(obj.machineParts); machine.clear(); obj.headC = null;
    setPlaying(false);
    useSet(S.mode, true);
    setTabsEnabled(); markStale(false);
    renderStatus();
    if (S.firstSlice) { S.firstSlice = false; setTab('layers'); } else setTab(S.tab);
    return;
  }
}

// show one slice result: Thari or the flat reference. Layer and print progress carry over as fractions.
function useSet(mode, fresh = false) {
  const st = sets[mode];
  if (!st) return;
  const fracL = S.nLayers > 1 ? S.layerSel / (S.nLayers - 1) : 1;
  const fracT = data.totalLen ? twin.dist / data.totalLen : 0;
  S.mode = mode;
  S.metrics = st.metrics;
  S.nLayers = st.layers.levels.length;
  buildLayers(st.layers); buildSkinLines(st.skinG, st.layers.levels, st.metrics.seamLayersPerTurn); buildPaths(st.paths);
  $('#layer-range').max = Math.max(0, S.nLayers - 1);
  setLayer(fresh ? S.nLayers - 1 : Math.round(fracL * (S.nLayers - 1)));
  twin.dist = fresh ? 0 : fracT * data.totalLen;
  applyVisibility();
  if (S.tab === 'twin' && obj.headC) applyPose(poseAt(twin.dist));
  renderToggles(); renderStats(); renderLegend();
}

function params() { return { ...P }; }
function loadExample(key) {
  const ex = S.examples.find((e) => e.key === key);
  if (ex) { P.seam = ex.seam; syncInputs(); }
  S.autoSlice = true;
  busy('Loading example', 0.05);
  worker.postMessage({ cmd: 'loadExample', key, params: params() });
}
function loadFiles(list) {
  const files = Array.from(list || []);
  const frd = files.find((f) => /\.frd$/i.test(f.name)), stl = files.find((f) => /\.stl$/i.test(f.name));
  if (!frd && !stl) { if (files.length) toast('Open a CalculiX .frd results file, and optionally the part STL', true); return; }
  if (stl) loadStl(stl);
  if (frd) loadFile(frd);
}
function loadFile(file) {
  if (!file) return;
  if (!/\.frd$/i.test(file.name)) { toast('Thari reads CalculiX .frd results files', true); return; }
  S.autoSlice = true;
  busy('Reading file', 0.01);
  worker.postMessage({ cmd: 'loadFile', file, params: params() });
}
function slice() {
  if (!S.info || S.busy) return;
  S.autoSlice = false;
  sliceT0 = performance.now();
  busy('Element mask', 0.02);
  worker.postMessage({ cmd: 'slice', params: params() });
}

// ------------------------------------------------------------ inputs
const PKEYS = ['flagFrac', 'tensionRatio', 'layer', 'beta', 'overhang', 'maxTilt', 'seam', 'seamAngle', 'wLoad', 'bead'];
function syncInputs() {
  for (const k of PKEYS) { const el = $(`#p-${k}`); if (el) el.value = P[k]; }
  $('#m-pivot').value = M.pivot; $('#m-speed').value = M.speed; $('#m-fil').value = M.fil;
  $('#p-seamAngle').disabled = P.seam !== 'auto';
}
let maskTimer = 0;
for (const k of PKEYS) {
  const el = $(`#p-${k}`);
  el.addEventListener('change', () => {
    if (k === 'seam') P.seam = el.value;
    else {
      const v = parseFloat(el.value);
      if (!Number.isFinite(v)) { el.value = P[k]; return; }
      const lo = parseFloat(el.min), hi = parseFloat(el.max);
      P[k] = Math.max(Number.isFinite(lo) ? lo : -Infinity, Math.min(Number.isFinite(hi) ? hi : Infinity, v));
      el.value = P[k];
    }
    $('#p-seamAngle').disabled = P.seam !== 'auto';
    if (k === 'flagFrac' || k === 'tensionRatio') {
      clearTimeout(maskTimer);
      maskTimer = setTimeout(() => S.info && worker.postMessage({ cmd: 'mask', params: params() }), 150);
    }
    markStale(true);
  });
}
for (const [id, key] of [['#m-pivot', 'pivot'], ['#m-speed', 'speed'], ['#m-fil', 'fil']]) {
  $(id).addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (!Number.isFinite(v) || v <= 0) { e.target.value = M[key]; return; }
    M[key] = v;
    if (key === 'pivot' && obj.headC) { dispose(obj.machineParts); machine.clear(); obj.headC = null; if (S.tab === 'twin') { buildMachine(); applyPose(poseAt(twin.dist)); } }
    renderStats();
  });
}

// ------------------------------------------------------------ events
$$('.tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
$('#btn-slice').addEventListener('click', slice);
$('#examples').addEventListener('click', (e) => { const b = e.target.closest('.ex'); if (b) loadExample(b.dataset.ex); });
for (const id of ['#file', '#file2']) $(id).addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });
$('#toggles').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tg === 'stress') S.showStress = true;
  if (b.dataset.tg === 'plain') S.showStress = false;
  if (b.dataset.tg === 'ghost') S.showGhost = !S.showGhost;
  if (b.dataset.tg === 'stl') S.showStl = !S.showStl;
  if ((b.dataset.tg === 'thari' || b.dataset.tg === 'flat') && b.dataset.tg !== S.mode) { useSet(b.dataset.tg); return; }
  colourSkin(); applyVisibility(); renderToggles(); renderLegend();
});
$('#toggles2').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tg === 'ghost') S.showGhost = !S.showGhost;
  applyVisibility(); renderToggles();
});
$$('[data-view]').forEach((b) => b.addEventListener('click', () => frame(b.dataset.view)));
$('#layer-range').addEventListener('input', (e) => setLayer(+e.target.value));
$('#play').addEventListener('click', () => { if (twin.dist >= data.totalLen) twin.dist = 0; setPlaying(!twin.playing); });
$('#restart').addEventListener('click', () => { twin.dist = 0; applyPose(poseAt(0)); });
$('#scrub').addEventListener('input', (e) => { twin.dist = (+e.target.value / 1000) * data.totalLen; applyPose(poseAt(twin.dist)); });
$('#btn-about').addEventListener('click', () => $('#about').showModal());
$('#btn-side').addEventListener('click', () => $('#app').classList.toggle('side-open'));
$('#view').addEventListener('pointerdown', () => $('#app').classList.remove('side-open'));
const view = $('#view');
let dragDepth = 0;
view.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#drop').hidden = false; });
view.addEventListener('dragover', (e) => e.preventDefault());
view.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
view.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('#drop').hidden = true; loadFiles(e.dataTransfer.files); });
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea')) return;
  if ((S.tab === 'layers' || S.tab === 'toolpath') && S.sliced) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { setLayer(S.layerSel + 1); e.preventDefault(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { setLayer(S.layerSel - 1); e.preventDefault(); }
  }
  if (S.tab === 'twin' && e.key === ' ') { $('#play').click(); e.preventDefault(); }
  if ((e.key === 'f' || e.key === 'F') && S.sliced && ['layers', 'toolpath', 'twin'].includes(S.tab)) useSet(S.mode === 'thari' ? 'flat' : 'thari');
  const n = TABS.indexOf(S.tab);
  if (e.key === '[' && n > 0) setTab(TABS[n - 1]);
  if (e.key === ']' && n < TABS.length - 1) setTab(TABS[n + 1]);
});

// export menu
const menu = $('#export-menu');
$('#btn-export').addEventListener('click', (e) => {
  e.stopPropagation();
  if (!menu.hidden) { menu.hidden = true; return; }
  const r = e.currentTarget.getBoundingClientRect();
  menu.hidden = false;
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.left = `${Math.max(8, r.right - menu.offsetWidth)}px`;
});
document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) menu.hidden = true; });
menu.addEventListener('click', (e) => { const b = e.target.closest('[data-exp]'); if (b) { menu.hidden = true; exportAs(b.dataset.exp); } });

// ------------------------------------------------------------ export
let downloads = null;
if (__HOSTED__) (async () => { try { const h = window[__HOST_KEY__]; if (h && h.use) downloads = await h.use('downloads'); } catch (err) { downloads = null; } })();
const baseName = () => (S.info ? S.info.label : 'part').replace(/\.frd$/i, '').replace(/[^A-Za-z0-9 _.-]+/g, ' ').trim().replace(/\s+/g, '_');
async function save(name, ext, text) {
  if (downloads) {
    const safeExt = ['csv', 'json', 'txt'].includes(ext) ? ext : `${ext}.txt`;
    try { await downloads.save({ filename: `${name}.${safeExt}`, data: new Blob([text]) }); toast(`Saved ${name}.${safeExt}`); return; }
    catch (err) { if (err && err.code === 'declined') return; if (err && err.code !== 'unavailable') { toast(err.message || 'Save failed', true); return; } }
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = `${name}.${ext}`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`Saved ${name}.${ext}`);
}
function exportAs(kind) {
  if (!S.sliced && kind !== 'json') { toast('Slice first', true); return; }
  const name = baseName() + (S.mode === 'flat' && kind !== 'json' ? '_flat' : ''), Pth = data.paths;
  if (kind === 'csv') {
    const out = ['x,y,z,nx,ny,nz,layer,path,loaded,angle_to_load'];
    for (let j = 0; j < Pth.pathLayer.length; j++) for (let i = Pth.pathStart[j]; i < Pth.pathStart[j + 1]; i++) {
      out.push(`${Pth.pts[i * 3].toFixed(3)},${Pth.pts[i * 3 + 1].toFixed(3)},${Pth.pts[i * 3 + 2].toFixed(3)},${Pth.nrm[i * 3].toFixed(4)},${Pth.nrm[i * 3 + 1].toFixed(4)},${Pth.nrm[i * 3 + 2].toFixed(4)},${Pth.pathLayer[j] + 1},${j + 1},${Pth.loaded[i]},${Pth.angle[i] === 255 ? '' : Pth.angle[i]}`);
    }
    save(`${name}_toolpath`, 'csv', out.join('\n'));
  } else if (kind === 'gcode') {
    const L = M.pivot, area = Math.PI * (M.fil / 2) ** 2, F = Math.round(M.speed * 60);
    const out = [`; Thari Slicer 1A, experimental 5-axis head G-code${S.mode === 'flat' ? ', flat reference slice' : ''}`, `; X Y Z = head pivot (B and C axes intersect there), ${L} mm above the nozzle tip along the nozzle axis`,
      `; B = nozzle tilt from vertical, C = azimuth about Z, degrees. Part frame = FEA frame, mm`, `; bead ${P.bead} mm, layer ${P.layer} mm nominal, filament ${M.fil} mm`,
      'G21', 'G90', 'M83', `G1 F${F}`];
    const mv = (i) => {
      const x = Pth.pts[i * 3] + L * Pth.nrm[i * 3], y = Pth.pts[i * 3 + 1] + L * Pth.nrm[i * 3 + 1], z = Pth.pts[i * 3 + 2] + L * Pth.nrm[i * 3 + 2];
      return `X${x.toFixed(3)} Y${y.toFixed(3)} Z${z.toFixed(3)} B${data.B[i].toFixed(2)} C${data.C[i].toFixed(2)}`;
    };
    let layer = -1;
    for (let j = 0; j < Pth.pathLayer.length; j++) {
      if (Pth.pathLayer[j] !== layer) { layer = Pth.pathLayer[j]; out.push(`; layer ${layer + 1}`); }
      const a = Pth.pathStart[j];
      out.push(`G0 ${mv(a)}`);
      for (let i = a + 1; i < Pth.pathStart[j + 1]; i++) {
        const seg = Math.hypot(Pth.pts[i * 3] - Pth.pts[i * 3 - 3], Pth.pts[i * 3 + 1] - Pth.pts[i * 3 - 2], Pth.pts[i * 3 + 2] - Pth.pts[i * 3 - 1]);
        const e = (seg * P.bead * Pth.thick[i]) / area;
        out.push(`G1 ${mv(i)} E${e.toFixed(5)}`);
      }
    }
    save(`${name}_5axis`, 'gcode', out.join('\n'));
  } else if (kind === 'obj') {
    const L = data.layers, out = ['# Thari Slicer 1A curved layers'];
    for (let v = 0; v < L.pos.length / 3; v++) out.push(`v ${L.pos[v * 3].toFixed(4)} ${L.pos[v * 3 + 1].toFixed(4)} ${L.pos[v * 3 + 2].toFixed(4)}`);
    for (let k = 0; k < L.levels.length; k++) {
      out.push(`o layer_${String(k + 1).padStart(4, '0')}`);
      for (let t = L.tStart[k]; t < L.tStart[k + 1]; t++) out.push(`f ${L.tri[t * 3] + 1} ${L.tri[t * 3 + 1] + 1} ${L.tri[t * 3 + 2] + 1}`);
    }
    save(`${name}_layers`, 'obj', out.join('\n'));
  } else if (kind === 'json') {
    save(`${name}_report`, 'json', JSON.stringify({ app: 'Thari Slicer 1A', model: S.info, settings: { ...P }, machine: { ...M }, mask: S.mask,
      metrics: S.both ? S.both.thari : null, flatReference: S.both ? S.both.flat : null }, null, 2));
  }
}

// ------------------------------------------------------------ resize and loop
function sizeSlider() {
  const w = $('.vwrap');
  if (w) w.style.setProperty('--len', `${Math.max(80, w.clientHeight)}px`);
}
const ro = new ResizeObserver(() => {
  const w = view.clientWidth, h = view.clientHeight;
  if (renderer) renderer.setSize(w, h, false);
  camera.aspect = w / Math.max(h, 1);
  camera.updateProjectionMatrix();
  sizeSlider();
});
ro.observe(view);

function loop(now) {
  if (twin.playing && S.tab === 'twin') {
    const dt = Math.min(0.1, (now - twin.last) / 1000);
    twin.dist += dt * M.speed * parseFloat($('#speed').value);
    if (twin.dist >= data.totalLen) { twin.dist = data.totalLen; setPlaying(false); }
    applyPose(poseAt(twin.dist));
  }
  twin.last = now;
  controls.update();
  if (renderer) renderer.render(scene, camera);
  requestAnimationFrame(loop);
}

// ------------------------------------------------------------ start
if (__REPO__) {
  const href = esc(__REPO__);
  $('#welcome-links').innerHTML = `Example results, source and method: <a href="${href}" target="_blank" rel="noopener">${href.replace(/^https?:\/\//, '')}</a>`;
  $('#about-repo').innerHTML = `Source, examples and test data: <a href="${href}" target="_blank" rel="noopener">${href.replace(/^https?:\/\//, '')}</a>`;
}
syncInputs();
renderStats(); renderStatus(); renderToggles(); setTabsEnabled();
$('#layerbar').hidden = true; $('#playbar').hidden = true;
worker = startWorker();
if (!b64 && __EXAMPLES_URL__) {
  // demo page: the examples sit next to the page and are fetched; opened as a lone file, it starts empty
  busy('Loading examples', 0.05);
  fetch(__EXAMPLES_URL__).then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer(); })
    .then((buf) => { exBin = buf; worker.postMessage(initMsg()); })
    .catch(() => { busy(null); worker.postMessage({ cmd: 'init', b64: '' }); });
} else worker.postMessage(initMsg());
requestAnimationFrame(loop);
window.__vms = { S, P, M, data, sets, setTab, setLayer, slice, loadExample, poseAt, applyPose, twin, useSet, frame, renderer, scene, camera, controls, obj, bed, machine };
}
