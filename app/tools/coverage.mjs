// Bead coverage of each layer: how much of the layer the beads actually fill, and the widest void.
// Samples every layer surface on a fine grid of random points and checks each against the nearest bead strip.
// usage (from app/): node tools/coverage.mjs <case.frd> [walls] [--no-fill]
import { readFileSync } from 'node:fs';
import * as C from '../src/core.js';

export function coverage(res, mesh, loaded, dA = 0.01) {
  const { layers, paths } = res;
  const { pos, tri, tStart, tetOfTri } = layers;
  const { pts, width, pathStart, pathLayer } = paths;
  const nL = tStart.length - 1;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const h = 1.0;
  let tot = 0, cov = 0, totL = 0, covL = 0, maxGap = 0, maxGapL = 0;
  const gapHist = [0, 0, 0, 0];  // uncovered sample counts by gap: <0.05, <0.2, <0.45, >=0.45 mm (half-gap)
  for (let L = 0; L < nL; L++) {
    const grid = new Map();
    const seg = [];
    for (let k = 0; k < pathLayer.length; k++) {
      if (pathLayer[k] !== L) continue;
      for (let i = pathStart[k] + 1; i < pathStart[k + 1]; i++) seg.push(i - 1, i);
    }
    for (let s = 0; s < seg.length; s += 2) {
      const a = seg[s] * 3, b = seg[s + 1] * 3;
      const lo = [0, 1, 2].map((c) => Math.floor((Math.min(pts[a + c], pts[b + c]) - 0.5) / h));
      const hi = [0, 1, 2].map((c) => Math.floor((Math.max(pts[a + c], pts[b + c]) + 0.5) / h));
      for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let m = lo[2]; m <= hi[2]; m++) {
        const key = `${i},${j},${m}`;
        let l = grid.get(key);
        if (!l) grid.set(key, (l = []));
        l.push(s);
      }
    }
    for (let t = tStart[L]; t < tStart[L + 1]; t++) {
      const ia = tri[t * 3] * 3, ib = tri[t * 3 + 1] * 3, ic = tri[t * 3 + 2] * 3;
      const ux = pos[ib] - pos[ia], uy = pos[ib + 1] - pos[ia + 1], uz = pos[ib + 2] - pos[ia + 2];
      const wx = pos[ic] - pos[ia], wy = pos[ic + 1] - pos[ia + 1], wz = pos[ic + 2] - pos[ia + 2];
      const area = 0.5 * Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx);
      const ld = loaded[tetOfTri[t]];
      const exp = area / dA;
      let n = Math.floor(exp);
      if (rnd() < exp - n) n++;
      for (let q = 0; q < n; q++) {
        let r1 = rnd(), r2 = rnd();
        if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; }
        const px = pos[ia] + r1 * ux + r2 * wx, py = pos[ia + 1] + r1 * uy + r2 * wy, pz = pos[ia + 2] + r1 * uz + r2 * wz;
        const list = grid.get(`${Math.floor(px / h)},${Math.floor(py / h)},${Math.floor(pz / h)}`);
        let best = 1;
        if (list) for (const s of list) {
          const i = seg[s], j = seg[s + 1], a = i * 3, b = j * 3;
          const ex = pts[b] - pts[a], ey = pts[b + 1] - pts[a + 1], ez = pts[b + 2] - pts[a + 2];
          const L2 = ex * ex + ey * ey + ez * ez || 1e-30;
          let u = ((px - pts[a]) * ex + (py - pts[a + 1]) * ey + (pz - pts[a + 2]) * ez) / L2;
          u = u < 0 ? 0 : u > 1 ? 1 : u;
          const d = Math.hypot(px - pts[a] - u * ex, py - pts[a + 1] - u * ey, pz - pts[a + 2] - u * ez)
            - 0.5 * (width[i] + u * (width[j] - width[i]));
          if (d < best) best = d;
        }
        tot++; if (ld) totL++;
        if (best <= 0) { cov++; if (ld) covL++; continue; }
        gapHist[best < 0.05 ? 0 : best < 0.2 ? 1 : best < 0.45 ? 2 : 3]++;
        if (best > maxGap) maxGap = best;
        if (ld && best > maxGapL) maxGapL = best;
      }
    }
  }
  const pct = (a, b) => Math.round((1000 * a) / Math.max(b, 1)) / 10;
  return {
    coveragePct: pct(cov, tot), coverageLoadedPct: pct(covL, totL),
    widestVoidMm: Math.round(2 * maxGap * 100) / 100, widestVoidLoadedMm: Math.round(2 * maxGapL * 100) / 100,
    voidSharePct: gapHist.map((g) => pct(g, tot)),
  };
}

if (process.argv[1] && process.argv[1].endsWith('coverage.mjs')) {
  const [frd, walls = '0', flag] = process.argv.slice(2);
  const base = C.parseFrd(readFileSync(frd, 'utf8'));
  const p = { ...C.DEFAULTS, walls: +walls, gapFill: flag !== '--no-fill' };
  const mask = C.computeMask(base, p);
  const mesh = C.buildMesh(base);
  for (const [name, fn] of [['thari', C.slice], ['flat', C.sliceFlat]]) {
    const t = Date.now();
    const r = fn(base, mesh, mask, p);
    const cv = coverage(r, mesh, r.em.loaded);
    console.log(name.padEnd(6), `walls ${p.walls} fill ${p.gapFill}`, JSON.stringify({ pathM: r.metrics.pathLengthM,
      beadAngle: [r.metrics.beadAngleMedian, r.metrics.beadAngleP90], ...cv, ms: Date.now() - t }));
  }
}
