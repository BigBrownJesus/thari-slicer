// FEA of the printed part: the same load case re-run in CalculiX twice, with the material oriented as
// each slicer prints it, then a failure index on every bead in its own bead / layer frame.
//   flat slice : planar layers of +45 / -45 lines, homogenised [+45/-45] stiffness (orthotropic in x y z)
//   Thari slice: per element, bead direction and layer normal from the slice (orientation groups)
// usage (from app/): node tools/fea_printed.mjs <case.inp> <case.frd> <out_dir>
// Writes <out>/<job>_flat.inp/.frd, <job>_thari.inp/.frd and <out>/<job>_fea.json.
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import * as C from '../src/core.js';

// PETG, printed. Strengths in MPa. X, Y, S12: Popa, Galatanu, Marsavina 2025, doi 10.3221/IGF-ESIS.73.11
// (0 deg, 90 deg raster tensile; in-plane shear). Z: interlayer, from the vertical / horizontal ratio
// 15.3 / 31.3 of Amza et al. 2021 (doi 10.3390/polym13040562) applied to Popa's 45 deg value 48.6.
// S13 = S23 = Z: assumed. Stiffness from Amza et al. (1648 MPa in plane, 1601 MPa across layers).
// Compression in the layer: no data found for printed PETG, so taken equal to tension (Xc = X, Yc = Y),
// the usual Tsai-Hill default. Compression across
// layers is left out of the delamination check; printed PETG is no weaker in compression across layers
// than along them (Mercado-Colmenero et al. 2020, doi 10.3390/polym12102202).
// Interlayer shear strength is the least certain value: the ratio is also given with it at 0.7 and 1.4 x.
export const PETG = {
  E1: 1700, E2: 1650, E3: 1600, nu12: 0.35, nu13: 0.35, nu23: 0.35, G12: 610, G13: 590, G23: 590,
  X: 55.2, Y: 48.9, Z: 23.8, S12: 28.2, S13: 23.8, S23: 23.8, Xc: 55.2, Yc: 48.9,
};

const [INP, FRD, OUT] = process.argv.slice(2);
if (!OUT) { console.error('usage: node tools/fea_printed.mjs <case.inp> <case.frd> <out_dir>'); process.exit(1); }
mkdirSync(OUT, { recursive: true });
const job = basename(INP, '.inp');
const M = PETG;

// ---------------------------------------------------------------- linear algebra
function inv6(A) {
  const n = 6, a = A.map((r, i) => [...r, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let k = 0; k < 2 * n; k++) a[c][k] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const f = a[r][c]; for (let k = 0; k < 2 * n; k++) a[r][k] -= f * a[c][k]; }
  }
  return a.map((r) => r.slice(n));
}
// Voigt order 11 22 33 23 13 12, engineering shear strain
const VI = [[0, 0], [1, 1], [2, 2], [1, 2], [0, 2], [0, 1]];
const vidx = (i, j) => VI.findIndex(([a, b]) => (a === i && b === j) || (a === j && b === i));
function plyStiffness(m) {
  const S = Array.from({ length: 6 }, () => Array(6).fill(0));
  S[0][0] = 1 / m.E1; S[1][1] = 1 / m.E2; S[2][2] = 1 / m.E3;
  S[0][1] = S[1][0] = -m.nu12 / m.E1; S[0][2] = S[2][0] = -m.nu13 / m.E1; S[1][2] = S[2][1] = -m.nu23 / m.E2;
  S[3][3] = 1 / m.G23; S[4][4] = 1 / m.G13; S[5][5] = 1 / m.G12;
  return inv6(S);
}
function rotateC(Cv, R) {
  // C'_ijkl = R_ia R_jb R_kc R_ld C_abcd, with R rows = new axes in old coordinates (old = ply frame here)
  const Ct = (a, b, c, d) => Cv[vidx(a, b)][vidx(c, d)];
  const out = Array.from({ length: 6 }, () => Array(6).fill(0));
  for (let I = 0; I < 6; I++) for (let J = 0; J < 6; J++) {
    const [i, j] = VI[I], [k, l] = VI[J];
    let s = 0;
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) for (let c = 0; c < 3; c++) for (let d = 0; d < 3; d++) {
      const r = R[a][i] * R[b][j] * R[c][k] * R[d][l];
      if (r) s += r * Ct(a, b, c, d);
    }
    out[I][J] = s;
  }
  return out;
}

