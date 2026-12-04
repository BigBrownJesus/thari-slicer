// Pack the built-in examples into one gzip binary: inlined in the app, or fetched next to it.
// usage (from app/): node tools/pack_examples.mjs build/examples.bin.gz
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import * as C from '../src/core.js';

const E = new URL('../../examples', import.meta.url).pathname;
const sources = [
  { key: 'cone-twist', file: `${E}/cone/cone_twist.frd`, mesh: 'cone', label: 'Cone hull, twist',
    desc: 'Hollow rounded cone, 3 mm wall, base fixed, 2 N·m twist at the tip', seam: 'auto' },
  { key: 'cone-side', file: `${E}/cone/cone_side.frd`, mesh: 'cone', label: 'Cone hull, side load',
    desc: 'Same cone, 50 N sideways at the tip, bending about the base', seam: 'auto' },
  { key: 'bar-axial', file: `${E}/bar/bar_axial.frd`, mesh: 'bar', label: 'Bar, axial pull',
    desc: '120 × 20 × 20 mm bar on the bed, one end fixed, 600 N along the bar', seam: 'auto' },
  { key: 'bar-side', file: `${E}/bar/bar_side.frd`, mesh: 'bar', label: 'Bar, side load',
    desc: 'Same bar, 40 N sideways at the free end', seam: 'auto' },
  { key: 'bar-twist', file: `${E}/bar/bar_twist.frd`, mesh: 'bar', label: 'Bar, twist',
    desc: 'Same bar, 8 N·m twist about its length', seam: 'auto' },
  { key: 'bracket', file: `${E}/bracket/bracket_bend.frd`, mesh: 'bracket', label: 'L-bracket, in-plane bend',
    desc: 'Flat L-bracket, one arm fixed, 50 N on the other arm tip', seam: 'auto' },
];

const chunks = [];
let off = 0;
const push = (typed) => {
  const pad = (4 - (off % 4)) % 4;
  if (pad) { chunks.push(new Uint8Array(pad)); off += pad; }
  const at = off;
  chunks.push(new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength));
  off += typed.byteLength;
  return at;
};
const meshes = [], meshIndex = {}, examples = [];
for (const s of sources) {
  const m = C.parseFrd(readFileSync(s.file, 'utf8'));
  const nn = m.nodeIds.length, nt = m.tets.length / 10;
  const npe = m.tetNpe[0];
  if (!(s.mesh in meshIndex)) {
    const idx16 = nn < 65536;
    const conn = idx16 ? new Uint16Array(nt * npe) : new Int32Array(nt * npe);
    for (let e = 0; e < nt; e++) for (let k = 0; k < npe; k++) conn[e * npe + k] = m.tets[e * 10 + k];
    meshIndex[s.mesh] = meshes.length;
    meshes.push({ name: s.mesh, nodes: nn, tets: nt, npe, idx16, xyz: push(Float32Array.from(m.xyz)), conn: push(conn), _xyz: m.xyz });
  } else {
    const ref = meshes[meshIndex[s.mesh]]._xyz;
    let maxd = 0;
    for (let i = 0; i < ref.length; i++) maxd = Math.max(maxd, Math.abs(ref[i] - m.xyz[i]));
    if (maxd > 1e-9 || ref.length !== m.xyz.length) throw new Error(`${s.key}: mesh differs from ${s.mesh}`);
  }
  if (m.has.some((h) => !h)) throw new Error(`${s.key}: some nodes have no stress`);
  examples.push({ key: s.key, label: s.label, desc: s.desc, seam: s.seam, mesh: meshIndex[s.mesh], stress: push(Float32Array.from(m.stress)) });
}
const header = { version: 1, meshes: meshes.map(({ _xyz, ...r }) => r), examples };
const hj = new TextEncoder().encode(JSON.stringify(header));
const head = new Uint8Array(8);
new DataView(head.buffer).setUint32(0, 0x564d5331); // 'VMS1'
new DataView(head.buffer).setUint32(4, hj.length);
const hpad = (4 - ((8 + hj.length) % 4)) % 4;
const body = new Uint8Array(off);
let p = 0;
for (const c of chunks) { body.set(c, p); p += c.length; }
const all = new Uint8Array(8 + hj.length + hpad + off);
all.set(head, 0); all.set(hj, 8); all.set(body, 8 + hj.length + hpad);
const gz = gzipSync(all, { level: 9 });
writeFileSync(process.argv[2], gz);
console.log(`examples: raw ${(all.length / 1e6).toFixed(2)} MB, gzip ${(gz.length / 1e6).toFixed(2)} MB, base64 ~${(gz.length * 4 / 3 / 1e6).toFixed(2)} MB`);
