// Thari Slicer 1A: compute core. Runs in a Web Worker in the app and in Node for tests.
// Pipeline: FEA stress -> vector mask -> layer direction field -> layer field (with seam)
//           -> curved layers -> bead paths -> waypoints (position + nozzle axis).
// Method after S3-Slicer (Zhang, Fang et al. 2022) and Reinforced FDM (Fang, Zhang et al. 2020).

export const DEFAULTS = {
  flagFrac: 0.3, tensionRatio: 0.5, refPct: 95,
  layer: 0.4, beta: 10, overhang: 45, maxTilt: 90, iters: 150, wFid: 4, wUp: 0.5, wLoad: 20,
  seam: 'auto', seamAngle: 0, seamMinTurn: 3, bead: 0.45, glyphCells: 28, diffuseIters: 60,
  walls: 0, gapFill: true, plainInfillRatio: 2, pathWeightFloor: 0.02,
};

const TET_NPE = { 3: 4, 6: 10 };

// ---------------------------------------------------------------- utils

function percentile(values, q) {
  const a = Float64Array.from(values).sort();
  if (!a.length) return NaN;
  const idx = (q / 100) * (a.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return a[lo] + (a[hi] - a[lo]) * (idx - lo);
}
const r1 = (v) => (v == null || Number.isNaN(v) ? null : Math.round(v * 10) / 10);

// symmetric 3x3 eigen decomposition, cyclic Jacobi. Writes ascending eigenvalues to w[0..2]
// and eigenvectors as columns of V (row-major 3x3: V[r*3+c] = component r of vector c).
const _A = new Float64Array(9);
export function eigSym3(m00, m11, m22, m01, m12, m02, w, V) {
  const A = _A;
  A[0] = m00; A[1] = m01; A[2] = m02; A[3] = m01; A[4] = m11; A[5] = m12; A[6] = m02; A[7] = m12; A[8] = m22;
  V.fill(0); V[0] = V[4] = V[8] = 1;
  const scale = Math.abs(m00) + Math.abs(m11) + Math.abs(m22) + Math.abs(m01) + Math.abs(m12) + Math.abs(m02);
  if (scale === 0) { w[0] = w[1] = w[2] = 0; return; }
  for (let sweep = 0; sweep < 30; sweep++) {
    const off = Math.abs(A[1]) + Math.abs(A[2]) + Math.abs(A[5]);
    if (off <= 1e-15 * scale) break;
    for (let pq = 0; pq < 3; pq++) {
      const p = pq === 2 ? 1 : 0, q = pq === 0 ? 1 : 2;
      const apq = A[p * 3 + q];
      if (Math.abs(apq) <= 1e-300) continue;
      const theta = (A[q * 3 + q] - A[p * 3 + p]) / (2 * apq);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = A[k * 3 + p], akq = A[k * 3 + q];
        A[k * 3 + p] = c * akp - s * akq; A[k * 3 + q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = A[p * 3 + k], aqk = A[q * 3 + k];
        A[p * 3 + k] = c * apk - s * aqk; A[q * 3 + k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = V[k * 3 + p], vkq = V[k * 3 + q];
        V[k * 3 + p] = c * vkp - s * vkq; V[k * 3 + q] = s * vkp + c * vkq;
      }
    }
  }
  const e = [A[0], A[4], A[8]];
  const order = [0, 1, 2].sort((a, b) => e[a] - e[b]);
  const Vc = V.slice();
  for (let c = 0; c < 3; c++) {
    w[c] = e[order[c]];
    for (let r = 0; r < 3; r++) V[r * 3 + c] = Vc[r * 3 + order[c]];
  }
}

// ---------------------------------------------------------------- .frd reader

function parseNum(s) {
  s = s.trim();
  if (s.indexOf('E') < 0 && s.indexOf('e') < 0) {
    const m = /^([-+]?\d*\.\d*)([-+]\d{2,3})$/.exec(s);
    if (m) return parseFloat(m[1] + 'E' + m[2]);
  }
  return parseFloat(s);
}

function parseFixed(line, count) {
  // " -1" + id (I10 long or I5 short) + values E12.5
  const len = line.length;
  let w = (len - 3) % 12;
  if (w !== 10 && w !== 5) w = 10;
  const id = parseInt(line.substr(3, w), 10);
  const vals = new Array(count);
  let ok = true;
  for (let k = 0; k < count; k++) {
    const v = parseNum(line.substr(3 + w + 12 * k, 12));
    vals[k] = v;
    if (Number.isNaN(v)) ok = false;
  }
  if (!ok || Number.isNaN(id)) {
    const m = /^ -1\s*(\d+)(.*)$/.exec(line);
    const toks = (m[2].match(/[-+]?\d+\.\d*(?:[Ee][-+]?\d+|[-+]\d{3})?/g) || []).map(parseNum);
    return [parseInt(m[1], 10), toks.slice(0, count)];
  }
  return [id, vals];
}

export function parseFrd(text, progress) {
  const N = text.length;
  const nodeIds = [], xyz = [];
  const eType = [], eConn = [];
  let cur = null;
  let state = null, comps = [], block = null;
  let stressBlock = null, nStress = 0;
  let pos = 0, lastReport = 0;
  while (pos < N) {
    let end = text.indexOf('\n', pos);
    if (end < 0) end = N;
    let line = text.slice(pos, end);
    pos = end + 1;
    if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
    if (progress && pos - lastReport > 2e6) { lastReport = pos; progress(pos / N); }
    const key = line.slice(0, 3);
    if (key === ' -1') {
      if (state === 'nodes') {
        const [id, v] = parseFixed(line, 3);
        nodeIds.push(id); xyz.push(v[0], v[1], v[2]);
      } else if (state === 'stress') {
        const [id, v] = parseFixed(line, 6);
        block.ids.push(id); for (let k = 0; k < 6; k++) block.vals.push(v[k]);
      } else if (state === 'elems') {
        const t = line.trim().split(/\s+/);
        cur = { type: parseInt(t[2], 10), nodes: [] };
        eType.push(cur.type); eConn.push(cur.nodes);
      }
      continue;
    }
    if (key === ' -2') {
      if (state === 'elems' && cur) {
        const t = line.trim().split(/\s+/);
        for (let k = 1; k < t.length; k++) cur.nodes.push(parseInt(t[k], 10));
      }
      continue;
    }
    if (key === ' -3') {
      if (state === 'stress') { stressBlock = { comps, block }; nStress++; }
      state = null;
      continue;
    }
    const head = line.trimStart();
    if (head.startsWith('2C')) {
      if (line.trim().split(/\s+/).pop() === '2') throw new Error('Binary .frd is not supported: write ASCII results, or export a CSV');
      state = 'nodes';
    } else if (head.startsWith('3C')) {
      state = 'elems';
    } else if (head.startsWith('100C')) {
      state = 'header'; comps = []; block = null;
    } else if (key === ' -4' && state === 'header') {
      const name = line.trim().split(/\s+/)[1] || '';
      if (name.toUpperCase() === 'STRESS') { state = 'stress'; block = { ids: [], vals: [] }; } else state = 'skip';
    } else if (key === ' -5' && state === 'stress') {
      comps.push((line.trim().split(/\s+/)[1] || '').toLowerCase());
    }
  }
  if (!nodeIds.length) throw new Error('No node block found: is this a CalculiX .frd results file?');
  if (!stressBlock) throw new Error('No STRESS block: request stress (S) field output in the FEA step');
  // elements: tets only
  const tetConn = [], tetNpe = [];
  let skipped = 0;
  for (let e = 0; e < eType.length; e++) {
    const npe = TET_NPE[eType[e]];
    if (!npe) { skipped++; continue; }
    tetConn.push(eConn[e].slice(0, npe)); tetNpe.push(npe);
  }
  if (!tetConn.length) throw new Error('No tetrahedral elements (C3D4 / C3D10): Thari slices tet meshes only');
  const idx = new Map();
  for (let i = 0; i < nodeIds.length; i++) idx.set(nodeIds[i], i);
  const nn = nodeIds.length, nt = tetConn.length;
  const tets = new Int32Array(nt * 10).fill(-1);
  for (let e = 0; e < nt; e++) {
    const c = tetConn[e];
    for (let k = 0; k < c.length; k++) {
      const i = idx.get(c[k]);
      if (i === undefined) throw new Error(`Element node ${c[k]} missing from the node block`);
      tets[e * 10 + k] = i;
    }
  }
  const order = ['sxx', 'syy', 'szz', 'sxy', 'syz', 'szx'].map((c) => stressBlock.comps.indexOf(c));
  if (order.some((o) => o < 0)) throw new Error('STRESS block lacks SXX..SZX components');
  const stress = new Float64Array(nn * 6).fill(NaN);
  const has = new Uint8Array(nn);
  const { ids, vals } = stressBlock.block;
  for (let r = 0; r < ids.length; r++) {
    const i = idx.get(ids[r]);
    if (i === undefined) continue;
    has[i] = 1;
    for (let k = 0; k < 6; k++) stress[i * 6 + k] = vals[r * 6 + order[k]];
  }
  return {
    nodeIds: Int32Array.from(nodeIds), xyz: Float64Array.from(xyz), tets, tetNpe: Uint8Array.from(tetNpe),
    stress, has, nStressBlocks: nStress, skippedElements: skipped,
  };
}

// ---------------------------------------------------------------- stage 1: vector mask

export function computeMask(model, p = DEFAULTS) {
  const { stress, has } = model;
  const nn = has.length;
  const dir = new Float32Array(nn * 3), mag = new Float32Array(nn), conf = new Float32Array(nn);
  const sign = new Int8Array(nn), flag = new Uint8Array(nn);
  const w = new Float64Array(3), V = new Float64Array(9);
  const mags = [];
  for (let i = 0; i < nn; i++) {
    if (!has[i]) continue;
    const s = i * 6;
    eigSym3(stress[s], stress[s + 1], stress[s + 2], stress[s + 3], stress[s + 4], stress[s + 5], w, V);
    const s1 = w[2], s3 = w[0];
    const pick = s1 > 0 && s1 >= p.tensionRatio * Math.abs(s3) ? 2 : 0;
    const lam = w[pick];
    let dx = V[pick], dy = V[3 + pick], dz = V[6 + pick];
    if (dz < -1e-9 || (Math.abs(dz) <= 1e-9 && dx < 0)) { dx = -dx; dy = -dy; dz = -dz; }
    dir[i * 3] = dx; dir[i * 3 + 1] = dy; dir[i * 3 + 2] = dz;
    const m = Math.abs(lam);
    mag[i] = m; sign[i] = lam > 0 ? 1 : lam < 0 ? -1 : 0;
    const o1 = pick === 2 ? w[0] : w[1], o2 = pick === 2 ? w[1] : w[2];
    const gap = Math.min(Math.abs(o1 - lam), Math.abs(o2 - lam));
    conf[i] = Math.min(1, Math.max(0, gap / Math.max(m, 1e-12)));
    mags.push(m);
  }
  const ref = percentile(mags, p.refPct);
  let nf = 0, nft = 0, nlow = 0, nh = 0;
  for (let i = 0; i < nn; i++) {
    if (!has[i]) continue;
    nh++;
    if (mag[i] >= p.flagFrac * ref) {
      flag[i] = 1; nf++;
      if (sign[i] > 0) nft++;
      if (conf[i] < 0.1) nlow++;
    }
  }
  let maxS = 0;
  for (const m of mags) if (m > maxS) maxS = m;
  return {
    dir, mag, conf, sign, flag, ref,
    summary: {
      nodes: nh, flaggedNodes: nf, flaggedPct: r1((100 * nf) / Math.max(nh, 1)),
      flaggedTensionPct: r1((100 * nft) / Math.max(nf, 1)), lowConfidencePct: r1((100 * nlow) / Math.max(nf, 1)),
      referenceMPa: ref, thresholdMPa: p.flagFrac * ref, maxMPa: maxS,
    },
  };
}

export function maskGlyphs(model, mask, cells = 28) {
  const { xyz, has } = model;
  const nn = has.length;
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nn; i++) {
    if (!has[i]) continue;
    for (let k = 0; k < 3; k++) { const v = xyz[i * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  }
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const vox = span / cells;
  const seen = new Map(), pick = [];
  for (let i = 0; i < nn; i++) {
    if (!has[i]) continue;
    const a = Math.floor((xyz[i * 3] - lo[0]) / vox), b = Math.floor((xyz[i * 3 + 1] - lo[1]) / vox),
      c = Math.floor((xyz[i * 3 + 2] - lo[2]) / vox);
    const key = (a * 4096 + b) * 4096 + c;
    if (!seen.has(key)) { seen.set(key, i); pick.push(i); }
  }
  const n = pick.length;
  const pos = new Float32Array(n * 3), dir = new Float32Array(n * 3), cls = new Uint8Array(n), mag = new Float32Array(n);
  pick.forEach((i, j) => {
    for (let k = 0; k < 3; k++) { pos[j * 3 + k] = xyz[i * 3 + k]; dir[j * 3 + k] = mask.dir[i * 3 + k]; }
    cls[j] = mask.flag[i] ? (mask.sign[i] > 0 ? 1 : 2) : 0;
    mag[j] = mask.mag[i];
  });
  return { pos, dir, cls, mag, voxel: vox };
}

// ---------------------------------------------------------------- mesh

export function buildMesh(model) {
  const { xyz, tets, nodeIds } = model;
  const nt = tets.length / 10;
  // corner nodes, ordered by node id (matches the Python reference)
  const used = new Uint8Array(nodeIds.length);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) used[tets[e * 10 + k]] = 1;
  const corners = [];
  for (let i = 0; i < used.length; i++) if (used[i]) corners.push(i);
  corners.sort((a, b) => nodeIds[a] - nodeIds[b]);
  const nc = corners.length;
  const toC = new Int32Array(nodeIds.length).fill(-1);
  corners.forEach((a, c) => { toC[a] = c; });
  const X = new Float64Array(nc * 3);
  corners.forEach((a, c) => { X[c * 3] = xyz[a * 3]; X[c * 3 + 1] = xyz[a * 3 + 1]; X[c * 3 + 2] = xyz[a * 3 + 2]; });
  const T = new Int32Array(nt * 4);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) T[e * 4 + k] = toC[tets[e * 10 + k]];

  // geometry: orientation, shape-function gradients, volumes
  const gN = new Float64Array(nt * 12), vol = new Float64Array(nt);
  for (let e = 0; e < nt; e++) {
    let i0 = T[e * 4], i1 = T[e * 4 + 1], i2 = T[e * 4 + 2], i3 = T[e * 4 + 3];
    let a = [X[i1 * 3] - X[i0 * 3], X[i1 * 3 + 1] - X[i0 * 3 + 1], X[i1 * 3 + 2] - X[i0 * 3 + 2]];
    let b = [X[i2 * 3] - X[i0 * 3], X[i2 * 3 + 1] - X[i0 * 3 + 1], X[i2 * 3 + 2] - X[i0 * 3 + 2]];
    const c = [X[i3 * 3] - X[i0 * 3], X[i3 * 3 + 1] - X[i0 * 3 + 1], X[i3 * 3 + 2] - X[i0 * 3 + 2]];
    let det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
    if (det < 0) { T[e * 4 + 1] = i2; T[e * 4 + 2] = i1; [a, b] = [b, a]; det = -det; }
    // J rows a,b,c ; inverse = adj / det
    const inv = [
      (b[1] * c[2] - b[2] * c[1]) / det, (a[2] * c[1] - a[1] * c[2]) / det, (a[1] * b[2] - a[2] * b[1]) / det,
      (b[2] * c[0] - b[0] * c[2]) / det, (a[0] * c[2] - a[2] * c[0]) / det, (a[2] * b[0] - a[0] * b[2]) / det,
      (b[0] * c[1] - b[1] * c[0]) / det, (a[1] * c[0] - a[0] * c[1]) / det, (a[0] * b[1] - a[1] * b[0]) / det,
    ];
    // grad N_{j+1}[k] = Jinv[k][j]
    for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) gN[e * 12 + (j + 1) * 3 + k] = inv[k * 3 + j];
    for (let k = 0; k < 3; k++) gN[e * 12 + k] = -(gN[e * 12 + 3 + k] + gN[e * 12 + 6 + k] + gN[e * 12 + 9 + k]);
    vol[e] = det / 6;
  }

  // faces: adjacency and skin
  let zmin = Infinity;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nc; i++) for (let k = 0; k < 3; k++) {
    const v = X[i * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v;
  }
  zmin = lo[2];
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const FACES = [[1, 2, 3], [0, 2, 3], [0, 1, 3], [0, 1, 2]];
  const big = nc ** 3 < 2 ** 52;
  const fkey = (p, q, r) => {
    const s = [p, q, r].sort((u, v) => u - v);
    return big ? (s[0] * nc + s[1]) * nc + s[2] : s.join(',');
  };
  const seen = new Map();
  const adjA = [], adjB = [];
  for (let e = 0; e < nt; e++) for (let f = 0; f < 4; f++) {
    const [p, q, r] = FACES[f];
    const key = fkey(T[e * 4 + p], T[e * 4 + q], T[e * 4 + r]);
    const prev = seen.get(key);
    if (prev === undefined) seen.set(key, e);
    else { adjA.push(prev, e); adjB.push(e, prev); seen.set(key, -1); }
  }
  const skinTet = [], skinTri = [], skinNrm = [], onBed = [];
  for (let e = 0; e < nt; e++) for (let f = 0; f < 4; f++) {
    const [p, q, r] = FACES[f];
    const ia = T[e * 4 + p], ib = T[e * 4 + q], ic = T[e * 4 + r], io = T[e * 4 + f];
    if (seen.get(fkey(ia, ib, ic)) === -1) continue;
    const ax = X[ia * 3], ay = X[ia * 3 + 1], az = X[ia * 3 + 2];
    const ux = X[ib * 3] - ax, uy = X[ib * 3 + 1] - ay, uz = X[ib * 3 + 2] - az;
    const vx = X[ic * 3] - ax, vy = X[ic * 3 + 1] - ay, vz = X[ic * 3 + 2] - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const flip = nx * (X[io * 3] - ax) + ny * (X[io * 3 + 1] - ay) + nz * (X[io * 3 + 2] - az) > 0;
    const L = Math.hypot(nx, ny, nz) || 1e-15;
    if (flip) { nx = -nx; ny = -ny; nz = -nz; skinTri.push(ia, ic, ib); } else skinTri.push(ia, ib, ic);
    skinNrm.push(nx / L, ny / L, nz / L);
    skinTet.push(e);
    onBed.push(Math.max(az, X[ib * 3 + 2], X[ic * 3 + 2]) <= zmin + 1e-3 * span ? 1 : 0);
  }
  // adjacency CSR
  const deg = new Int32Array(nt + 1);
  for (const a of adjA) deg[a + 1]++;
  for (let e = 0; e < nt; e++) deg[e + 1] += deg[e];
  const adj = new Int32Array(adjA.length), fill = deg.slice(0, nt);
  for (let k = 0; k < adjA.length; k++) adj[fill[adjA[k]]++] = adjB[k];

  return {
    nc, nt, X, T, gN, vol, corners: Int32Array.from(corners), toC,
    adjPtr: deg, adj, skinTet: Int32Array.from(skinTet), skinTri: Int32Array.from(skinTri),
    skinNrm: Float64Array.from(skinNrm), onBed: Uint8Array.from(onBed), lo, hi, span,
  };
}