// ---------------------------------------------------------------- failure index in a bead frame
// In the layer: plane-stress Tsai-Hill on the bead (1) and across-bead (2) stresses, strengths by sign;
// Popa et al. validated it on printed PETG (45 deg raster from 0 deg, 90 deg and shear).
// Across layers: quadratic delamination check, tension and shear across the layer only; compression
// pressing the layers together does not open them. The failure index is the larger of the two.
function failure(s, b, q, n, sInter = 1) {
  // s: [xx yy zz xy yz zx]; frame rows b (bead), q (across beads in the layer), n (layer normal)
  const T = [[s[0], s[3], s[5]], [s[3], s[1], s[4]], [s[5], s[4], s[2]]];
  const R = [b, q, n];
  const L = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) {
    let v = 0;
    for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) v += R[i][a] * R[j][c] * T[a][c];
    L[i][j] = L[j][i] = v;
  }
  const s1 = L[0][0], s2 = L[1][1], s3 = L[2][2], t12 = L[0][1], t13 = L[0][2], t23 = L[1][2];
  const X = s1 >= 0 ? M.X : M.Xc, Y = s2 >= 0 ? M.Y : M.Yc;
  const inLayer = (s1 / X) ** 2 - (s1 * s2) / (X * X) + (s2 / Y) ** 2 + (t12 / M.S12) ** 2;
  const across = (Math.max(s3, 0) / M.Z) ** 2 + (t13 / (M.S13 * sInter)) ** 2 + (t23 / (M.S23 * sInter)) ** 2;
  return [Math.max(inLayer, across, 0), across >= inLayer ? 1 : 0];
}

// ---------------------------------------------------------------- slice both ways
const base = C.parseFrd(readFileSync(FRD, 'utf8'));
const p = { ...C.DEFAULTS };
const mask = C.computeMask(base, p);
const mesh = C.buildMesh(base);
const res = { thari: C.slice(base, mesh, mask, p), flat: C.sliceFlat(base, mesh, mask, p) };
const nt = mesh.nt;

// element order: the .inp lists elements 1..N in the order the .frd stores them; check node lists
const inpText = readFileSync(INP, 'utf8');
{
  const lines = inpText.split('\n');
  const at = lines.findIndex((l) => /^\*ELEMENT/i.test(l));
  for (const e of [0, 1, nt - 1]) {
    const f = lines[at + 1 + e].split(',').map((v) => parseInt(v, 10));
    const ids = Array.from({ length: 10 }, (_, k) => base.nodeIds[base.tets[e * 10 + k]]);
    if (f[0] !== e + 1 || ids.some((v, k) => v !== f[k + 1])) throw new Error(`element ${e + 1}: .inp and .frd order differ`);
  }
}

