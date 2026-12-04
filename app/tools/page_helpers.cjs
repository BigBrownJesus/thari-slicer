// Scene helpers injected into the built app page by the image tools (render_story.cjs, render_figs.cjs).
// They build extra geometry from constructors already in the scene, so the app bundle needs no changes.
// Each function is serialised with toString() and runs in the page, on window.__vms.

function storyKit() {
  const v = window.__vms;
  if (!v.obj.headB) { const t = v.S.tab; v.setTab('twin'); v.setTab(t); }   // builds the machine, whose parts lend their constructors
  const Mesh = v.obj.skin.constructor, Mat = v.obj.ghost.material.constructor, Group = v.bed.constructor;
  const V3 = v.camera.position.constructor, Q = v.camera.quaternion.constructor;
  const Geo = v.obj.skin.geometry.constructor, Attr = v.obj.skin.geometry.getAttribute('position').constructor;
  const LMat = v.obj.skin.material.constructor;
  let Cyl = null, Box = null;
  v.obj.headB.traverse((o) => {
    if (o.geometry && o.geometry.type === 'CylinderGeometry' && !Cyl) Cyl = o.geometry.constructor;
    if (o.geometry && o.geometry.type === 'BoxGeometry' && !Box) Box = o.geometry.constructor;
  });
  const kit = {};

  kit.clear = (name) => { const o = v.bed.getObjectByName(name); if (o) { v.bed.remove(o); o.traverse((c) => { if (c.geometry) c.geometry.dispose(); }); } };

  // load arrows, a curved twist arrow and the fixed-end plate, attached to the bed so they move with the part
  kit.overlay = (spec) => {
    kit.clear('story');
    if (!spec) return;
    const g = new Group();
    g.name = 'story';
    const mat = new Mat({ color: spec.color || 0xffffff, transparent: true, opacity: spec.opacity || 0.95 });
    const seg = (a, b, r) => {
      const A = new V3(...a), B = new V3(...b), d = B.clone().sub(A), L = d.length();
      const m = new Mesh(new Cyl(r, r, L, 16), mat);
      m.position.copy(A).addScaledVector(d, 0.5);
      m.quaternion.copy(new Q().setFromUnitVectors(new V3(0, 1, 0), d.normalize()));
      g.add(m);
    };
    const head = (tip, dir, r) => {
      const D = new V3(...dir).normalize(), hl = r * 5;
      const m = new Mesh(new Cyl(0, r * 2.6, hl, 20), mat);
      m.position.copy(new V3(...tip)).addScaledVector(D, -hl / 2);
      m.quaternion.copy(new Q().setFromUnitVectors(new V3(0, 1, 0), D));
      g.add(m);
    };
    for (const a of spec.arrows || []) {
      const r = a.r || 0.6, d = a.to.map((x, i) => x - a.from[i]), L = Math.hypot(...d), u = d.map((x) => x / L), hl = r * 5;
      const s0 = a.both ? a.from.map((x, i) => x + u[i] * hl) : a.from, s1 = a.to.map((x, i) => x - u[i] * hl);
      seg(s0, s1, r);
      head(a.to, u, r);
      if (a.both) head(a.from, u.map((x) => -x), r);
    }
    if (spec.twist) {
      // curved arrow round an axis (x or z) through c
      const { c, R, a0, a1, r, axis = 'x' } = spec.twist, n = 28;
      const P = (t) => (axis === 'x' ? [c[0], c[1] + R * Math.cos(t), c[2] + R * Math.sin(t)] : [c[0] + R * Math.cos(t), c[1] + R * Math.sin(t), c[2]]);
      for (let i = 0; i < n; i++) seg(P(a0 + ((a1 - a0) * i) / n), P(a0 + ((a1 - a0) * (i + 1)) / n), r);
      const t = a1, sg = Math.sign(a1 - a0);
      const tan = (axis === 'x' ? [0, -Math.sin(t), Math.cos(t)] : [-Math.sin(t), Math.cos(t), 0]).map((x) => x * sg);
      head(P(a1).map((x, i) => x + tan[i] * r * 4), tan, r);
    }
    if (spec.fixed) {
      const f = spec.fixed;
      const m = new Mesh(new Box(...f.size), new Mat({ color: 0x8a919c }));
      m.position.set(...f.at);
      g.add(m);
    }
    v.bed.add(g);
  };

  // beads of a few layers as flat ribbons one bead wide, so the top layer hides the ones below
  // spec: { layers: [k0, k1], window: { x0, x1 }, width, dimBelow }  returns { top, count }
  kit.ribbons = (spec) => {
    kit.clear('ribbons');
    const Pth = v.data.paths, col = v.obj.twinPaths.geometry.getAttribute('color').array, pos = v.obj.twinPaths.geometry.getAttribute('position').array;
    const w = spec.window;
    let top = spec.top;
    if (top == null) {
      top = -1;
      for (let j = 0; j < Pth.pathLayer.length; j++) {
        for (let i = Pth.pathStart[j]; i < Pth.pathStart[j + 1]; i++) {
          const x = Pth.pts[i * 3], z = Pth.pts[i * 3 + 2];
          if (x > w.x0 && x < w.x1 && z > w.z) { top = Math.max(top, Pth.pathLayer[j]); break; }
        }
      }
    }
    const g = new Group();
    g.name = 'ribbons';
    const hw = (spec.width || 0.38) / 2, out = {};
    for (const [k, dim, name] of [[top - 1, spec.dimBelow == null ? 0.45 : spec.dimBelow, 'below'], [top, 1, 'top']]) {
      if (k < 0) continue;
      const s0 = v.data.segStart[v.data.layerPathStart[k]], s1 = v.data.segStart[v.data.layerPathStart[k + 1]];
      const P = [], Cc = [];
      for (let s = s0; s < s1; s++) {
        const ax = pos[s * 6], ay = pos[s * 6 + 1], az = pos[s * 6 + 2], bx = pos[s * 6 + 3], by = pos[s * 6 + 4], bz = pos[s * 6 + 5];
        if (Math.max(ax, bx) < w.x0 - 3 || Math.min(ax, bx) > w.x1 + 3) continue;
        let dx = bx - ax, dy = by - ay;
        const m = Math.hypot(dx, dy) || 1;
        const nx = (-dy / m) * hw, ny = (dx / m) * hw;
        const zl = name === 'top' ? 0.12 : 0;
        const q = [[ax + nx, ay + ny, az + zl], [ax - nx, ay - ny, az + zl], [bx + nx, by + ny, bz + zl], [bx - nx, by - ny, bz + zl]];
        for (const i of [0, 1, 2, 2, 1, 3]) P.push(...q[i]);
        const c = [col[s * 6] * dim, col[s * 6 + 1] * dim, col[s * 6 + 2] * dim];
        for (let i = 0; i < 6; i++) Cc.push(...c);
      }
      const geo = new Geo();
      geo.setAttribute('position', new Attr(new Float32Array(P), 3));
      geo.setAttribute('color', new Attr(new Float32Array(Cc), 3));
      const m = new Mesh(geo, new Mat({ vertexColors: true, side: 2 }));
      m.name = name;
      g.add(m);
      out[name] = P.length / 18;
    }
    v.bed.add(g);
    return { top, count: out.top || 0 };
  };
  kit.ribbonProgress = (f) => {
    const g = v.bed.getObjectByName('ribbons');
    const m = g && g.getObjectByName('top');
    if (m) m.geometry.setDrawRange(0, Math.round((m.geometry.getAttribute('position').count / 6) * f) * 6);
  };

  // layer lines on the part skin as ribbons that face the camera, so they read at any image size
  kit.skinRibbons = (spec) => {
    kit.clear('skinribbons');
    const L = v.obj.skinLines.geometry.getAttribute('position').array;
    const cam = v.camera.position, hw = (spec.width || 0.5) / 2;
    const P = [];
    for (let i = 0; i < L.length; i += 6) {
      const a = [L[i], L[i + 1], L[i + 2]], b = [L[i + 3], L[i + 4], L[i + 5]];
      const mid = a.map((x, k) => (x + b[k]) / 2), vdir = [cam.x - mid[0], cam.y - mid[1], cam.z - mid[2]];
      const vm = Math.hypot(...vdir), vd = vdir.map((x) => x / vm);
      const s = b.map((x, k) => x - a[k]);
      let n = [s[1] * vd[2] - s[2] * vd[1], s[2] * vd[0] - s[0] * vd[2], s[0] * vd[1] - s[1] * vd[0]];
      const nm = Math.hypot(...n) || 1;
      n = n.map((x) => (x / nm) * hw);
      const lift = vd.map((x) => x * 0.15);
      const q = [a.map((x, k) => x + n[k] + lift[k]), a.map((x, k) => x - n[k] + lift[k]), b.map((x, k) => x + n[k] + lift[k]), b.map((x, k) => x - n[k] + lift[k])];
      for (const j of [0, 1, 2, 2, 1, 3]) P.push(...q[j]);
    }
    const geo = new Geo();
    geo.setAttribute('position', new Attr(new Float32Array(P), 3));
    const m = new Mesh(geo, new Mat({ color: spec.color || 0xc8283c, side: 2 }));
    m.name = 'skinribbons';
    v.bed.add(m);
  };

  // colour the part skin from one value per node, through a colour ramp; plain light skin when values is null
  kit.skinColours = (values, stops, plain) => {
    const tri = v.data.skin.tri, colA = v.obj.skin.geometry.getAttribute('color');
    const C = v.obj.ghost.material.color.constructor;
    const lut = [];
    for (let i = 0; values && i <= 256; i++) {
      const t = i / 256;
      let c = stops[stops.length - 1][1];
      for (let k = 1; k < stops.length; k++) if (t <= stops[k][0]) {
        const [t0, a] = stops[k - 1], [t1, b] = stops[k], u = (t - t0) / (t1 - t0 || 1);
        const ca = new C(a), cb = new C(b);
        c = new C().setRGB(ca.r + (cb.r - ca.r) * u, ca.g + (cb.g - ca.g) * u, ca.b + (cb.b - ca.b) * u);
        break;
      }
      lut.push(typeof c === 'number' ? new C(c) : c);
    }
    const pc = new C(plain || 0xdfe3e8);
    for (let k = 0; k < tri.length; k++) {
      const c = values ? lut[Math.max(0, Math.min(256, Math.round(values[tri[k]] * 256)))] : pc;
      colA.array[k * 3] = c.r; colA.array[k * 3 + 1] = c.g; colA.array[k * 3 + 2] = c.b;
    }
    colA.needsUpdate = true;
    v.obj.skin.material.polygonOffset = true; v.obj.skin.material.polygonOffsetFactor = 1; v.obj.skin.material.polygonOffsetUnits = 2;
    v.obj.skin.material.needsUpdate = true;
  };

  // camera from a target, a direction and a distance
  kit.camera = (view) => {
    const t = view.target, d = view.dir, m = Math.hypot(...d);
    v.controls.enableDamping = false;
    v.camera.fov = view.fov || 35;
    v.controls.target.set(...t);
    v.camera.position.set(t[0] + (d[0] / m) * view.dist, t[1] + (d[1] / m) * view.dist, t[2] + (d[2] / m) * view.dist);
    v.camera.near = 1; v.camera.far = 5000; v.camera.updateProjectionMatrix(); v.controls.update();
  };

  kit.hideAll = () => {
    for (const k of ['skin', 'ghost', 'glyphs', 'stl', 'layers', 'layerHi', 'skinLines', 'paths', 'pathHi', 'twinPaths']) if (v.obj[k]) v.obj[k].visible = false;
    v.machine.visible = false;
    v.bed.position.y = 0;
  };

  kit.shot = () => { v.controls.update(); v.renderer.render(v.scene, v.camera); return v.renderer.domElement.toDataURL('image/png'); };
  window.__kit = kit;
  return true;
}

module.exports = { storyKit };
