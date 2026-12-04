// Thari vs flat reference on one .frd: layer angle and bead angle to the load.
// usage: node test/compare_run.mjs <file.frd> [seam auto|none]
import { readFileSync } from 'node:fs';
import * as C from '../src/core.js';

const [file, seam = 'auto'] = process.argv.slice(2);
const model = C.parseFrd(readFileSync(file, 'utf8'));
const p = { ...C.DEFAULTS, seam };
const mask = C.computeMask(model, p);
const mesh = C.buildMesh(model);
const pick = (m) => ({
  layerAngle: m.angleMedian, layerAngleP90: m.angleP90, beadAngle: m.beadAngleMedian, beadAngleP90: m.beadAngleP90,
  tiltP99: m.tiltP99, layers: m.layers, paths: m.paths, pathLengthM: m.pathLengthM, seam: m.seamLayersPerTurn, ms: m.totalMs,
});
const t = C.slice(model, mesh, mask, p);
const f = C.sliceFlat(model, mesh, mask, p);
console.log(JSON.stringify({ file, loadedPct: mask.summary.loadedPct ?? mask.summary, thari: pick(t.metrics), flat: pick(f.metrics) }));