// ---------------------------------------------------------------- element mask

export function elementMask(model, mesh, mask) {
  const { tets, tetNpe, has } = model;
  const nt = mesh.nt;
  const d = new Float64Array(nt * 3), loaded = new Uint8Array(nt), mag = new Float64Array(nt);
  const w = new Float64Array(3), V = new Float64Array(9);
  for (let e = 0; e < nt; e++) {
    let s00 = 0, s11 = 0, s22 = 0, s01 = 0, s12 = 0, s02 = 0, nf = 0, nh = 0, ms = 0;
    for (let k = 0; k < tetNpe[e]; k++) {
      const i = tets[e * 10 + k];
      if (!has[i]) continue;
      const x = mask.dir[i * 3], y = mask.dir[i * 3 + 1], z = mask.dir[i * 3 + 2];
      s00 += x * x; s11 += y * y; s22 += z * z; s01 += x * y; s12 += y * z; s02 += x * z;
      nh++; nf += mask.flag[i]; ms += mask.mag[i];
    }
    if (!nh) { d[e * 3 + 2] = 1; continue; }
    eigSym3(s00, s11, s22, s01, s12, s02, w, V);
    let x = V[2], y = V[5], z = V[8];
    if (z < 0) { x = -x; y = -y; z = -z; }
    d[e * 3] = x; d[e * 3 + 1] = y; d[e * 3 + 2] = z;
    loaded[e] = nf / nh >= 0.5 ? 1 : 0;
    mag[e] = ms / nh;
  }
  return { d, loaded, mag };
}

// ---------------------------------------------------------------- stage 2a: layer direction field

function projBand(n, o, d, sb) {
  const c = n[o] * d[o] + n[o + 1] * d[o + 1] + n[o + 2] * d[o + 2];
  if (Math.abs(c) <= sb) return;
  const px = n[o] - c * d[o], py = n[o + 1] - c * d[o + 1], pz = n[o + 2] - c * d[o + 2];
  const pn = Math.hypot(px, py, pz);
  if (pn <= 1e-9) return;
  const k = Math.sqrt(1 - sb * sb) / pn, s = sb * (c > 0 ? 1 : -1);
  n[o] = k * px + s * d[o]; n[o + 1] = k * py + s * d[o + 1]; n[o + 2] = k * pz + s * d[o + 2];
}

function projHalf(n, o, fx, fy, fz, s) {
  const c = n[o] * fx + n[o + 1] * fy + n[o + 2] * fz;
  if (c >= -s) return;
  const qx = n[o] - c * fx, qy = n[o + 1] - c * fy, qz = n[o + 2] - c * fz;
  const qn = Math.hypot(qx, qy, qz);
  if (qn <= 1e-9) return;
  const k = Math.sqrt(1 - s * s) / qn;
  n[o] = -s * fx + k * qx; n[o + 1] = -s * fy + k * qy; n[o + 2] = -s * fz + k * qz;
}

export function directionField(mesh, em, p = DEFAULTS) {
  const { nt, adjPtr, adj, skinTet, skinNrm, onBed } = mesh;
  const { d, loaded } = em;
  const sb = Math.sin((p.beta * Math.PI) / 180), so = Math.sin((p.overhang * Math.PI) / 180);
  const tiltOn = p.maxTilt < 89.9, st = -Math.cos((p.maxTilt * Math.PI) / 180);
  // skin faces per tet (bed faces excepted), in order of appearance
  const fCount = new Uint8Array(nt), fN = new Float64Array(nt * 12);
  for (let k = 0; k < skinTet.length; k++) {
    if (onBed[k]) continue;
    const e = skinTet[k], r = fCount[e]++;
    fN[e * 12 + r * 3] = skinNrm[k * 3]; fN[e * 12 + r * 3 + 1] = skinNrm[k * 3 + 1]; fN[e * 12 + r * 3 + 2] = skinNrm[k * 3 + 2];
  }
  const constrained = new Uint8Array(nt);
  for (let e = 0; e < nt; e++) constrained[e] = loaded[e] || fCount[e] > 0 ? 1 : 0;
  const project = (L, e) => {
    const o = e * 3;
    for (let r = 0; r < 6; r++) {
      if (loaded[e]) projBand(L, o, d, sb);
      for (let k = 0; k < fCount[e]; k++) projHalf(L, o, fN[e * 12 + k * 3], fN[e * 12 + k * 3 + 1], fN[e * 12 + k * 3 + 2], so);
      if (tiltOn) projHalf(L, o, 0, 0, 1, st);
    }
  };
  let n = new Float64Array(nt * 3);
  for (let e = 0; e < nt; e++) n[e * 3 + 2] = 1;
  const L = new Float64Array(nt * 3);
  for (let it = 0; it < p.iters; it++) {
    L.set(n);
    const nn = new Float64Array(nt * 3);
    for (let e = 0; e < nt; e++) {
      const o = e * 3;
      let tx = 0, ty = 0, tz = 1, w = p.wUp;
      if (constrained[e]) { project(L, e); tx = L[o]; ty = L[o + 1]; tz = L[o + 2]; w = p.wFid; }
      let ax = w * tx, ay = w * ty, az = w * tz;
      for (let k = adjPtr[e]; k < adjPtr[e + 1]; k++) { const j = adj[k] * 3; ax += n[j]; ay += n[j + 1]; az += n[j + 2]; }
      const m = Math.hypot(ax, ay, az) || 1e-15;
      nn[o] = ax / m; nn[o + 1] = ay / m; nn[o + 2] = az / m;
    }
    n = nn;
  }
  L.set(n);
  for (let e = 0; e < nt; e++) {
    const o = e * 3;
    if (constrained[e]) { project(L, e); n[o] = L[o]; n[o + 1] = L[o + 1]; n[o + 2] = L[o + 2]; }
    if (tiltOn) projHalf(n, o, 0, 0, 1, st);
  }
  return n;
}

