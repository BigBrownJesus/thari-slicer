// Thari toolpaths in a Creality Print G-code, for a flat-layer print on a 3-axis printer.
// Takes a G-code sliced in Creality Print (one copy of the part, not rotated) as the template and keeps its
// start code, temperatures, fan, layer markers and end code. Each layer's moves between
// EXCLUDE_OBJECT_START and EXCLUDE_OBJECT_END are replaced with Thari bead paths sliced at the same layer
// heights, extruded with the template's line cross-section, flow ratio, speeds, accelerations, retraction
// and Z hop.
// Low-stress material takes bead directions pulled towards the outline tangent (outlinePull 1), and bead gaps
// are closed with inserted beads only (no plain ±45 patches), which gave the cleanest flat layers.
// usage (from app/): node tools/thari_gcode.mjs <template.gcode> <part.frd> <out.gcode> [walls] [bead]
import { readFileSync, writeFileSync } from 'node:fs';
import * as C from '../src/core.js';

const [tplPath, frdPath, outPath, wallsArg, beadArg] = process.argv.slice(2);
if (!outPath) { console.error('usage: node tools/thari_gcode.mjs <template.gcode> <part.frd> <out.gcode> [walls] [bead]'); process.exit(1); }
const tpl = readFileSync(tplPath, 'utf8').split('\n');

// settings from the template's config block (first extruder)
const cfg = {};
for (const l of tpl) { const m = l.match(/^; (\w+) = (.*)$/); if (m) cfg[m[1]] = m[2]; }
const first = (k, d) => (cfg[k] !== undefined ? parseFloat(String(cfg[k]).split(',')[0]) : d);
const pct = (k, base) => (String(cfg[k] || '').endsWith('%') ? (base * parseFloat(cfg[k])) / 100 : first(k, base));
const S = {
  walls: wallsArg !== undefined ? +wallsArg : first('wall_loops', 2),
  bead: beadArg !== undefined ? +beadArg : first('outer_wall_line_width', 0.42),
  fil: first('filament_diameter', 1.75), flow: first('filament_flow_ratio', 1), maxVol: first('filament_max_volumetric_speed', 15),
  vWall: first('outer_wall_speed', 100), vInfill: first('internal_solid_infill_speed', 150),
  v0Wall: first('initial_layer_speed', 40), v0Infill: first('initial_layer_infill_speed', 60), vTravel: first('travel_speed', 300),
  ret: first('retraction_length', 0.8), vRet: first('retraction_speed', 40), vDeret: first('deretraction_speed', 40) || first('retraction_speed', 40),
  minTravel: first('retraction_minimum_travel', 1), hop: first('z_hop', 0.4),
  aWall: first('outer_wall_acceleration', 5000), aDefault: first('default_acceleration', 10000),
  aTravel: first('travel_acceleration', 10000), a0: first('initial_layer_acceleration', 2000),
};
S.aInfill = pct('internal_solid_infill_acceleration', S.aDefault);
const aFil = Math.PI * (S.fil / 2) ** 2;

// layers of the template: top height and thickness
const layerZ = [], layerH = [];
for (let i = 0; i < tpl.length; i++) {
  if (!tpl[i].startsWith(';LAYER_CHANGE')) continue;
  const z = parseFloat(tpl[i + 1].split(':').pop()), h = parseFloat(tpl[i + 2].split(':').pop());
  layerZ.push(z); layerH.push(h);
}
// object placement: template bounding box against the part's
const def = tpl.find((l) => l.startsWith('EXCLUDE_OBJECT_DEFINE'));
const poly = JSON.parse(def.match(/POLYGON=(\[.*\])/)[1]);
const base = C.parseFrd(readFileSync(frdPath, 'utf8'));
const mesh = C.buildMesh(base);
const dx = Math.min(...poly.map((p) => p[0])) - mesh.lo[0], dy = Math.min(...poly.map((p) => p[1])) - mesh.lo[1];