// ---------------------------------------------------------------- Thari material frame per element
function thariFrames(r) {
  const P = r.paths, nA = r.nAch;
  const Mx = new Float64Array(nt * 6);
  const nPt = P.pts.length / 3;
  for (let j = 0; j < P.pathLayer.length; j++) {
    for (let i = P.pathStart[j] + 1; i < P.pathStart[j + 1]; i++) {
      const e = P.ptTet[i];
      if (e < 0) continue;
      const sx = P.pts[i * 3] - P.pts[i * 3 - 3], sy = P.pts[i * 3 + 1] - P.pts[i * 3 - 2], sz = P.pts[i * 3 + 2] - P.pts[i * 3 - 1];
      const o = e * 6;
      Mx[o] += sx * sx; Mx[o + 1] += sy * sy; Mx[o + 2] += sz * sz; Mx[o + 3] += sx * sy; Mx[o + 4] += sy * sz; Mx[o + 5] += sx * sz;
    }
  }
  void nPt;
  const F = new Float64Array(nt * 9), w3 = new Float64Array(3), V3 = new Float64Array(9);
  for (let e = 0; e < nt; e++) {
    const n = [nA[e * 3], nA[e * 3 + 1], nA[e * 3 + 2]];
    let b;
    const o = e * 6;
    if (Mx[o] + Mx[o + 1] + Mx[o + 2] > 1e-12) {
      C.eigSym3(Mx[o], Mx[o + 1], Mx[o + 2], Mx[o + 3], Mx[o + 4], Mx[o + 5], w3, V3);
      b = [V3[2], V3[5], V3[8]];   // eigenvalues ascending: last column is the main bead direction
    } else b = [r.em.d[e * 3], r.em.d[e * 3 + 1], r.em.d[e * 3 + 2]];
    const c = b[0] * n[0] + b[1] * n[1] + b[2] * n[2];
    b = b.map((v, i) => v - c * n[i]);
    let m = Math.hypot(...b);
    if (m < 1e-6) { b = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]; const c2 = b[0] * n[0] + b[1] * n[1] + b[2] * n[2]; b = b.map((v, i) => v - c2 * n[i]); m = Math.hypot(...b); }
    b = b.map((v) => v / m);
    const q = [n[1] * b[2] - n[2] * b[1], n[2] * b[0] - n[0] * b[2], n[0] * b[1] - n[1] * b[0]];
    F.set([...b, ...q, ...n], e * 9);
  }
  return F;
}

// ---------------------------------------------------------------- write and run CalculiX
const lines = inpText.split('\n');
const mStart = lines.findIndex((l) => /^\*MATERIAL/i.test(l));
const mEnd = lines.findIndex((l) => /^\*SOLID SECTION/i.test(l));
const elist = (ids) => { const out = []; for (let i = 0; i < ids.length; i += 16) out.push(ids.slice(i, i + 16).join(', ')); return out.join('\n'); };
const eng = `${M.E1}, ${M.E2}, ${M.E3}, ${M.nu12}, ${M.nu13}, ${M.nu23}, ${M.G12}, ${M.G13}\n${M.G23}, 0.`;

function materialBlock(kind, frames) {
  if (kind === 'flat') {
    const Cp = plyStiffness(M);
    const c = Math.SQRT1_2;
    const avg = Array.from({ length: 6 }, () => Array(6).fill(0));
    for (const sgn of [1, -1]) {
      // ply frame: bead along (c, sgn c, 0); R rows = global axes in ply coordinates
      const R = [[c, -sgn * c, 0], [sgn * c, c, 0], [0, 0, 1]];
      const Cr = rotateC(Cp, R);
      for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) avg[i][j] += Cr[i][j] / 2;
    }
    const D = (a, b) => avg[a][b].toFixed(3);
    return [`*MATERIAL, NAME=PRINTFLAT`, `*ELASTIC, TYPE=ORTHO`,
      `${D(0, 0)}, ${D(0, 1)}, ${D(1, 1)}, ${D(0, 2)}, ${D(1, 2)}, ${D(2, 2)}, ${D(5, 5)}, ${D(4, 4)}`, `${D(3, 3)}, 0.`,
      `*SOLID SECTION, ELSET=EALL, MATERIAL=PRINTFLAT`];
  }
  // Thari: orientation groups, bead and layer normal binned to 7.5 deg
  const step = (7.5 * Math.PI) / 180;
  const groups = new Map();
  const canon = (v) => (v[2] < -1e-9 || (Math.abs(v[2]) <= 1e-9 && (v[1] < 0 || (v[1] === 0 && v[0] < 0))) ? v.map((x) => -x) : v);
  const ang = (v) => [Math.round(Math.acos(Math.max(-1, Math.min(1, v[2]))) / step), Math.round(Math.atan2(v[1], v[0]) / step)];
  for (let e = 0; e < nt; e++) {
    const b = canon(Array.from(frames.subarray(e * 9, e * 9 + 3))), n = canon(Array.from(frames.subarray(e * 9 + 6, e * 9 + 9)));
    const key = [...ang(b), ...ang(n)].join(',');
    let g = groups.get(key);
    if (!g) { g = { ids: [], b: [0, 0, 0], n: [0, 0, 0] }; groups.set(key, g); }
    g.ids.push(e + 1);
    for (let k = 0; k < 3; k++) { g.b[k] += b[k]; g.n[k] += n[k]; }
  }
  const out = [`*MATERIAL, NAME=PRINT`, `*ELASTIC, TYPE=ENGINEERING CONSTANTS`, eng];
  let gi = 0;
  for (const g of groups.values()) {
    gi++;
    let n = g.n, m = Math.hypot(...n); n = n.map((v) => v / m);
    let b = g.b; const c = b[0] * n[0] + b[1] * n[1] + b[2] * n[2]; b = b.map((v, i) => v - c * n[i]); m = Math.hypot(...b); b = b.map((v) => v / m);
    const q = [n[1] * b[2] - n[2] * b[1], n[2] * b[0] - n[0] * b[2], n[0] * b[1] - n[1] * b[0]];
    out.push(`*ELSET, ELSET=G${gi}`, elist(g.ids));
    out.push(`*ORIENTATION, NAME=O${gi}, SYSTEM=RECTANGULAR`, [...b, ...q].map((v) => v.toFixed(6)).join(', '));
    out.push(`*SOLID SECTION, ELSET=G${gi}, MATERIAL=PRINT, ORIENTATION=O${gi}`);
  }
  console.log(`  thari: ${groups.size} orientation groups`);
  return out;
}

