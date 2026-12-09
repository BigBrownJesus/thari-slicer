// Thari Slicer pipeline handler: holds the model and runs the pipeline. Used inside a Web Worker,
// or on the page itself when workers are unavailable.
import * as C from './core.js';

export function createHandler(post) {
let pack = null, model = null, mesh = null, mask = null, label = '';
const progress = (stage, frac) => post({ type: 'progress', stage, frac });

async function decodePack(src) {
  // src: base64 text (inlined) or the fetched bytes; gzip unless the server already decoded it
  let bytes;
  if (typeof src === 'string') {
    const bin = atob(src);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else bytes = new Uint8Array(src);
  let ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const ds = new DecompressionStream('gzip');
    ab = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
  }
  const dv = new DataView(ab);
  if (dv.getUint32(0) !== 0x564d5331) throw new Error('Example data is damaged');
  const hl = dv.getUint32(4);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 8, hl)));
  const start = 8 + hl + ((4 - ((8 + hl) % 4)) % 4);
  return { header, blob: ab.slice(start) };
}

function cornerMag(m, msk) {
  const out = new Float32Array(m.nc), cls = new Uint8Array(m.nc);
  for (let c = 0; c < m.nc; c++) {
    const a = m.corners[c];
    out[c] = msk.mag[a];
    cls[c] = msk.flag[a] ? (msk.sign[a] > 0 ? 1 : 2) : 0;
  }
  return { mag: out, cls };
}

function loadedMessage(params) {
  mask = C.computeMask(model, params);
  const glyphs = C.maskGlyphs(model, mask, params.glyphCells);
  const cm = cornerMag(mesh, mask);
  const skinPos = new Float32Array(mesh.X);
  const skinTri = new Uint32Array(mesh.skinTri);
  const info = {
    label, nodes: model.nodeIds.length, cornerNodes: mesh.nc, tets: mesh.nt, stressBlocks: model.nStressBlocks,
    skipped: model.skippedElements, size: [mesh.hi[0] - mesh.lo[0], mesh.hi[1] - mesh.lo[1], mesh.hi[2] - mesh.lo[2]],
    lo: mesh.lo, hi: mesh.hi,
  };
  return {
    msg: { type: 'loaded', info, skin: { pos: skinPos, tri: skinTri }, glyphs, mask: mask.summary, nodeMag: cm.mag, nodeCls: cm.cls },
    transfer: [skinPos.buffer, skinTri.buffer, glyphs.pos.buffer, glyphs.dir.buffer, glyphs.cls.buffer, glyphs.mag.buffer,
      cm.mag.buffer, cm.cls.buffer],
  };
}

return async (d) => {
  try {
    if (d.cmd === 'init') {
      if (!d.b64 && !d.bin) { pack = null; post({ type: 'examples', list: [] }); return; }
      pack = await decodePack(d.bin || d.b64);
      post({ type: 'examples', list: pack.header.examples.map(({ key, label, desc, seam }) => ({ key, label, desc, seam })) });
    } else if (d.cmd === 'loadExample') {
      const ex = pack.header.examples.find((e) => e.key === d.key);
      progress('Reading example', 0.2);
      model = C.modelFromPack(pack.blob, pack.header, ex);
      label = ex.label;
      progress('Building mesh', 0.6);
      mesh = C.buildMesh(model);
      const { msg, transfer } = loadedMessage(d.params);
      msg.example = ex.key;
      post(msg, transfer);
    } else if (d.cmd === 'loadFile') {
      progress('Reading file', 0.02);
      const text = await d.file.text();
      model = C.parseFrd(text, (f) => progress('Parsing results', 0.05 + 0.6 * f));
      label = d.file.name;
      progress('Building mesh', 0.75);
      mesh = C.buildMesh(model);
      const { msg, transfer } = loadedMessage(d.params);
      post(msg, transfer);
    } else if (d.cmd === 'mask') {
      if (!model) return;
      const { msg, transfer } = loadedMessage(d.params);
      msg.type = 'mask';
      delete msg.skin;
      post(msg, transfer.slice(2));
    } else if (d.cmd === 'slice') {
      if (!model) return;
      // Thari, then the flat reference on the same part, for the comparison
      const r = C.slice(model, mesh, mask, d.params, (s, f) => progress(s, 0.82 * f));
      const fr = C.sliceFlat(model, mesh, mask, d.params, (s, f) => progress(s, 0.82 + 0.18 * f));
      const transfer = [];
      const pack1 = (res) => {
        const L = res.layers, P = res.paths;
        let nl = 0;
        for (let i = 0; i < P.ptLoaded.length; i++) nl += P.ptLoaded[i];
        res.metrics.loadedPointPct = Math.round((1000 * nl) / Math.max(P.ptLoaded.length, 1)) / 10;
        transfer.push(L.pos.buffer, L.tri.buffer, L.tStart.buffer, L.vStart.buffer, L.levels.buffer, P.pts.buffer, P.nrm.buffer,
          P.thick.buffer, P.width.buffer, P.pathKind.buffer, P.ptLoaded.buffer, P.ptAngle.buffer, P.pathStart.buffer, P.pathLayer.buffer, res.skinG.buffer);
        return {
          metrics: res.metrics,
          layers: { pos: L.pos, tri: L.tri, tStart: L.tStart, vStart: L.vStart, levels: L.levels },
          paths: { pts: P.pts, nrm: P.nrm, thick: P.thick, width: P.width, kind: P.pathKind, loaded: P.ptLoaded, angle: P.ptAngle, pathStart: P.pathStart, pathLayer: P.pathLayer, length: P.length },
          skinG: res.skinG,
        };
      };
      post({ type: 'sliced', thari: pack1(r), flat: pack1(fr) }, transfer);
    }
  } catch (err) {
    post({ type: 'error', message: err && err.message ? err.message : String(err), cmd: d.cmd });
  }
};
}