// ---------------------------------------------------------------- seam

export function seamShift(mesh, p) {
  const { X, T, nt, lo, hi } = mesh;
  const ax = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, 0];
  const u = [0, 0, 1];
  const a = (p.seamAngle * Math.PI) / 180;
  const e0 = [Math.cos(a), Math.sin(a), 0];
  const e1 = [u[1] * e0[2] - u[2] * e0[1], u[2] * e0[0] - u[0] * e0[2], u[0] * e0[1] - u[1] * e0[0]];
  const S = new Uint8Array(nt * 4);
  let ncross = 0;
  for (let e = 0; e < nt; e++) {
    let ymin = Infinity, ymax = -Infinity, xs = 0;
    const yl = [];
    for (let k = 0; k < 4; k++) {
      const i = T[e * 4 + k];
      const vx = X[i * 3] - ax[0], vy = X[i * 3 + 1] - ax[1], vz = X[i * 3 + 2] - ax[2];
      const y = vx * e1[0] + vy * e1[1] + vz * e1[2];
      xs += vx * e0[0] + vy * e0[1] + vz * e0[2];
      yl.push(y); if (y < ymin) ymin = y; if (y > ymax) ymax = y;
    }
    if (ymin < 0 && ymax >= 0 && xs / 4 > 0) {
      ncross++;
      for (let k = 0; k < 4; k++) S[e * 4 + k] = yl[k] >= 0 ? 1 : 0;
    }
  }
  // share of the vertical axis inside material: a solid part has no hole to wind round
  const NS = 200, hit = new Uint8Array(NS), z0 = lo[2], dz = (hi[2] - lo[2]) / NS;
  for (let e = 0; e < nt; e++) {
    let xmin = Infinity, xmax = -Infinity, ymn = Infinity, ymx = -Infinity, zmn = Infinity, zmx = -Infinity;
    for (let k = 0; k < 4; k++) {
      const i = T[e * 4 + k];
      const x = X[i * 3], y = X[i * 3 + 1], z = X[i * 3 + 2];
      if (x < xmin) xmin = x; if (x > xmax) xmax = x; if (y < ymn) ymn = y; if (y > ymx) ymx = y;
      if (z < zmn) zmn = z; if (z > zmx) zmx = z;
    }
    if (ax[0] < xmin || ax[0] > xmax || ax[1] < ymn || ax[1] > ymx) continue;
    const a0 = T[e * 4] * 3, a1 = T[e * 4 + 1] * 3, a2 = T[e * 4 + 2] * 3, a3 = T[e * 4 + 3] * 3;
    const m = [X[a1] - X[a0], X[a2] - X[a0], X[a3] - X[a0], X[a1 + 1] - X[a0 + 1], X[a2 + 1] - X[a0 + 1], X[a3 + 1] - X[a0 + 1],
      X[a1 + 2] - X[a0 + 2], X[a2 + 2] - X[a0 + 2], X[a3 + 2] - X[a0 + 2]];
    const det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
    if (Math.abs(det) < 1e-18) continue;
    for (let s = Math.max(0, Math.floor((zmn - z0) / dz)); s < NS && z0 + (s + 0.5) * dz <= zmx; s++) {
      if (hit[s]) continue;
      const rx = ax[0] - X[a0], ry = ax[1] - X[a0 + 1], rz = z0 + (s + 0.5) * dz - X[a0 + 2];
      const b1 = (rx * (m[4] * m[8] - m[5] * m[7]) - m[1] * (ry * m[8] - m[5] * rz) + m[2] * (ry * m[7] - m[4] * rz)) / det;
      const b2 = (m[0] * (ry * m[8] - m[5] * rz) - rx * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * rz - ry * m[6])) / det;
      const b3 = (m[0] * (m[4] * rz - ry * m[7]) - m[1] * (m[3] * rz - ry * m[6]) + rx * (m[3] * m[7] - m[4] * m[6])) / det;
      const t = 1e-9;
      if (b1 >= -t && b2 >= -t && b3 >= -t && b1 + b2 + b3 <= 1 + t) hit[s] = 1;
    }
  }
  let nin = 0;
  for (let s = 0; s < NS; s++) nin += hit[s];
  return { S, ncross, axisFrac: nin / NS };
}

// ---------------------------------------------------------------- least-squares field solve (CG)

function buildPattern(mesh, extraNodes) {
  // node-node pattern from tets, plus an optional extra dof coupled to extraNodes
  const { nc, nt, T } = mesh;
  const inc = new Int32Array(nc + 1);
  for (let k = 0; k < nt * 4; k++) inc[T[k] + 1]++;
  for (let i = 0; i < nc; i++) inc[i + 1] += inc[i];
  const tl = new Int32Array(nt * 4), f = inc.slice(0, nc);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) tl[f[T[e * 4 + k]]++] = e;
  const N = nc + (extraNodes ? 1 : 0);
  const rows = new Array(N);
  const stamp = new Int32Array(nc).fill(-1);
  for (let i = 0; i < nc; i++) {
    const r = [];
    for (let k = inc[i]; k < inc[i + 1]; k++) {
      const e = tl[k];
      for (let m = 0; m < 4; m++) { const j = T[e * 4 + m]; if (stamp[j] !== i) { stamp[j] = i; r.push(j); } }
    }
    if (extraNodes && extraNodes[i]) r.push(nc);
    r.sort((a, b) => a - b);
    rows[i] = r;
  }
  if (extraNodes) {
    const r = [];
    for (let i = 0; i < nc; i++) if (extraNodes[i]) r.push(i);
    r.push(nc);
    rows[nc] = r;
  }
  const ptr = new Int32Array(N + 1);
  for (let i = 0; i < N; i++) ptr[i + 1] = ptr[i] + rows[i].length;
  const col = new Int32Array(ptr[N]);
  for (let i = 0; i < N; i++) col.set(rows[i], ptr[i]);
  return { N, ptr, col };
}

function findPos(ptr, col, i, j) {
  let lo = ptr[i], hi = ptr[i + 1] - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1, c = col[m];
    if (c === j) return m;
    if (c < j) lo = m + 1; else hi = m - 1;
  }
  return -1;
}

function cg(ptr, col, val, b, x, tol, maxIt) {
  const n = b.length;
  const diag = new Float64Array(n);
  for (let i = 0; i < n; i++) { const k = findPos(ptr, col, i, i); diag[i] = k >= 0 && val[k] !== 0 ? val[k] : 1; }
  const mv = (v, out) => {
    for (let i = 0; i < n; i++) { let s = 0; for (let k = ptr[i]; k < ptr[i + 1]; k++) s += val[k] * v[col[k]]; out[i] = s; }
  };
  const r = new Float64Array(n), z = new Float64Array(n), pp = new Float64Array(n), Ap = new Float64Array(n);
  mv(x, Ap);
  let bn = 0;
  for (let i = 0; i < n; i++) { r[i] = b[i] - Ap[i]; bn += b[i] * b[i]; }
  bn = Math.sqrt(bn) || 1;
  let rz = 0;
  for (let i = 0; i < n; i++) { z[i] = r[i] / diag[i]; pp[i] = z[i]; rz += r[i] * z[i]; }
  let it = 0, rn = Infinity;
  for (; it < maxIt; it++) {
    mv(pp, Ap);
    let pAp = 0;
    for (let i = 0; i < n; i++) pAp += pp[i] * Ap[i];
    const a = rz / pAp;
    rn = 0;
    for (let i = 0; i < n; i++) { x[i] += a * pp[i]; r[i] -= a * Ap[i]; rn += r[i] * r[i]; }
    rn = Math.sqrt(rn);
    if (rn < tol * bn) break;
    let rzn = 0;
    for (let i = 0; i < n; i++) { z[i] = r[i] / diag[i]; rzn += r[i] * z[i]; }
    const beta = rzn / rz;
    rz = rzn;
    for (let i = 0; i < n; i++) pp[i] = z[i] + beta * pp[i];
  }
  return { iterations: it, relResidual: rn / bn };
}

// minimise sum_e vol*w | grad(G + S*delta) - tgt |^2 with G(pin) = pinValue.
// mode: 'none' | 'free' (solve delta) | 'fixed'
export function solveField(mesh, tgt, wt, S, mode, delta, pin, pinValue, x0) {
  const { nc, nt, T, gN, vol } = mesh;
  let extra = null;
  if (mode === 'free') {
    extra = new Uint8Array(nc);
    for (let e = 0; e < nt; e++) {
      let any = false;
      for (let k = 0; k < 4; k++) if (S[e * 4 + k]) any = true;
      if (any) for (let k = 0; k < 4; k++) extra[T[e * 4 + k]] = 1;
    }
  }
  const { N, ptr, col } = buildPattern(mesh, extra);
  const val = new Float64Array(col.length), b = new Float64Array(N);
  const add = (i, j, v) => { val[findPos(ptr, col, i, j)] += v; };
  const c = new Float64Array(12), cD = new Float64Array(3);
  for (let e = 0; e < nt; e++) {
    const we = vol[e] * (wt ? wt[e] : 1);
    for (let k = 0; k < 12; k++) c[k] = gN[e * 12 + k];
    const tx = tgt[e * 3], ty = tgt[e * 3 + 1], tz = tgt[e * 3 + 2];
    let hasS = false;
    cD[0] = cD[1] = cD[2] = 0;
    if (S && mode !== 'none') for (let a = 0; a < 4; a++) if (S[e * 4 + a]) {
      hasS = true; cD[0] += c[a * 3]; cD[1] += c[a * 3 + 1]; cD[2] += c[a * 3 + 2];
    }
    for (let a = 0; a < 4; a++) {
      const ia = T[e * 4 + a];
      const ca0 = c[a * 3], ca1 = c[a * 3 + 1], ca2 = c[a * 3 + 2];
      for (let bb = 0; bb < 4; bb++) {
        add(ia, T[e * 4 + bb], we * (ca0 * c[bb * 3] + ca1 * c[bb * 3 + 1] + ca2 * c[bb * 3 + 2]));
      }
      b[ia] += we * (ca0 * tx + ca1 * ty + ca2 * tz);
      if (hasS) {
        const cc = we * (ca0 * cD[0] + ca1 * cD[1] + ca2 * cD[2]);
        if (mode === 'free') { add(ia, nc, cc); add(nc, ia, cc); } else b[ia] -= cc * delta;
      }
    }
    if (hasS && mode === 'free') {
      add(nc, nc, we * (cD[0] * cD[0] + cD[1] * cD[1] + cD[2] * cD[2]));
      b[nc] += we * (cD[0] * tx + cD[1] * ty + cD[2] * tz);
    }
  }
  // Dirichlet pin
  for (let k = ptr[pin]; k < ptr[pin + 1]; k++) {
    const j = col[k];
    if (j === pin) continue;
    b[j] -= val[k] * pinValue;
    val[findPos(ptr, col, j, pin)] = 0;
    val[k] = 0;
  }
  val[findPos(ptr, col, pin, pin)] = 1;
  b[pin] = pinValue;
  const x = new Float64Array(N);
  if (x0) x.set(x0.subarray(0, Math.min(N, x0.length)));
  x[pin] = pinValue;
  const info = cg(ptr, col, val, b, x, 1e-11, 40000);
  return { G: x.subarray(0, nc), delta: mode === 'free' ? x[nc] : mode === 'fixed' ? delta : 0, info };
}

// ---------------------------------------------------------------- layers (marching tets, welded per layer)

const LONE_OTHERS = [[1, 2, 3], [0, 2, 3], [0, 1, 3], [0, 1, 2]];