// Thari slice on the same layers (cut at mid-height of each printed layer)
const p = { ...C.DEFAULTS, walls: S.walls, bead: S.bead, layer: layerH[layerH.length - 1], outlinePull: 1, plainInfillRatio: 0 };
const mask = C.computeMask(base, p);
const levels = layerZ.map((z, k) => Math.min(z - layerH[k] / 2, mesh.hi[2] - 0.02));
const res = C.slicePlanar(base, mesh, mask, p, levels, layerH);
const { pts, width, pathStart, pathLayer, pathKind } = res.paths;

// print order per layer: walls first, then nearest next path (either direction)
const pathLen = (k) => { let s = 0; for (let i = pathStart[k] + 1; i < pathStart[k + 1]; i++) s += Math.hypot(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2]); return s; };
const MINLEN = 0.6;
const order = layerZ.map(() => []);
{
  const byL = layerZ.map(() => []);
  for (let k = 0; k < pathLayer.length; k++) if (pathStart[k + 1] - pathStart[k] >= 2 && pathLen(k) >= MINLEN) byL[pathLayer[k]].push(k);
  byL.forEach((ks, L) => {
    const walls = ks.filter((k) => pathKind[k] === 2), rest = ks.filter((k) => pathKind[k] !== 2);
    let cx = null, cy = null;
    const take = (pool) => {
      while (pool.length) {
        let best = 0, bd = Infinity, rev = false;
        if (cx !== null) for (let j = 0; j < pool.length; j++) {
          const k = pool[j], a = pathStart[k], b = pathStart[k + 1] - 1;
          const da = Math.hypot(pts[a * 3] - cx, pts[a * 3 + 1] - cy), db = Math.hypot(pts[b * 3] - cx, pts[b * 3 + 1] - cy);
          if (da < bd) { bd = da; best = j; rev = false; }
          if (db < bd) { bd = db; best = j; rev = true; }
        }
        const k = pool.splice(best, 1)[0];
        order[L].push([k, rev]);
        const e = rev ? pathStart[k] : pathStart[k + 1] - 1;
        cx = pts[e * 3]; cy = pts[e * 3 + 1];
      }
    };
    take(walls); take(rest);
  });
}
// inside test for travel: layer area rasterised at 0.1 mm, shrunk by 0.3 mm
const GR = 0.1, gx0 = mesh.lo[0] - 1, gy0 = mesh.lo[1] - 1;
const GW = Math.ceil((mesh.hi[0] - mesh.lo[0] + 2) / GR), GH = Math.ceil((mesh.hi[1] - mesh.lo[1] + 2) / GR);
const inside = layerZ.map((_, L) => {
  const { tri, tStart, pos } = res.layers;
  let m = new Uint8Array(GW * GH);
  for (let t = tStart[L]; t < tStart[L + 1]; t++) {
    const v = [tri[t * 3], tri[t * 3 + 1], tri[t * 3 + 2]].map((i) => [pos[i * 3], pos[i * 3 + 1]]);
    const xs = v.map((q) => q[0]), ys = v.map((q) => q[1]);
    const i0 = Math.max(0, Math.floor((Math.min(...xs) - gx0) / GR)), i1 = Math.min(GW - 1, Math.ceil((Math.max(...xs) - gx0) / GR));
    const j0 = Math.max(0, Math.floor((Math.min(...ys) - gy0) / GR)), j1 = Math.min(GH - 1, Math.ceil((Math.max(...ys) - gy0) / GR));
    const cr = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = gx0 + (i + 0.5) * GR, y = gy0 + (j + 0.5) * GR;
      const c0 = cr(v[0], v[1], x, y), c1 = cr(v[1], v[2], x, y), c2 = cr(v[2], v[0], x, y);
      if ((c0 >= 0 && c1 >= 0 && c2 >= 0) || (c0 <= 0 && c1 <= 0 && c2 <= 0)) m[j * GW + i] = 1;
    }
  }
  for (let r = 0; r < 3; r++) {
    const n = new Uint8Array(GW * GH);
    for (let j = 1; j < GH - 1; j++) for (let i = 1; i < GW - 1; i++) {
      const o = j * GW + i;
      n[o] = m[o] & m[o - 1] & m[o + 1] & m[o - GW] & m[o + GW];
    }
    m = n;
  }
  return m;
});
const travelInside = (L, x0, y0, x1, y1) => {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 0.1));
  for (let s = 0; s <= n; s++) {
    const x = x0 + ((x1 - x0) * s) / n - dx, y = y0 + ((y1 - y0) * s) / n - dy;
    const i = Math.floor((x - gx0) / GR), j = Math.floor((y - gy0) / GR);
    if (i < 0 || j < 0 || i >= GW || j >= GH || !inside[L][j * GW + i]) return false;
  }
  return true;
};
let nRetract = 0;

