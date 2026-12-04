// Node harness: run the JS core on an .frd and print stage metrics as JSON.
// usage: node test/node_run.mjs <file.frd> <seam none|auto> [maxTilt]
import { readFileSync } from 'node:fs';
import * as C from '../src/core.js';

const [file, seam = 'none', maxTilt = '90'] = process.argv.slice(2);
const t0 = Date.now();
const model = C.parseFrd(readFileSync(file, 'utf8'));
const tParse = Date.now() - t0;
const p = { ...C.DEFAULTS, seam, maxTilt: +maxTilt };
const mask = C.computeMask(model, p);
const mesh = C.buildMesh(model);
const res = C.slice(model, mesh, mask, p);
const out = {
  parseMs: tParse, nodes: model.nodeIds.length, cornerNodes: mesh.nc, tets: mesh.nt, mask: mask.summary,
  metrics: res.metrics, layerTriangles: res.layers.tri.length / 3,
};
// mask direction check for the cone (angle to meridian), body nodes only
const a = Math.atan(40 / 110), zc = 110 - 10 / Math.sin(a), zt = zc + 10 * Math.sin(a);
const angs = [];
for (let i = 0; i < model.has.length; i++) {
  const x = model.xyz[i * 3], y = model.xyz[i * 3 + 1], z = model.xyz[i * 3 + 2];
  if (!(z > 8 && z < zt - 8) || !mask.flag[i]) continue;
  const r = Math.hypot(x, y);
  const mx = -Math.sin(a) * x / r, my = -Math.sin(a) * y / r, mz = Math.cos(a);
  const d = mask.dir.subarray(i * 3, i * 3 + 3);
  angs.push(Math.acos(Math.min(1, Math.abs(d[0] * mx + d[1] * my + d[2] * mz))) * 180 / Math.PI);
}
angs.sort((u, v) => u - v);
out.maskFlaggedBodyAngleToMeridianMedian = angs.length ? Math.round(angs[angs.length >> 1] * 10) / 10 : null;
console.log(JSON.stringify(out, null, 1));