function runCcx(kind, frames) {
  const name = `${job}_${kind}`;
  const txt = [...lines.slice(0, mStart), ...materialBlock(kind, frames), ...lines.slice(mEnd + 1)].join('\n');
  writeFileSync(join(OUT, `${name}.inp`), txt);
  const log = execFileSync('ccx', ['-i', name], { cwd: OUT, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (!/Job finished/.test(log)) throw new Error(`ccx ${name} failed:\n${log.slice(-2000)}`);
  for (const ext of ['.dat', '.sta', '.cvg', '.12d']) { const f = join(OUT, name + ext); if (existsSync(f)) unlinkSync(f); }
  if (existsSync(join(OUT, 'spooles.out'))) unlinkSync(join(OUT, 'spooles.out'));
  return C.parseFrd(readFileSync(join(OUT, `${name}.frd`), 'utf8'));
}

// ---------------------------------------------------------------- failure index on every bead
function evaluate(kind, r, fem) {
  const st = fem.stress, tets = fem.tets, nn = fem.tetNpe;
  const eS = new Float64Array(nt * 6);
  for (let e = 0; e < nt; e++) {
    const k = nn[e];
    for (let a = 0; a < k; a++) { const i = tets[e * 10 + a]; for (let c = 0; c < 6; c++) eS[e * 6 + c] += st[i * 6 + c] / k; }
  }
  const P = r.paths;
  const fiE = new Float64Array(nt), interE = new Float64Array(nt);
  const segFi = [], segLen = [], segInter = [], segLo = [], segHi = [];
  for (let j = 0; j < P.pathLayer.length; j++) {
    for (let i = P.pathStart[j] + 1; i < P.pathStart[j + 1]; i++) {
      const e = P.ptTet[i];
      if (e < 0) continue;
      let s = [P.pts[i * 3] - P.pts[i * 3 - 3], P.pts[i * 3 + 1] - P.pts[i * 3 - 2], P.pts[i * 3 + 2] - P.pts[i * 3 - 1]];
      const len = Math.hypot(...s);
      if (len < 1e-9) continue;
      const n = [P.nrm[i * 3], P.nrm[i * 3 + 1], P.nrm[i * 3 + 2]];
      const c = s[0] * n[0] + s[1] * n[1] + s[2] * n[2];
      s = s.map((v, k) => v - c * n[k]);
      const m = Math.hypot(...s) || 1;
      const b = s.map((v) => v / m);
      const q = [n[1] * b[2] - n[2] * b[1], n[2] * b[0] - n[0] * b[2], n[0] * b[1] - n[1] * b[0]];
      const sv = Array.from(eS.subarray(e * 6, e * 6 + 6));
      const [fi, inter] = failure(sv, b, q, n);
      segFi.push(fi); segLen.push(len); segInter.push(inter);
      segLo.push(failure(sv, b, q, n, 0.7)[0]); segHi.push(failure(sv, b, q, n, 1.4)[0]);
      if (fi > fiE[e]) { fiE[e] = fi; interE[e] = inter; }
    }
  }
  const idx = segFi.map((_, i) => i).sort((a, b) => segFi[a] - segFi[b]);
  let tot = 0;
  for (const l of segLen) tot += l;
  const pct = (pc) => { let acc = 0; for (const i of idx) { acc += segLen[i]; if (acc >= (tot * pc) / 100) return segFi[i]; } return segFi[idx[idx.length - 1]]; };
  const fi99 = pct(99), fi50 = pct(50), fiMax = segFi[idx[idx.length - 1]];
  const p99 = (arr) => {
    const id = arr.map((_, i) => i).sort((a, b) => arr[a] - arr[b]);
    let a = 0;
    for (const i of id) { a += segLen[i]; if (a >= tot * 0.99) return arr[i]; }
    return arr[id[id.length - 1]];
  };
  const fiLo99 = p99(segLo), fiHi99 = p99(segHi);
  // share of the worst 1 % of bead length that fails across the layers rather than in them
  let iw = 0, acc = 0;
  for (let k = idx.length - 1; k >= 0 && acc < tot / 100; k--) { const i = idx[k]; acc += segLen[i]; iw += segInter[i] * segLen[i]; }
  const fw = acc;
  // per corner node: worst element around it, for colouring the part skin
  const nodeFi = new Float32Array(mesh.nc);
  for (let e = 0; e < nt; e++) for (let k = 0; k < 4; k++) { const v = mesh.T[e * 4 + k]; if (fiE[e] > nodeFi[v]) nodeFi[v] = fiE[e]; }
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return {
    metrics: { fi50: +fi50.toPrecision(3), fi99: +fi99.toPrecision(3), fiMax: +fiMax.toPrecision(3), loadFactor99: r3(1 / Math.sqrt(fi99)),
      loadFactor99InterShear07: r3(1 / Math.sqrt(fiLo99)), loadFactor99InterShear14: r3(1 / Math.sqrt(fiHi99)),
      acrossLayersShareWorst1pct: r3(iw / Math.max(fw, 1e-12)) },
    nodeFi: Buffer.from(nodeFi.buffer).toString('base64'),
  };
}

const out = { job, material: M, cases: {} };
for (const kind of ['flat', 'thari']) {
  const t0 = Date.now();
  const frames = kind === 'thari' ? thariFrames(res.thari) : null;
  const fem = runCcx(kind, frames);
  const ev = evaluate(kind, res[kind], fem);
  out.cases[kind] = ev;
  console.log(`  ${kind}: ${JSON.stringify(ev.metrics)}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}
const f = out.cases.flat.metrics, t = out.cases.thari.metrics;
out.ratio = Math.round((t.loadFactor99 / f.loadFactor99) * 100) / 100;
out.ratioInterShear07 = Math.round((t.loadFactor99InterShear07 / f.loadFactor99InterShear07) * 100) / 100;
out.ratioInterShear14 = Math.round((t.loadFactor99InterShear14 / f.loadFactor99InterShear14) * 100) / 100;
console.log(`${job}: first-failure load, Thari / flat = ${out.ratio} (interlayer shear 0.7x: ${out.ratioInterShear07}, 1.4x: ${out.ratioInterShear14})`);
writeFileSync(join(OUT, `${job}_fea.json`), JSON.stringify(out));