const f3 = (v) => (Math.round(v * 1000) / 1000).toString().replace(/^(-?)0\./, '$1.');
const f5 = (v) => (Math.round(v * 100000) / 100000).toString().replace(/^(-?)0\./, '$1.');
let cx = null, cy = null, ePrinted = 0, maxFlow = 0;
const stats = [];
function layerMoves(L) {
  const out = [], z = layerZ[L], h = layerH[L], firstLayer = L === 0;
  let started = false, kindNow = -1, fNow = 0, wNow = -1, eL = 0, nPaths = 0;
  const lift = () => out.push(`G1 Z${f3(z + S.hop)} F${S.vTravel * 60}`);
  for (const [k, rev] of order[L]) {
    const a = pathStart[k], b = pathStart[k + 1];
    nPaths++;
    const idx = (n) => (rev ? b - 1 - (n - a) : n);
    const X = (n) => pts[idx(n) * 3] + dx, Y = (n) => pts[idx(n) * 3 + 1] + dy, Wd = (n) => width[idx(n)];
    const sx = X(a), sy = Y(a);
    if (!started) {
      out.push(`SET_VELOCITY_LIMIT ACCEL=${S.aTravel} ACCEL_TO_DECEL=${S.aTravel}`);
      out.push(`G1 X${f3(sx)} Y${f3(sy)} Z${f3(z + S.hop)} F${S.vTravel * 60}`, `G1 Z${f3(z)}`, `G1 E${f3(S.ret)} F${S.vDeret * 60}`);
      started = true;
    } else {
      const d = Math.hypot(sx - cx, sy - cy);
      if (d > S.minTravel && !travelInside(L, cx, cy, sx, sy)) {
        nRetract++;
        out.push(`G1 E-${f3(S.ret)} F${S.vRet * 60}`, `SET_VELOCITY_LIMIT ACCEL=${S.aTravel} ACCEL_TO_DECEL=${S.aTravel}`);
        lift();
        out.push(`G1 X${f3(sx)} Y${f3(sy)} F${S.vTravel * 60}`, `G1 Z${f3(z)}`, `G1 E${f3(S.ret)} F${S.vDeret * 60}`);
        kindNow = -1;
      } else if (d > 1e-4) {
        if (d > S.minTravel) out.push(`SET_VELOCITY_LIMIT ACCEL=${S.aTravel} ACCEL_TO_DECEL=${S.aTravel}`), (kindNow = -1);
        out.push(`G1 X${f3(sx)} Y${f3(sy)} F${S.vTravel * 60}`);
        fNow = 0;
      }
    }
    const wall = pathKind[k] === 2;
    if (kindNow !== (wall ? 1 : 0)) {
      kindNow = wall ? 1 : 0;
      const acc = firstLayer ? S.a0 : wall ? S.aWall : S.aInfill;
      out.push(`SET_VELOCITY_LIMIT ACCEL=${acc} ACCEL_TO_DECEL=${acc}`, wall ? ';TYPE:Outer wall' : ';TYPE:Internal solid infill');
      fNow = 0;
    }
    const vFeat = firstLayer ? (wall ? S.v0Wall : S.v0Infill) : wall ? S.vWall : S.vInfill;
    // merge segments while the dropped points stay within 0.015 mm of the chord and the width within 0.05 mm
    const keep = [a];
    {
      let s0 = a;
      for (let i = a + 2; i < b; i++) {
        const x0 = X(s0), y0 = Y(s0), x1 = X(i), y1 = Y(i), L = Math.hypot(x1 - x0, y1 - y0);
        let ok = L < 3 && L > 1e-6;
        for (let j = s0 + 1; ok && j < i; j++) {
          const dev = Math.abs((x1 - x0) * (Y(j) - y0) - (y1 - y0) * (X(j) - x0)) / L;
          if (dev > 0.015 || Math.abs(Wd(j) - Wd(s0)) > 0.05) ok = false;
        }
        if (!ok) { keep.push(i - 1); s0 = i - 1; }
      }
      keep.push(b - 1);
    }
    for (let q = 1; q < keep.length; q++) {
      const i0 = keep[q - 1], i = keep[q];
      const x = X(i), y = Y(i), len = Math.hypot(x - X(i0), y - Y(i0));
      if (len < 1e-4) continue;
      let wl = 0, ll = 0;
      for (let j = i0 + 1; j <= i; j++) { const sl = Math.hypot(X(j) - X(j - 1), Y(j) - Y(j - 1)); wl += sl * 0.5 * (Wd(j) + Wd(j - 1)); ll += sl; }
      const w = ll > 0 ? wl / ll : Wd(i);
      const area = (h * wl) / Math.max(len, 1e-9) || h * w;
      const e = (len * area * S.flow) / aFil;
      const v = Math.min(vFeat, S.maxVol / area);
      if (Math.abs(w - wNow) > 0.03) { out.push(`;WIDTH:${f3(w + h * (1 - Math.PI / 4))}`); wNow = w; }
      if (Math.abs(v * 60 - fNow) > 0.05 * fNow) { out.push(`G1 F${Math.round(v * 60)}`); fNow = v * 60; }
      out.push(`G1 X${f3(x)} Y${f3(y)} E${f5(e)}`);
      eL += e;
      maxFlow = Math.max(maxFlow, area * v);
    }
    cx = X(b - 1); cy = Y(b - 1);
  }
  if (started) { out.push(`G1 E-${f3(S.ret)} F${S.vRet * 60}`); lift(); }
  ePrinted += eL;
  stats.push({ layer: L, z, h, paths: nPaths, e: Math.round(eL * 1000) / 1000 });
  return out;
}