function levelBuckets(nt, Ge, levels) {
  const nL = levels.length;
  const c0 = levels[0], step = nL > 1 ? levels[1] - levels[0] : 1;
  let uniform = true;
  for (let k = 2; k < nL; k++) if (Math.abs(levels[k] - levels[k - 1] - step) > 1e-9 * Math.max(1, Math.abs(step))) { uniform = false; break; }
  // first level >= g (binary search), for unevenly spaced levels
  const lower = (g) => { let lo = 0, hi = nL; while (lo < hi) { const m = (lo + hi) >> 1; if (levels[m] < g) lo = m + 1; else hi = m; } return lo; };
  const cnt = new Int32Array(nL + 1);
  const range = new Int32Array(nt * 2);
  for (let e = 0; e < nt; e++) {
    let mn = Infinity, mx = -Infinity;
    for (let k = 0; k < 4; k++) { const g = Ge[e * 4 + k]; if (g < mn) mn = g; if (g > mx) mx = g; }
    // widened by one level each side; the marching step re-checks the crossing exactly
    let k0, k1;
    if (uniform) { k0 = Math.ceil((mn - c0) / step) - 1; k1 = Math.floor((mx - c0) / step) + 1; }
    else { k0 = lower(mn) - 1; k1 = lower(mx); }
    k0 = Math.max(k0, 0); k1 = Math.min(k1, nL - 1);
    range[e * 2] = k0; range[e * 2 + 1] = k1;
    for (let k = k0; k <= k1; k++) cnt[k + 1]++;
  }
  for (let k = 0; k < nL; k++) cnt[k + 1] += cnt[k];
  const list = new Int32Array(cnt[nL]), f = cnt.slice(0, nL);
  for (let e = 0; e < nt; e++) for (let k = range[e * 2]; k <= range[e * 2 + 1]; k++) list[f[k]++] = e;
  return { ptr: cnt, list };
}

export function extractLayers(mesh, Ge, S, levels, fields) {
  // fields: { P: Float64Array(nc), Nn: Float64Array(nc*3), gm: Float64Array(nc) }
  const { X, T, nt } = mesh;
  const nL = levels.length;
  const { ptr, list } = levelBuckets(nt, Ge, levels);
  const pos = [], nrm = [], pv = [], gmv = [], tri = [], tetOfTri = [], onSkinEdge = [];
  const vStart = new Int32Array(nL + 1), tStart = new Int32Array(nL + 1);
  const nc = mesh.nc;
  for (let L = 0; L < nL; L++) {
    const c = levels[L];
    const vmap = new Map();
    let nv = 0;
    const vertex = (e, a, b) => {
      const ia = T[e * 4 + a], ib = T[e * 4 + b];
      const sa = S ? S[e * 4 + a] : 0, sb = S ? S[e * 4 + b] : 0;
      let i = ia, j = ib, si = sa, sj = sb, ga = Ge[e * 4 + a], gb = Ge[e * 4 + b];
      if (ia > ib) { i = ib; j = ia; si = sb; sj = sa; }
      const key = ((i * nc + j) * 4 + si * 2 + sj);
      let v = vmap.get(key);
      if (v !== undefined) return v;
      const t = (c - ga) / (gb - ga || 1e-15);
      pos.push(X[ia * 3] + t * (X[ib * 3] - X[ia * 3]), X[ia * 3 + 1] + t * (X[ib * 3 + 1] - X[ia * 3 + 1]),
        X[ia * 3 + 2] + t * (X[ib * 3 + 2] - X[ia * 3 + 2]));
      let nx = fields.Nn[ia * 3] + t * (fields.Nn[ib * 3] - fields.Nn[ia * 3]);
      let ny = fields.Nn[ia * 3 + 1] + t * (fields.Nn[ib * 3 + 1] - fields.Nn[ia * 3 + 1]);
      let nz = fields.Nn[ia * 3 + 2] + t * (fields.Nn[ib * 3 + 2] - fields.Nn[ia * 3 + 2]);
      const m = Math.hypot(nx, ny, nz) || 1;
      nrm.push(nx / m, ny / m, nz / m);
      pv.push(fields.P[ia] + t * (fields.P[ib] - fields.P[ia]));
      gmv.push(fields.gm[ia] + t * (fields.gm[ib] - fields.gm[ia]));
      v = nv++;
      vmap.set(key, v);
      return v;
    };
    const base = vStart[L] = pos.length / 3;
    tStart[L] = tri.length / 3;
    // emit a triangle wound so its normal points up the layer field (consistent shading)
    const emit = (e, a, b, c) => {
      let gx = 0, gy = 0, gz = 0;
      for (let q = 0; q < 4; q++) {
        const g = Ge[e * 4 + q];
        gx += mesh.gN[e * 12 + q * 3] * g; gy += mesh.gN[e * 12 + q * 3 + 1] * g; gz += mesh.gN[e * 12 + q * 3 + 2] * g;
      }
      const ux = pos[b * 3] - pos[a * 3], uy = pos[b * 3 + 1] - pos[a * 3 + 1], uz = pos[b * 3 + 2] - pos[a * 3 + 2];
      const vx = pos[c * 3] - pos[a * 3], vy = pos[c * 3 + 1] - pos[a * 3 + 1], vz = pos[c * 3 + 2] - pos[a * 3 + 2];
      const d = (uy * vz - uz * vy) * gx + (uz * vx - ux * vz) * gy + (ux * vy - uy * vx) * gz;
      if (d < 0) tri.push(a, c, b); else tri.push(a, b, c);
      tetOfTri.push(e);
    };
    for (let k = ptr[L]; k < ptr[L + 1]; k++) {
      const e = list[k];
      let mask = 0, cnt = 0;
      for (let q = 0; q < 4; q++) if (Ge[e * 4 + q] > c) { mask |= 1 << q; cnt++; }
      if (cnt === 1 || cnt === 3) {
        let lone = 0;
        for (let q = 0; q < 4; q++) if (((mask >> q) & 1) === (cnt === 1 ? 1 : 0)) { lone = q; break; }
        const o = LONE_OTHERS[lone];
        emit(e, base + vertex(e, lone, o[0]), base + vertex(e, lone, o[1]), base + vertex(e, lone, o[2]));
      } else if (cnt === 2) {
        const ab = [], be = [];
        for (let q = 0; q < 4; q++) ((mask >> q) & 1 ? ab : be).push(q);
        const v0 = base + vertex(e, ab[0], be[0]), v1 = base + vertex(e, ab[0], be[1]);
        const v2 = base + vertex(e, ab[1], be[1]), v3 = base + vertex(e, ab[1], be[0]);
        emit(e, v0, v1, v2);
        emit(e, v0, v2, v3);
      }
    }
  }
  vStart[nL] = pos.length / 3; tStart[nL] = tri.length / 3;
  return {
    pos: Float32Array.from(pos), nrm: Float32Array.from(nrm), P: Float64Array.from(pv), gm: Float32Array.from(gmv),
    tri: Uint32Array.from(tri), tetOfTri: Int32Array.from(tetOfTri), vStart, tStart, levels: Float64Array.from(levels),
  };
}

// ---------------------------------------------------------------- stage 2b: bead paths

function diffuseDirections(mesh, d, loaded, iters) {
  const { nt, adjPtr, adj } = mesh;
  let anyLoaded = false;
  for (let e = 0; e < nt; e++) if (loaded[e]) { anyLoaded = true; break; }
  const out = Float64Array.from(d);
  if (!anyLoaded) { for (let e = 0; e < nt; e++) { out[e * 3] = 1; out[e * 3 + 1] = 0; out[e * 3 + 2] = 0; } return out; }
  for (let it = 0; it < iters; it++) {
    const prev = Float64Array.from(out);
    for (let e = 0; e < nt; e++) {
      if (loaded[e]) continue;
      const o = e * 3;
      let ax = 0.25 * prev[o], ay = 0.25 * prev[o + 1], az = 0.25 * prev[o + 2];
      for (let k = adjPtr[e]; k < adjPtr[e + 1]; k++) {
        const j = adj[k] * 3;
        const s = prev[j] * prev[o] + prev[j + 1] * prev[o + 1] + prev[j + 2] * prev[o + 2] >= 0 ? 1 : -1;
        ax += s * prev[j]; ay += s * prev[j + 1]; az += s * prev[j + 2];
      }
      const m = Math.hypot(ax, ay, az);
      if (m > 1e-12) { out[o] = ax / m; out[o + 1] = ay / m; out[o + 2] = az / m; }
    }
  }
  return out;
}

function orientField(mesh, q, w = null) {
  // make the line field q sign-consistent across face neighbours. With weights w (element stress), the
  // orientation spreads from the most stressed element along the strongest links first (a maximum spanning
  // tree), so any seam where the signs cannot agree falls in lightly loaded material, not at a hot spot.
  const { nt, adjPtr, adj } = mesh;
  const seen = new Uint8Array(nt);
  if (!w) {
    const queue = new Int32Array(nt);
    for (let s = 0; s < nt; s++) {
      if (seen[s]) continue;
      let h = 0, t = 0;
      queue[t++] = s; seen[s] = 1;
      while (h < t) {
        const e = queue[h++];
        for (let k = adjPtr[e]; k < adjPtr[e + 1]; k++) {
          const j = adj[k];
          if (seen[j]) continue;
          seen[j] = 1;
          if (q[j * 3] * q[e * 3] + q[j * 3 + 1] * q[e * 3 + 1] + q[j * 3 + 2] * q[e * 3 + 2] < 0) {
            q[j * 3] = -q[j * 3]; q[j * 3 + 1] = -q[j * 3 + 1]; q[j * 3 + 2] = -q[j * 3 + 2];
          }
          queue[t++] = j;
        }
      }
    }
    return;
  }
  // binary max-heap of [weight, from, to]
  const hw = [], hf = [], ht = [];
  const push = (wt, f, to) => {
    let i = hw.length;
    hw.push(wt); hf.push(f); ht.push(to);
    while (i > 0) {
      const pa = (i - 1) >> 1;
      if (hw[pa] >= hw[i]) break;
      [hw[pa], hw[i]] = [hw[i], hw[pa]]; [hf[pa], hf[i]] = [hf[i], hf[pa]]; [ht[pa], ht[i]] = [ht[i], ht[pa]];
      i = pa;
    }
  };
  const pop = () => {
    const top = [hw[0], hf[0], ht[0]];
    const lw = hw.pop(), lf = hf.pop(), lt = ht.pop();
    if (hw.length) {
      hw[0] = lw; hf[0] = lf; ht[0] = lt;
      let i = 0;
      for (;;) {
        const a = 2 * i + 1, b = a + 1;
        let m = i;
        if (a < hw.length && hw[a] > hw[m]) m = a;
        if (b < hw.length && hw[b] > hw[m]) m = b;
        if (m === i) break;
        [hw[m], hw[i]] = [hw[i], hw[m]]; [hf[m], hf[i]] = [hf[i], hf[m]]; [ht[m], ht[i]] = [ht[i], ht[m]];
        i = m;
      }
    }
    return top;
  };
  const order = Array.from({ length: nt }, (_, i) => i).sort((a, b) => w[b] - w[a]);
  const grow = (e) => {
    for (let k = adjPtr[e]; k < adjPtr[e + 1]; k++) {
      const j = adj[k];
      if (seen[j]) continue;
      const c = Math.abs(q[j * 3] * q[e * 3] + q[j * 3 + 1] * q[e * 3 + 1] + q[j * 3 + 2] * q[e * 3 + 2]);
      push(Math.min(w[e], w[j]) * c, e, j);
    }
  };
  for (const s of order) {
    if (seen[s]) continue;
    seen[s] = 1;
    grow(s);
    while (hw.length) {
      const [, e, j] = pop();
      if (seen[j]) continue;
      seen[j] = 1;
      if (q[j * 3] * q[e * 3] + q[j * 3 + 1] * q[e * 3 + 1] + q[j * 3 + 2] * q[e * 3 + 2] < 0) {
        q[j * 3] = -q[j * 3]; q[j * 3 + 1] = -q[j * 3 + 1]; q[j * 3 + 2] = -q[j * 3 + 2];
      }
      grow(j);
    }
  }
}

function nodalAverage(mesh, perTet, dim) {
  const { nc, nt, T, vol } = mesh;
  const acc = new Float64Array(nc * dim), wsum = new Float64Array(nc);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) {
    const i = T[e * 4 + k];
    wsum[i] += vol[e];
    for (let c = 0; c < dim; c++) acc[i * dim + c] += vol[e] * perTet[e * dim + c];
  }
  for (let i = 0; i < nc; i++) for (let c = 0; c < dim; c++) acc[i * dim + c] /= wsum[i] || 1;
  return acc;
}

// 2-adic valuation of an integer (number of times it divides by 2); 99 for zero
const v2 = (j) => {
  if (j === 0) return 99;
  j = Math.abs(j);
  let k = 0;
  while ((j & 1) === 0) { j >>= 1; k++; }
  return k;
};

