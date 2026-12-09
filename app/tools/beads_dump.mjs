// Bead segments of a slice, for the plane-stress check (tools/fea_plane.py).
// Writes Float32 records [x0, y0, x1, y1, kind, layer]; kind 0 steered, 1 inserted, 2 wall, 3 plain infill.
// usage (from app/): node tools/beads_dump.mjs <case.frd> <walls> <out.bin> [thari|flat]
import { readFileSync, writeFileSync } from 'node:fs';
import * as C from '../src/core.js';

const [frd, walls = '0', out, which = 'thari'] = process.argv.slice(2);
if (!out) { console.error('usage: node tools/beads_dump.mjs <case.frd> <walls> <out.bin> [thari|flat]'); process.exit(1); }
const base = C.parseFrd(readFileSync(frd, 'utf8'));
const p = { ...C.DEFAULTS, walls: +walls };
const mask = C.computeMask(base, p);
const mesh = C.buildMesh(base);
const r = (which === 'flat' ? C.sliceFlat : C.slice)(base, mesh, mask, p);
const { pts, pathStart, pathLayer, pathKind } = r.paths;
const rec = [];
for (let k = 0; k + 1 < pathStart.length; k++) {
  const kind = pathKind ? pathKind[k] : 0;
  for (let i = pathStart[k] + 1; i < pathStart[k + 1]; i++) {
    rec.push(pts[i * 3 - 3], pts[i * 3 - 2], pts[i * 3], pts[i * 3 + 1], kind, pathLayer[k]);
  }
}
writeFileSync(out, Buffer.from(Float32Array.from(rec).buffer));
console.log(`${which}: ${rec.length / 6} segments, ${r.metrics.layers} layers, walls ${p.walls} -> ${out}`);