// splice
const motion = /^(G0|G1|G2|G3|G17)\b/, keepState = /^(M106|M107|M104|M109|M140|M190|M141|M191|M73)\b/;
const out = [];
let L = 0, i = 0;
while (i < tpl.length) {
  const l = tpl[i];
  if (l.startsWith('; generated by')) { out.push(l, '; toolpaths: Thari Slicer (bead paths along the load), template settings kept'); i++; continue; }
  if (!l.startsWith('EXCLUDE_OBJECT_START')) { out.push(l); i++; continue; }
  let e = i + 1;
  while (e < tpl.length && !tpl[e].startsWith('EXCLUDE_OBJECT_END')) e++;
  const seg = tpl.slice(i + 1, e);
  let lc = seg.findIndex((s) => s.startsWith(';LAYER_CHANGE'));
  if (lc < 0) lc = seg.length;
  out.push(l);
  for (const s of seg.slice(0, lc)) if (keepState.test(s)) out.push(s);
  out.push(...layerMoves(L));
  for (const s of seg.slice(lc)) if (!motion.test(s)) out.push(s);
  L++;
  i = e;
}
writeFileSync(outPath, out.join('\n'));
const tplE = (() => {
  let s = 0, inObj = false;
  for (const l of tpl) {
    if (l.startsWith('EXCLUDE_OBJECT_START')) inObj = true;
    else if (l.startsWith('EXCLUDE_OBJECT_END')) inObj = false;
    else if (inObj && /^G[123] /.test(l) && / [XY]/.test(l)) { const m = l.match(/ E([-\d.]+)/); if (m && +m[1] > 0) s += +m[1]; }
  }
  return s;
})();
console.log(JSON.stringify({ layers: layerZ.length, replaced: L, offset: [dx, dy], settings: S, slice: res.metrics,
  retractions: nRetract, extrusionMm: { thari: Math.round(ePrinted * 10) / 10, template: Math.round(tplE * 10) / 10 }, maxFlowMm3s: Math.round(maxFlow * 10) / 10 }, null, 1));