// boundary edges of one layer (edges used by one triangle only), as vertex pairs
function outlineEdges(tri, v0, nv, t0, t1) {
  const cnt = new Map();
  for (let t = t0; t < t1; t++) {
    for (let k = 0; k < 3; k++) {
      const a = tri[t * 3 + k] - v0, b = tri[t * 3 + ((k + 1) % 3)] - v0;
      const key = Math.min(a, b) * nv + Math.max(a, b);
      cnt.set(key, (cnt.get(key) || 0) + 1);
    }
  }
  const be = [];
  for (const [key, c] of cnt) if (c === 1) be.push(Math.floor(key / nv) + v0, (key % nv) + v0);
  return be;
}

// distance from each vertex of one layer to the layer outline (its boundary edges), capped at dmax
function outlineDistance(pos, be, v0, nv, dmax) {
  const D = new Float64Array(nv).fill(dmax);
  if (!be.length) return D;
  const h = dmax, grid = new Map();
  const cell = (x, y, z) => `${Math.floor(x / h)},${Math.floor(y / h)},${Math.floor(z / h)}`;
  for (let k = 0; k < be.length; k += 2) {
    const a = be[k], b = be[k + 1];
    const lo = [0, 1, 2].map((c) => Math.floor(Math.min(pos[a * 3 + c], pos[b * 3 + c]) / h));
    const hi = [0, 1, 2].map((c) => Math.floor(Math.max(pos[a * 3 + c], pos[b * 3 + c]) / h));
    for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let m = lo[2]; m <= hi[2]; m++) {
      const key = `${i},${j},${m}`;
      let list = grid.get(key);
      if (!list) grid.set(key, (list = []));
      list.push(k);
    }
  }
  for (let v = 0; v < nv; v++) {
    const o = (v + v0) * 3, px = pos[o], py = pos[o + 1], pz = pos[o + 2];
    const ci = Math.floor(px / h), cj = Math.floor(py / h), cm = Math.floor(pz / h);
    let best = dmax;
    for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++) for (let m = cm - 1; m <= cm + 1; m++) {
      const list = grid.get(`${i},${j},${m}`);
      if (!list) continue;
      for (const k of list) {
        const a = be[k] * 3, b = be[k + 1] * 3;
        const ex = pos[b] - pos[a], ey = pos[b + 1] - pos[a + 1], ez = pos[b + 2] - pos[a + 2];
        const L2 = ex * ex + ey * ey + ez * ez || 1e-30;
        let s = ((px - pos[a]) * ex + (py - pos[a + 1]) * ey + (pz - pos[a + 2]) * ez) / L2;
        s = s < 0 ? 0 : s > 1 ? 1 : s;
        const d = Math.hypot(px - pos[a] - s * ex, py - pos[a + 1] - s * ey, pz - pos[a + 2] - s * ez);
        if (d < best) best = d;
      }
    }
    D[v] = best;
  }
  return D;
}

// Bead widths that tile the layer: from each bead point, look sideways (perpendicular to the bead, in the
// layer) for the nearest other bead or the layer outline. A neighbouring bead's gap is shared half and half;
// the gap to the outline belongs to this bead. Width = left share + right share, 0.6 to 1.5 bead widths.
function fitWidths(pts, nrm, width, pathStart, p0, pos, be, bead) {
  const p1 = pts.length / 3;
  if (p1 <= p0) return;
  const R = 1.5 * bead, h = 1.0, grid = new Map();
  const segs = [];  // [x0,y0,z0,x1,y1,z1, path, i0, kind(0 bead, 1 outline)]
  let k0 = 0;
  while (k0 + 1 < pathStart.length && pathStart[k0 + 1] <= p0) k0++;
  const pathOf = new Int32Array(p1 - p0);
  for (let k = k0; k + 1 < pathStart.length; k++) {
    for (let i = Math.max(pathStart[k], p0); i < pathStart[k + 1]; i++) pathOf[i - p0] = k;
    for (let i = Math.max(pathStart[k], p0) + 1; i < pathStart[k + 1]; i++) segs.push([i - 1, i, k, 0]);
  }
  for (let q = 0; q < be.length; q += 2) segs.push([be[q], be[q + 1], -1, 1]);
  const P = (sg, e) => (sg[3] ? pos : pts);
  segs.forEach((sg, idx) => {
    const A = P(sg), a = sg[0] * 3, b = sg[1] * 3;
    const lo = [0, 1, 2].map((c) => Math.floor((Math.min(A[a + c], A[b + c]) - R) / h));
    const hi = [0, 1, 2].map((c) => Math.floor((Math.max(A[a + c], A[b + c]) + R) / h));
    for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let m = lo[2]; m <= hi[2]; m++) {
      const key = `${i},${j},${m}`;
      let l = grid.get(key);
      if (!l) grid.set(key, (l = []));
      l.push(idx);
    }
  });
  const out = new Float64Array(p1 - p0);
  for (let i = p0; i < p1; i++) {
    const k = pathOf[i - p0], s0 = pathStart[k], s1 = pathStart[k + 1] - 1;
    const ia = Math.max(s0, i - 1), ib = Math.min(s1, i + 1);
    let tx = pts[ib * 3] - pts[ia * 3], ty = pts[ib * 3 + 1] - pts[ia * 3 + 1], tz = pts[ib * 3 + 2] - pts[ia * 3 + 2];
    const tl = Math.hypot(tx, ty, tz);
    if (tl < 1e-9) { out[i - p0] = width[i]; continue; }
    tx /= tl; ty /= tl; tz /= tl;
    const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    let sx = ny * tz - nz * ty, sy = nz * tx - nx * tz, sz = nx * ty - ny * tx;
    const sl = Math.hypot(sx, sy, sz) || 1;
    sx /= sl; sy /= sl; sz /= sl;
    const ox = pts[i * 3], oy = pts[i * 3 + 1], oz = pts[i * 3 + 2];
    const share = [R / 2, R / 2];
    const list = grid.get(`${Math.floor(ox / h)},${Math.floor(oy / h)},${Math.floor(oz / h)}`) || [];
    for (const idx of list) {
      const sg = segs[idx];
      if (sg[2] === k && Math.min(Math.abs(sg[0] - i), Math.abs(sg[1] - i)) <= 3) continue;
      const A = P(sg), a = sg[0] * 3, b = sg[1] * 3;
      // segment in the local frame (u along the bead, v sideways)
      const ax = A[a] - ox, ay = A[a + 1] - oy, az = A[a + 2] - oz, bx = A[b] - ox, by = A[b + 1] - oy, bz = A[b + 2] - oz;
      const ua = ax * tx + ay * ty + az * tz, va = ax * sx + ay * sy + az * sz;
      const ub = bx * tx + by * ty + bz * tz, vb = bx * sx + by * sy + bz * sz;
      if ((ua > 0) === (ub > 0) && ua !== 0 && ub !== 0) continue;
      const v = ua === ub ? Math.min(Math.abs(va), Math.abs(vb)) * Math.sign(va) : va + (vb - va) * (0 - ua) / (ub - ua);
      const d = Math.abs(v);
      if (d < 1e-6 || d > R) continue;
      const side = v > 0 ? 0 : 1, sh = sg[3] ? d : d / 2;
      if (sh < share[side]) share[side] = sh;
    }
    out[i - p0] = Math.max(0.6 * bead, Math.min(1.5 * bead, share[0] + share[1]));
  }
  for (let i = p0; i < p1; i++) width[i] = out[i - p0];
}

// Bead paths on each layer: contour lines of the path field P, one bead apart.
// Gap fill: where contours drift apart (spacing ratio r = 1 / |grad P| above 1.4) extra contours are
// laid between them at half, quarter or eighth steps; where they bunch (r below 0.7) every second or
// fourth contour is dropped. Each bead takes the width of its local spacing, 0.7 to 1.4 bead widths.
// Inserted beads shorter than minFrag mm are dropped. Walls: opt.walls loops following the layer outline
// (holes included); the infill is clipped where it would run into them.
export function beadPaths(layers, bead, P0, loadedTet, dTet, opt = {}) {
  // dTet: element bead direction (nt*3); gives each segment's angle to the load in loaded tets
  const { pos, nrm, P, gm, tri, vStart, tStart, tetOfTri } = layers;
  const F = opt.fill === false ? 0 : 3, nWalls = opt.walls || 0, minFrag = opt.minFrag ?? 4;
  const Dc = nWalls * bead, dmax = Dc + 3;
  const levelOf = (r) => (F ? Math.max(-2, Math.min(F, Math.ceil(Math.log2(r / 1.4)))) : 0);
  const step = bead / 2 ** F;
  const nL = vStart.length - 1;
  const pts = [], nrmOut = [], thick = [], width = [], ptLoaded = [], ptAngle = [], ptTet = [], pathStart = [0], pathLayer = [], pathKind = [];
  const segAng = [], segLen = [];
  let cur = null, totalLen = 0, areaFill = 0;
  for (let L = 0; L < nL; L++) {
    const v0 = vStart[L], nv = vStart[L + 1] - v0, t0 = tStart[L], t1 = tStart[L + 1];
    if (nv === 0) continue;
    // spacing ratio per vertex, from the surface gradient of P, smoothed
    const rV = new Float64Array(nv), aV = new Float64Array(nv), rT = new Float64Array(t1 - t0), aT = new Float64Array(t1 - t0);
    for (let t = t0; t < t1; t++) {
      const ia = tri[t * 3], ib = tri[t * 3 + 1], ic = tri[t * 3 + 2];
      const ux = pos[ib * 3] - pos[ia * 3], uy = pos[ib * 3 + 1] - pos[ia * 3 + 1], uz = pos[ib * 3 + 2] - pos[ia * 3 + 2];
      const wx = pos[ic * 3] - pos[ia * 3], wy = pos[ic * 3 + 1] - pos[ia * 3 + 1], wz = pos[ic * 3 + 2] - pos[ia * 3 + 2];
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const A2 = Math.hypot(nx, ny, nz);
      let g = 1;
      if (A2 > 1e-12) {
        nx /= A2; ny /= A2; nz /= A2;
        let gx = 0, gy = 0, gz = 0;
        const vs = [ia, ib, ic];
        for (let i = 0; i < 3; i++) {
          const p1 = vs[(i + 1) % 3], p2 = vs[(i + 2) % 3];
          const ex = pos[p2 * 3] - pos[p1 * 3], ey = pos[p2 * 3 + 1] - pos[p1 * 3 + 1], ez = pos[p2 * 3 + 2] - pos[p1 * 3 + 2];
          const pv = P[vs[i]] / A2;
          gx += (ny * ez - nz * ey) * pv; gy += (nz * ex - nx * ez) * pv; gz += (nx * ey - ny * ex) * pv;
        }
        g = Math.hypot(gx, gy, gz);
      }
      rT[t - t0] = 1 / Math.max(g, 1 / 64);
      aT[t - t0] = A2 / 2;
    }
    const rRaw = Float64Array.from(rT);
    for (let it = 0; it < 4; it++) {
      rV.fill(0); aV.fill(0);
      for (let t = t0; t < t1; t++) for (let k = 0; k < 3; k++) {
        const v = tri[t * 3 + k] - v0;
        rV[v] += rT[t - t0] * aT[t - t0]; aV[v] += aT[t - t0];
      }
      for (let v = 0; v < nv; v++) rV[v] = aV[v] > 0 ? rV[v] / aV[v] : 1;
      for (let t = t0; t < t1; t++) rT[t - t0] = (rV[tri[t * 3] - v0] + rV[tri[t * 3 + 1] - v0] + rV[tri[t * 3 + 2] - v0]) / 3;
    }
    // plain infill where the bead field is weak (spacing ratio above rFall): straight lines at +45 / -45
    const rFall = opt.fallback ?? 0, Qv = rFall ? new Float64Array(nv) : null;
    if (Qv) {
      const c = Math.SQRT1_2, sg = L % 2 ? -1 : 1;
      for (let v = 0; v < nv; v++) Qv[v] = (pos[(v + v0) * 3] + sg * pos[(v + v0) * 3 + 1]) * c;
    }
    const be = outlineEdges(tri, v0, nv, t0, t1);
    const Dv = nWalls ? outlineDistance(pos, be, v0, nv, dmax) : null;
    const layerPt0 = pts.length / 3;

    const pointKey = new Map();
    const pP = [], pN = [], pT = [], pW = [], pD = [], pKind = [], pLevel = [], pL = [], nb1 = [], nb2 = [], te1 = [], te2 = [];
    const numericKey = nv * nv * 3e5 < 2 ** 52;
    const push = (x, y, z, nx, ny, nz, th, w, d, kind, lev) => {
      pP.push(x, y, z); pN.push(nx, ny, nz); pT.push(th); pW.push(w); pD.push(d); pKind.push(kind); pLevel.push(lev);
      pL.push(0); nb1.push(-1); nb2.push(-1); te1.push(-1); te2.push(-1);
      return pLevel.length - 1;
    };
    // point where field Fv crosses val on edge a-b; keyed so neighbouring triangles share it
    const ip = (a, b, l, val, Fv, fo, kind, lev) => {
      const u = Math.min(a, b), w = Math.max(a, b);
      const key = numericKey ? ((u - v0) * nv + (w - v0)) * 300000 + l : `${u},${w},${l}`;
      let id = pointKey.get(key);
      if (id !== undefined) return id;
      const fa = Fv[a - fo], fb = Fv[b - fo];
      const t = (val - fa) / (fb - fa || 1e-15);
      let nx = nrm[a * 3] + t * (nrm[b * 3] - nrm[a * 3]), ny = nrm[a * 3 + 1] + t * (nrm[b * 3 + 1] - nrm[a * 3 + 1]),
        nz = nrm[a * 3 + 2] + t * (nrm[b * 3 + 2] - nrm[a * 3 + 2]);
      const m = Math.hypot(nx, ny, nz) || 1;
      const d = Dv ? Dv[a - v0] + t * (Dv[b - v0] - Dv[a - v0]) : dmax;
      id = push(pos[a * 3] + t * (pos[b * 3] - pos[a * 3]), pos[a * 3 + 1] + t * (pos[b * 3 + 1] - pos[a * 3 + 1]),
        pos[a * 3 + 2] + t * (pos[b * 3 + 2] - pos[a * 3 + 2]), nx / m, ny / m, nz / m, gm[a] + t * (gm[b] - gm[a]),
        kind === 2 ? bead : 0, d, kind, lev);
      pointKey.set(key, id);
      return id;
    };
    const lerpPt = (i, j, s) => {
      const q = (arr, k) => arr[i * 3 + k] + s * (arr[j * 3 + k] - arr[i * 3 + k]);
      return push(q(pP, 0), q(pP, 1), q(pP, 2), q(pN, 0), q(pN, 1), q(pN, 2), pT[i] + s * (pT[j] - pT[i]),
        pW[i] + s * (pW[j] - pW[i]), Dc, pKind[i], pLevel[i]);
    };
    const link = (a, b, e) => {
      if (nb1[a] < 0) { nb1[a] = b; te1[a] = e; } else { nb2[a] = b; te2[a] = e; }
      if (nb1[b] < 0) { nb1[b] = a; te1[b] = e; } else { nb2[b] = a; te2[b] = e; }
    };
    const segTet = (a, b) => (nb1[a] === b ? te1[a] : te2[a]);
    // one contour segment of field Fv at value val inside triangle t
    const cross = (t, Fv, fo, val, l, kind, lev) => {
      const a = tri[t * 3], b = tri[t * 3 + 1], c = tri[t * 3 + 2];
      const sa = Fv[a - fo] > val, sb = Fv[b - fo] > val, sc = Fv[c - fo] > val;
      const ns = sa + sb + sc;
      if (ns === 0 || ns === 3) return null;
      let lone, o1, o2;
      if (sa !== sb && sa !== sc) { lone = a; o1 = b; o2 = c; }
      else if (sb !== sa && sb !== sc) { lone = b; o1 = c; o2 = a; }
      else { lone = c; o1 = a; o2 = b; }
      const i1 = ip(lone, o1, l, val, Fv, fo, kind, lev), i2 = ip(lone, o2, l, val, Fv, fo, kind, lev);
      return i1 !== i2 ? [i1, i2] : null;
    };
    for (let t = t0; t < t1; t++) {
      const a = tri[t * 3], b = tri[t * 3 + 1], c = tri[t * 3 + 2];
      const e = tetOfTri[t], ld = loadedTet && loadedTet[e];
      // walls
      for (let k = 0; k < nWalls; k++) {
        const val = (k + 0.5) * bead;
        const sg = cross(t, Dv, v0, val, 290000 + k, 2, -1e6 + k);
        if (sg) { link(sg[0], sg[1], e); if (ld) pL[sg[0]] = pL[sg[1]] = 1; }
      }
      // infill
      if (Dv && Dv[a - v0] < Dc && Dv[b - v0] < Dc && Dv[c - v0] < Dc) continue;
      const segs = [];
      if (Qv && rT[t - t0] > rFall) {
        const qa = Qv[a - v0], qb = Qv[b - v0], qc = Qv[c - v0];
        const q0 = Math.ceil(Math.min(qa, qb, qc) / bead), q1 = Math.floor(Math.max(qa, qb, qc) / bead);
        for (let q = q0; q <= q1; q++) {
          const sg = cross(t, Qv, v0, q * bead, 250000 + q, 3, 5e5 + q);
          if (sg) { if (bead > pW[sg[0]]) pW[sg[0]] = bead; if (bead > pW[sg[1]]) pW[sg[1]] = bead; segs.push(sg); }
        }
      } else {
      const pa = P[a], pb = P[b], pc = P[c];
      const mn = Math.min(pa, pb, pc), mx = Math.max(pa, pb, pc);
      const mt = levelOf(rT[t - t0]), need = F - mt, stride = 2 ** Math.max(need, 0), dj = step * stride;
      // exact spacing of contours in this triangle, as a bead width
      const wt = bead * Math.max(0.7, Math.min(1.45, rRaw[t - t0] / 2 ** mt));
      const k0 = Math.ceil((mn - P0) / dj), k1 = Math.floor((mx - P0) / dj);
      for (let kk = k0; kk <= k1; kk++) {
        const j = kk * stride, val = P0 + j * step;
        if (!(val >= mn && val < mx)) continue;
        const sg = cross(t, P, 0, val, j + 100000, v2(j) >= F ? 0 : 1, j);
        if (!sg) continue;
        if (wt > pW[sg[0]]) pW[sg[0]] = wt;
        if (wt > pW[sg[1]]) pW[sg[1]] = wt;
        segs.push(sg);
      }
      }
      for (const sg of segs) {
        let [i1, i2] = sg;
        if (Dv) {
          const d1 = pD[i1], d2 = pD[i2];
          if (d1 < Dc && d2 < Dc) continue;
          if (d1 < Dc) i1 = lerpPt(i1, i2, (Dc - d1) / (d2 - d1));
          else if (d2 < Dc) i2 = lerpPt(i1, i2, (d1 - Dc) / (d1 - d2));
        }
        link(i1, i2, e);
        if (ld) { pL[i1] = 1; pL[i2] = 1; }
      }
    }
    // chain into polylines
    const np = pLevel.length;
    const used = new Uint8Array(np);
    const polys = [];
    const walk = (start) => {
      const seq = [start];
      used[start] = 1;
      let prev = -1, at = start;
      for (;;) {
        const nx = nb1[at] !== prev && nb1[at] >= 0 && !used[nb1[at]] ? nb1[at]
          : nb2[at] !== prev && nb2[at] >= 0 && !used[nb2[at]] ? nb2[at] : -1;
        if (nx < 0) break;
        used[nx] = 1; seq.push(nx); prev = at; at = nx;
      }
      return seq;
    };
    for (let i = 0; i < np; i++) if (!used[i] && (nb1[i] < 0 || nb2[i] < 0)) polys.push(walk(i));
    for (let i = 0; i < np; i++) if (!used[i]) { const s = walk(i); s.push(s[0]); polys.push(s); }
    const plen = (poly) => {
      let s = 0;
      for (let k = 1; k < poly.length; k++) {
        const i = poly[k], j = poly[k - 1];
        s += Math.hypot(pP[i * 3] - pP[j * 3], pP[i * 3 + 1] - pP[j * 3 + 1], pP[i * 3 + 2] - pP[j * 3 + 2]);
      }
      return s;
    };
    // walls first, then infill by level, nearest end first
    polys.sort((A, B) => pLevel[A[0]] - pLevel[B[0]]);
    for (const poly of polys) {
      if (poly.length < 2) continue;
      if (pKind[poly[0]] === 1 && plen(poly) < minFrag) continue;
      if (cur) {
        const s = poly[0], e = poly[poly.length - 1];
        const ds = (pP[s * 3] - cur[0]) ** 2 + (pP[s * 3 + 1] - cur[1]) ** 2 + (pP[s * 3 + 2] - cur[2]) ** 2;
        const de = (pP[e * 3] - cur[0]) ** 2 + (pP[e * 3 + 1] - cur[1]) ** 2 + (pP[e * 3 + 2] - cur[2]) ** 2;
        if (de < ds) poly.reverse();
      }
      let a0 = 255;
      for (let k = 0; k < poly.length; k++) {
        const i = poly[k];
        pts.push(pP[i * 3], pP[i * 3 + 1], pP[i * 3 + 2]);
        nrmOut.push(pN[i * 3], pN[i * 3 + 1], pN[i * 3 + 2]);
        thick.push(pT[i]);
        width.push(pW[i]);
        ptLoaded.push(pL[i]);
        ptAngle.push(255);
        ptTet.push(-1);
        if (k) {
          const j = poly[k - 1];
          const sx = pP[i * 3] - pP[j * 3], sy = pP[i * 3 + 1] - pP[j * 3 + 1], sz = pP[i * 3 + 2] - pP[j * 3 + 2];
          const len = Math.hypot(sx, sy, sz);
          totalLen += len;
          areaFill += len * 0.5 * (pW[i] + pW[j]);
          const e = segTet(j, i);
          ptTet[ptTet.length - 1] = e;
          if (dTet && e >= 0 && loadedTet && loadedTet[e] && len > 1e-9) {
            const c = Math.abs(sx * dTet[e * 3] + sy * dTet[e * 3 + 1] + sz * dTet[e * 3 + 2]) / len;
            const ang = (Math.acos(Math.min(1, c)) * 180) / Math.PI;
            segAng.push(ang); segLen.push(len);
            ptAngle[ptAngle.length - 1] = Math.round(ang);
            if (k === 1) a0 = Math.round(ang);
          }
        }
      }
      if (poly.length > 1) { ptAngle[ptAngle.length - poly.length] = a0; ptTet[ptTet.length - poly.length] = ptTet[ptTet.length - poly.length + 1]; }
      const last = poly[poly.length - 1];
      cur = [pP[last * 3], pP[last * 3 + 1], pP[last * 3 + 2]];
      pathStart.push(pts.length / 3);
      pathLayer.push(L);
      pathKind.push(pKind[poly[0]]);
    }
    if (opt.fitWidth !== false) fitWidths(pts, nrmOut, width, pathStart, layerPt0, pos, be, bead);
  }
  areaFill = 0;
  for (let k = 0; k + 1 < pathStart.length; k++) for (let i = pathStart[k] + 1; i < pathStart[k + 1]; i++) {
    areaFill += Math.hypot(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2], pts[i * 3 + 2] - pts[i * 3 - 1]) * 0.5 * (width[i] + width[i - 1]);
  }
  return {
    pts: Float32Array.from(pts), nrm: Float32Array.from(nrmOut), thick: Float32Array.from(thick), width: Float32Array.from(width),
    ptLoaded: Uint8Array.from(ptLoaded), ptAngle: Uint8Array.from(ptAngle), ptTet: Int32Array.from(ptTet), pathStart: Int32Array.from(pathStart),
    pathLayer: Int32Array.from(pathLayer), pathKind: Uint8Array.from(pathKind), length: totalLen, areaFill,
    beadAngle: weightedPercentiles(segAng, segLen, [50, 90]),
  };
}

// length-weighted percentiles of values v (weights w); null when empty
function weightedPercentiles(v, w, pcts) {
  if (!v.length) return pcts.map(() => null);
  const idx = v.map((_, i) => i).sort((a, b) => v[a] - v[b]);
  let tot = 0;
  for (const x of w) tot += x;
  return pcts.map((pc) => {
    let acc = 0;
    for (const i of idx) { acc += w[i]; if (acc >= (tot * pc) / 100) return Math.round(v[i] * 10) / 10; }
    return Math.round(v[idx[idx.length - 1]] * 10) / 10;
  });
}

// ---------------------------------------------------------------- full slice

export function slice(model, mesh, mask, p = DEFAULTS, progress = () => {}) {
  const t0 = Date.now();
  const timing = {};
  const tick = (name, t) => { timing[name] = Date.now() - t; return Date.now(); };
  let t = Date.now();
  const em = elementMask(model, mesh, mask);
  const { nt, nc, T, gN, X } = mesh;
  t = tick('elementMask', t);
  progress('Layer direction field', 0.1);
  const n = directionField(mesh, em, p);
  t = tick('directionField', t);

  const wt = new Float64Array(nt);
  for (let e = 0; e < nt; e++) wt[e] = em.loaded[e] ? p.wLoad : 1;
  let pin = 0;
  for (let i = 1; i < nc; i++) if (X[i * 3 + 2] < X[pin * 3 + 2]) pin = i;
  const zInit = new Float64Array(nc + 1);
  for (let i = 0; i < nc; i++) zInit[i] = X[i * 3 + 2];

  let S = null, delta = 0, mTurn = 0, deltaFree = 0, ncross = 0, axisFrac = 0;
  progress('Layer field', 0.25);
  if (p.seam === 'auto') {
    const ss = seamShift(mesh, p);
    ncross = ss.ncross;
    axisFrac = ss.axisFrac;
    if (ncross > 0 && axisFrac < 0.25) {
      const r = solveField(mesh, n, wt, ss.S, 'free', 0, pin, X[pin * 3 + 2], zInit);
      deltaFree = r.delta;
      mTurn = Math.round(deltaFree / p.layer);
      // keep the seam only where the layers really wind round the part
      if (Math.abs(mTurn) >= (p.seamMinTurn || 1)) { delta = mTurn * p.layer; S = ss.S; } else { mTurn = 0; delta = 0; }
    }
  }
  const sol = solveField(mesh, n, wt, S, S ? 'fixed' : 'none', delta, pin, X[pin * 3 + 2], zInit);
  const G = Float64Array.from(sol.G);
  t = tick('layerField', t);

  const Ge = new Float64Array(nt * 4);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) Ge[e * 4 + k] = G[T[e * 4 + k]] + (S && S[e * 4 + k] ? delta : 0);
  const nAch = new Float64Array(nt * 3), gm = new Float64Array(nt);
  for (let e = 0; e < nt; e++) {
    let gx = 0, gy = 0, gz = 0;
    for (let k = 0; k < 4; k++) {
      const g = Ge[e * 4 + k];
      gx += gN[e * 12 + k * 3] * g; gy += gN[e * 12 + k * 3 + 1] * g; gz += gN[e * 12 + k * 3 + 2] * g;
    }
    const m = Math.hypot(gx, gy, gz);
    gm[e] = m;
    nAch[e * 3] = gx / (m || 1e-15); nAch[e * 3 + 1] = gy / (m || 1e-15); nAch[e * 3 + 2] = gz / (m || 1e-15);
  }

  // metrics against flat layers
  const metrics = layerMetrics(mesh, em, nAch, gm, p, delta, mTurn);

  // bead paths: in-layer bead direction b, spacing direction q = n x b, field P with grad P = q
  progress('Bead path field', 0.5);
  const dd = diffuseDirections(mesh, em.d, em.loaded, p.diffuseIters);
  const q = new Float64Array(nt * 3);
  for (let e = 0; e < nt; e++) {
    const o = e * 3;
    const nx = nAch[o], ny = nAch[o + 1], nz = nAch[o + 2];
    let bx = dd[o], by = dd[o + 1], bz = dd[o + 2];
    let c = bx * nx + by * ny + bz * nz;
    bx -= c * nx; by -= c * ny; bz -= c * nz;
    let m = Math.hypot(bx, by, bz);
    if (m < 1e-6) { bx = 1 - nx * nx; by = -nx * ny; bz = -nx * nz; m = Math.hypot(bx, by, bz) || 1; }
    bx /= m; by /= m; bz /= m;
    q[o] = ny * bz - nz * by; q[o + 1] = nz * bx - nx * bz; q[o + 2] = nx * by - ny * bx;
  }
  const magS = Array.from(em.mag).sort((a, b) => a - b), mref = magS[Math.floor(magS.length * 0.95)] || 1;
  const wP = new Float64Array(nt);
  for (let e = 0; e < nt; e++) { const r = Math.min(em.mag[e] / mref, 1.5); wP[e] = (p.pathWeightFloor ?? 0.02) + r * r; }
  orientField(mesh, q, wP);
  const solP = solveField(mesh, q, wP, null, 'none', 0, pin, 0, null);
  const Pn = Float64Array.from(solP.G);
  t = tick('pathField', t);

  // layers
  progress('Layers', 0.7);
  let gmin = Infinity, gmax = -Infinity;
  for (let k = 0; k < Ge.length; k++) { if (Ge[k] < gmin) gmin = Ge[k]; if (Ge[k] > gmax) gmax = Ge[k]; }
  const levels = [];
  for (let k = 0; ; k++) { const c = gmin + p.layer / 2 + k * p.layer; if (c >= gmax) break; levels.push(c); }
  const Nn = nodalAverage(mesh, nAch, 3);
  const gmN = nodalAverage(mesh, gm, 1);
  const thickN = new Float64Array(nc);
  for (let i = 0; i < nc; i++) thickN[i] = p.layer / Math.max(gmN[i], 1e-6);
  const layers = extractLayers(mesh, Ge, S, levels, { P: Pn, Nn, gm: thickN });
  t = tick('layers', t);

  progress('Bead paths', 0.8);
  const lp = layerPathField(layers, q, 600, 1e-6, wP);
  let pmin = Infinity;
  for (let i = 0; i < layers.P.length; i++) if (layers.P[i] < pmin) pmin = layers.P[i];
  const paths = beadPaths(layers, p.bead, pmin + p.bead / 2, em.loaded, em.d, { walls: Math.round(p.walls || 0), fill: p.gapFill !== false, fallback: p.gapFill === false ? 0 : p.plainInfillRatio ?? 2 });
  t = tick('paths', t);

  metrics.layers = levels.length;
  metrics.paths = paths.pathLayer.length;
  metrics.waypoints = paths.pts.length / 3;
  metrics.pathLengthM = Math.round(paths.length / 10) / 100;
  [metrics.beadAngleMedian, metrics.beadAngleP90] = paths.beadAngle;
  metrics.pathFieldMeanIterations = lp.meanIterations;
  metrics.layerFieldIterations = sol.info.iterations;
  metrics.layerFieldResidual = sol.info.relResidual;
  metrics.deltaFree = deltaFree;
  metrics.seamCrossTets = ncross;
  metrics.seamAxisInMaterial = Math.round(axisFrac * 1000) / 1000;
  metrics.totalMs = Date.now() - t0;
  metrics.timing = timing;

  // skin values per face corner for layer lines on the skin
  const sk = mesh.skinTri, st = mesh.skinTet;
  const skinG = new Float32Array(sk.length);
  for (let f = 0; f < st.length; f++) {
    const e = st[f];
    for (let k = 0; k < 3; k++) {
      const v = sk[f * 3 + k];
      let g = G[v];
      if (S) for (let q2 = 0; q2 < 4; q2++) if (T[e * 4 + q2] === v && S[e * 4 + q2]) g += delta;
      skinG[f * 3 + k] = g;
    }
  }
  return { metrics, layers, paths, skinG, G, Ge, nAch, em, delta, mTurn };
}

// Bead spacing field solved on each layer surface: min sum_t area |grad P - q_t|^2 over the layer's
// triangles (P1 elements, matrix-free CG, Jacobi). A per-layer solve lets the bead direction turn
// from one layer to the next, which a single 3D field cannot do (twist in a solid section).
export function layerPathField(layers, q, maxIter = 600, tol = 1e-6, wT = null) {
  const { pos, tri, vStart, tStart, tetOfTri } = layers;
  const P = layers.P;
  const nL = vStart.length - 1;
  let iterSum = 0;
  for (let L = 0; L < nL; L++) {
    const v0 = vStart[L], nv = vStart[L + 1] - v0, t0 = tStart[L], ntr = tStart[L + 1] - t0;
    if (nv < 3 || ntr < 1) continue;
    const K = new Float64Array(ntr * 9), f = new Float64Array(nv), dg = new Float64Array(nv);
    const g = new Float64Array(9);
    for (let k = 0; k < ntr; k++) {
      const t = t0 + k, ia = tri[t * 3], ib = tri[t * 3 + 1], ic = tri[t * 3 + 2];
      const ax = pos[ia * 3], ay = pos[ia * 3 + 1], az = pos[ia * 3 + 2];
      const bx = pos[ib * 3], by = pos[ib * 3 + 1], bz = pos[ib * 3 + 2];
      const cx = pos[ic * 3], cy = pos[ic * 3 + 1], cz = pos[ic * 3 + 2];
      const ux = bx - ax, uy = by - ay, uz = bz - az, wx = cx - ax, wy = cy - ay, wz = cz - az;
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const A2 = Math.hypot(nx, ny, nz);
      if (A2 < 1e-12) continue;
      nx /= A2; ny /= A2; nz /= A2;
      const ed = [cx - bx, cy - by, cz - bz, ax - cx, ay - cy, az - cz, bx - ax, by - ay, bz - az];
      for (let i = 0; i < 3; i++) {
        const ex = ed[i * 3], ey = ed[i * 3 + 1], ez = ed[i * 3 + 2];
        g[i * 3] = (ny * ez - nz * ey) / A2; g[i * 3 + 1] = (nz * ex - nx * ez) / A2; g[i * 3 + 2] = (nx * ey - ny * ex) / A2;
      }
      const e = tetOfTri[t], A = (A2 / 2) * (wT ? wT[e] : 1);
      const qx = q[e * 3], qy = q[e * 3 + 1], qz = q[e * 3 + 2];
      const vv = [ia - v0, ib - v0, ic - v0];
      for (let i = 0; i < 3; i++) {
        f[vv[i]] += A * (g[i * 3] * qx + g[i * 3 + 1] * qy + g[i * 3 + 2] * qz);
        for (let j = 0; j < 3; j++) {
          const kij = A * (g[i * 3] * g[j * 3] + g[i * 3 + 1] * g[j * 3 + 1] + g[i * 3 + 2] * g[j * 3 + 2]);
          K[k * 9 + i * 3 + j] = kij;
          if (i === j) dg[vv[i]] += kij;
        }
      }
    }
    const mul = (x, y) => {
      y.fill(0);
      for (let k = 0; k < ntr; k++) {
        const t = t0 + k, a = tri[t * 3] - v0, b = tri[t * 3 + 1] - v0, c = tri[t * 3 + 2] - v0, o = k * 9;
        const xa = x[a], xb = x[b], xc = x[c];
        y[a] += K[o] * xa + K[o + 1] * xb + K[o + 2] * xc;
        y[b] += K[o + 3] * xa + K[o + 4] * xb + K[o + 5] * xc;
        y[c] += K[o + 6] * xa + K[o + 7] * xb + K[o + 8] * xc;
      }
    };
    const x = P.slice(v0, v0 + nv), r = new Float64Array(nv), z = new Float64Array(nv), d = new Float64Array(nv), Ad = new Float64Array(nv);
    mul(x, Ad);
    let fn = 0;
    for (let i = 0; i < nv; i++) { r[i] = f[i] - Ad[i]; fn += f[i] * f[i]; }
    fn = Math.sqrt(fn) || 1;
    let rz = 0;
    for (let i = 0; i < nv; i++) { z[i] = dg[i] > 0 ? r[i] / dg[i] : 0; d[i] = z[i]; rz += r[i] * z[i]; }
    let it = 0;
    for (; it < maxIter; it++) {
      let rn = 0;
      for (let i = 0; i < nv; i++) rn += r[i] * r[i];
      if (Math.sqrt(rn) / fn < tol) break;
      mul(d, Ad);
      let dAd = 0;
      for (let i = 0; i < nv; i++) dAd += d[i] * Ad[i];
      if (!(dAd > 0)) break;
      const al = rz / dAd;
      let rz2 = 0;
      for (let i = 0; i < nv; i++) { x[i] += al * d[i]; r[i] -= al * Ad[i]; z[i] = dg[i] > 0 ? r[i] / dg[i] : 0; rz2 += r[i] * z[i]; }
      const be = rz2 / rz;
      rz = rz2;
      for (let i = 0; i < nv; i++) d[i] = z[i] + be * d[i];
    }
    iterSum += it;
    P.set(x, v0);
  }
  return { meanIterations: nL ? Math.round(iterSum / nL) : 0 };
}

// Reference: what a flat 3-axis slicer does with the same part. Planar layers, every layer filled
// with straight lines at +45 and -45 degrees on alternate layers (solid rectilinear infill), no perimeters.
export function sliceFlat(model, mesh, mask, p, progress = () => {}) {
  const t0 = Date.now();
  const em = elementMask(model, mesh, mask);
  const { nt, nc, T, X } = mesh;
  progress('Flat layers', 0.3);
  const G = new Float64Array(nc);
  for (let i = 0; i < nc; i++) G[i] = X[i * 3 + 2];
  const Ge = new Float64Array(nt * 4);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) Ge[e * 4 + k] = G[T[e * 4 + k]];
  const nAch = new Float64Array(nt * 3), gm = new Float64Array(nt).fill(1);
  for (let e = 0; e < nt; e++) nAch[e * 3 + 2] = 1;
  const metrics = layerMetrics(mesh, em, nAch, gm, p, 0, 0);
  const zmin = mesh.lo[2], zmax = mesh.hi[2];
  const levels = [];
  for (let k = 0; ; k++) { const c = zmin + p.layer / 2 + k * p.layer; if (c >= zmax) break; levels.push(c); }
  const Nn = new Float64Array(nc * 3);
  for (let i = 0; i < nc; i++) Nn[i * 3 + 2] = 1;
  const layers = extractLayers(mesh, Ge, null, levels, { P: new Float64Array(nc), Nn, gm: new Float64Array(nc).fill(p.layer) });
  progress('Flat toolpath', 0.7);
  const r = Math.SQRT1_2, { pos, P, vStart } = layers;
  let pmin = Infinity;
  for (let L = 0; L < levels.length; L++) {
    for (let v = vStart[L]; v < vStart[L + 1]; v++) {
      const x = pos[v * 3], y = pos[v * 3 + 1];
      P[v] = L % 2 ? (x - y) * r : (x + y) * r;
      if (P[v] < pmin) pmin = P[v];
    }
  }
  const paths = beadPaths(layers, p.bead, pmin + p.bead / 2, em.loaded, em.d, { walls: Math.round(p.walls || 0), fill: false });
  metrics.layers = levels.length;
  metrics.paths = paths.pathLayer.length;
  metrics.waypoints = paths.pts.length / 3;
  metrics.pathLengthM = Math.round(paths.length / 10) / 100;
  [metrics.beadAngleMedian, metrics.beadAngleP90] = paths.beadAngle;
  metrics.totalMs = Date.now() - t0;
  const sk = mesh.skinTri, skinG = new Float32Array(sk.length);
  for (let k = 0; k < sk.length; k++) skinG[k] = G[sk[k]];
  return { metrics, layers, paths, skinG, G, Ge, nAch, em, delta: 0, mTurn: 0 };
}

// Thari bead directions on flat layers, for a 3-axis printer. levels: the heights to cut at (mid-height of
// each printed layer); thick: each layer's thickness. Same bead field, gap fill, walls and plain infill as
// slice(), but the layers stay planar.
export function slicePlanar(model, mesh, mask, p, levels, thick) {
  const t0 = Date.now();
  const em = elementMask(model, mesh, mask);
  const { nt, nc, T, X } = mesh;
  // lightly stressed material takes its bead direction from the loaded material around it, not from its own
  // near-zero (noisy) stress directions
  if (p.lowStressFrac > 0) {
    const ms = Array.from(em.mag).sort((a, b) => a - b), ref = ms[Math.floor(ms.length * 0.95)] || 1;
    for (let e = 0; e < nt; e++) if (em.mag[e] < p.lowStressFrac * ref) em.loaded[e] = 0;
  }
  const G = new Float64Array(nc);
  for (let i = 0; i < nc; i++) G[i] = X[i * 3 + 2];
  const Ge = new Float64Array(nt * 4);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) Ge[e * 4 + k] = G[T[e * 4 + k]];
  let dd;
  if (p.outlinePull > 0) {
    // unloaded material: directions diffused from the loaded material, pulled towards the nearest outline
    // tangent (beads run parallel to the edge where nothing asks otherwise)
    const sk = mesh.skinTri, sn = mesh.skinNrm, fx = [], fy = [], tx = [], ty = [];
    for (let f = 0; f < sk.length / 3; f++) {
      const nx = sn[f * 3], ny = sn[f * 3 + 1], m = Math.hypot(nx, ny);
      if (Math.abs(sn[f * 3 + 2]) > 0.5 || m < 1e-9) continue;
      let cx = 0, cy = 0;
      for (let k = 0; k < 3; k++) { cx += X[sk[f * 3 + k] * 3] / 3; cy += X[sk[f * 3 + k] * 3 + 1] / 3; }
      fx.push(cx); fy.push(cy); tx.push(-ny / m); ty.push(nx / m);
    }
    const tan = new Float64Array(nt * 2);
    for (let e = 0; e < nt; e++) {
      let cx = 0, cy = 0;
      for (let k = 0; k < 4; k++) { cx += X[T[e * 4 + k] * 3] / 4; cy += X[T[e * 4 + k] * 3 + 1] / 4; }
      let best = Infinity, bi = -1;
      for (let f = 0; f < fx.length; f++) { const d2 = (fx[f] - cx) ** 2 + (fy[f] - cy) ** 2; if (d2 < best) { best = d2; bi = f; } }
      if (bi >= 0) { tan[e * 2] = tx[bi]; tan[e * 2 + 1] = ty[bi]; }
    }
    const { adjPtr, adj } = mesh, k = p.outlinePull;
    dd = Float64Array.from(em.d);
    for (let e = 0; e < nt; e++) if (!em.loaded[e]) { dd[e * 3] = tan[e * 2]; dd[e * 3 + 1] = tan[e * 2 + 1]; dd[e * 3 + 2] = 0; }
    for (let it = 0; it < p.diffuseIters; it++) {
      const prev = Float64Array.from(dd);
      for (let e = 0; e < nt; e++) {
        if (em.loaded[e]) continue;
        const o = e * 3;
        let ax = 0.25 * prev[o], ay = 0.25 * prev[o + 1];
        const st = tan[e * 2] * prev[o] + tan[e * 2 + 1] * prev[o + 1] >= 0 ? k : -k;
        ax += st * tan[e * 2]; ay += st * tan[e * 2 + 1];
        for (let a = adjPtr[e]; a < adjPtr[e + 1]; a++) {
          const j = adj[a] * 3, sg = prev[j] * prev[o] + prev[j + 1] * prev[o + 1] >= 0 ? 1 : -1;
          ax += sg * prev[j]; ay += sg * prev[j + 1];
        }
        const m = Math.hypot(ax, ay);
        if (m > 1e-12) { dd[o] = ax / m; dd[o + 1] = ay / m; dd[o + 2] = 0; }
      }
    }
  } else dd = diffuseDirections(mesh, em.d, em.loaded, p.diffuseIters);
  const q = new Float64Array(nt * 3);
  for (let e = 0; e < nt; e++) {
    const o = e * 3;
    let bx = dd[o], by = dd[o + 1];
    let m = Math.hypot(bx, by);
    if (m < 1e-6) { bx = 1; by = 0; m = 1; }
    bx /= m; by /= m;
    q[o] = -by; q[o + 1] = bx; q[o + 2] = 0;
  }
  const magS = Array.from(em.mag).sort((a, b) => a - b), mref = magS[Math.floor(magS.length * 0.95)] || 1;
  const wP = new Float64Array(nt);
  for (let e = 0; e < nt; e++) { const r = Math.min(em.mag[e] / mref, 1.5); wP[e] = (p.pathWeightFloor ?? 0.02) + r * r; }
  orientField(mesh, q, wP);
  let pin = 0;
  for (let i = 1; i < nc; i++) if (X[i * 3 + 2] < X[pin * 3 + 2]) pin = i;
  const solP = solveField(mesh, q, wP, null, 'none', 0, pin, 0, null);
  const Nn = new Float64Array(nc * 3);
  for (let i = 0; i < nc; i++) Nn[i * 3 + 2] = 1;
  const layers = extractLayers(mesh, Ge, null, levels, { P: Float64Array.from(solP.G), Nn, gm: new Float64Array(nc).fill(1) });
  // per-vertex thickness of its printed layer
  for (let L = 0; L < levels.length; L++) for (let v = layers.vStart[L]; v < layers.vStart[L + 1]; v++) layers.gm[v] = thick[L];
  layerPathField(layers, q, 600, 1e-6, wP);
  let pmin = Infinity;
  for (let i = 0; i < layers.P.length; i++) if (layers.P[i] < pmin) pmin = layers.P[i];
  const paths = beadPaths(layers, p.bead, pmin + p.bead / 2, em.loaded, em.d,
    { walls: Math.round(p.walls || 0), fill: p.gapFill !== false, fallback: p.gapFill === false ? 0 : p.plainInfillRatio ?? 2 });
  const metrics = { layers: levels.length, paths: paths.pathLayer.length, pathLengthM: Math.round(paths.length / 10) / 100,
    beadAngleMedian: paths.beadAngle[0], beadAngleP90: paths.beadAngle[1], totalMs: Date.now() - t0 };
  return { metrics, layers, paths, em };
}

export function layerMetrics(mesh, em, nAch, gm, p, delta, mTurn) {
  const { nt, skinTet, skinNrm, onBed } = mesh;
  const { d, loaded } = em;
  const aAch = [], aFlat = [], tilt = [], spacing = [];
  for (let e = 0; e < nt; e++) {
    const o = e * 3;
    if (loaded[e]) {
      const ca = Math.min(1, Math.abs(nAch[o] * d[o] + nAch[o + 1] * d[o + 1] + nAch[o + 2] * d[o + 2]));
      aAch.push((Math.asin(ca) * 180) / Math.PI);
      aFlat.push((Math.asin(Math.min(1, Math.abs(d[o + 2]))) * 180) / Math.PI);
    }
    tilt.push((Math.acos(Math.max(-1, Math.min(1, nAch[o + 2]))) * 180) / Math.PI);
    spacing.push(p.layer / Math.max(gm[e], 1e-9));
  }
  const s = Math.sin((p.overhang * Math.PI) / 180);
  let nv = 0, nvFlat = 0, nf = 0;
  for (let k = 0; k < skinTet.length; k++) {
    if (onBed[k]) continue;
    nf++;
    const e = skinTet[k];
    if (nAch[e * 3] * skinNrm[k * 3] + nAch[e * 3 + 1] * skinNrm[k * 3 + 1] + nAch[e * 3 + 2] * skinNrm[k * 3 + 2] < -s) nv++;
    if (skinNrm[k * 3 + 2] < -s) nvFlat++;
  }
  let over60 = 0;
  for (const v of tilt) if (v > 60) over60++;
  return {
    layerMm: p.layer, seamStepMm: Math.round(delta * 1000) / 1000, seamLayersPerTurn: mTurn,
    loadedTets: aAch.length,
    angleMedian: r1(percentile(aAch, 50)), angleP90: r1(percentile(aAch, 90)),
    flatAngleMedian: r1(percentile(aFlat, 50)), flatAngleP90: r1(percentile(aFlat, 90)),
    tiltMedian: r1(percentile(tilt, 50)), tiltP99: r1(percentile(tilt, 99)), tiltMax: r1(percentile(tilt, 100)),
    tiltOver60Pct: r1((100 * over60) / nt),
    overhangPct: r1((100 * nv) / Math.max(nf, 1)), overhangFlatPct: r1((100 * nvFlat) / Math.max(nf, 1)),
    spacingP5: r1(percentile(spacing, 5)), spacingP95: r1(percentile(spacing, 95)),
  };
}

// ---------------------------------------------------------------- examples (binary pack)

export function modelFromPack(buf, header, ex) {
  const m = header.meshes[ex.mesh];
  const f32 = (off, n) => new Float32Array(buf, off, n);
  const xyz = Float64Array.from(f32(m.xyz, m.nodes * 3));
  const nt = m.tets;
  const raw = m.idx16 ? new Uint16Array(buf, m.conn, nt * m.npe) : new Int32Array(buf, m.conn, nt * m.npe);
  const tets = new Int32Array(nt * 10).fill(-1);
  for (let e = 0; e < nt; e++) for (let k = 0; k < m.npe; k++) tets[e * 10 + k] = raw[e * m.npe + k];
  const stress = Float64Array.from(f32(ex.stress, m.nodes * 6));
  const has = new Uint8Array(m.nodes).fill(1);
  const nodeIds = new Int32Array(m.nodes);
  for (let i = 0; i < m.nodes; i++) nodeIds[i] = i + 1;
  return { nodeIds, xyz, tets, tetNpe: new Uint8Array(nt).fill(m.npe), stress, has, nStressBlocks: 1, skippedElements: 0 };
}
