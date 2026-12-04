// Render twin frames of the built demo, Thari and flat, for the comparison GIF and stills.
// usage (from app/): NODE_PATH=$(npm root -g) node tools/render_twin.cjs <docs_dir> <out_dir> <spec.json>
// spec: { "width": 800, "height": 560, "frames": 48, "examples": ["bar-axial", ...],
//         "view": { "target": [x,y,z], "dir": [x,y,z], "dist": mm }, "tab": "twin", "fracs": [optional list] }
// Writes <out>/<example>_<mode>_<nnn>.png (canvas only, transparent background) and <out>/metrics.json.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const http = require('http');

const [DOCS, OUT, SPEC] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8'));
fs.mkdirSync(OUT, { recursive: true });

function serve(dir) {
  const srv = http.createServer((req, res) => {
    const f = path.join(dir, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
    if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

(async () => {
  const srv = await serve(path.resolve(DOCS));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: spec.width, height: spec.height }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  await page.goto(`http://127.0.0.1:${srv.address().port}/index.html`);
  await page.addStyleTag({ content: '.top,.side,.status,.ov{display:none!important} .app{display:block} #view{position:fixed;inset:0;background:none}' });
  await page.waitForFunction(() => window.__vms && window.__vms.S.sliced && !window.__vms.S.busy, null, { timeout: 180000 });
  const n = spec.frames || 48;
  const fracs = spec.fracs || Array.from({ length: n }, (_, i) => (i + 1) / n);
  const metrics = {};
  for (const key of spec.examples) {
    await page.evaluate((k) => { if (window.__vms.S.exampleKey !== k) window.__vms.loadExample(k); }, key);
    await page.waitForFunction((k) => window.__vms.S.exampleKey === k && window.__vms.S.sliced && !window.__vms.S.busy, key, { timeout: 180000 });
    await page.waitForTimeout(300);
    metrics[key] = await page.evaluate(() => window.__vms.S.both);
    for (const mode of ['thari', 'flat']) {
      await page.evaluate(({ mode, tab, view }) => {
        const v = window.__vms;
        v.setTab(tab);
        if (v.S.mode !== mode) v.useSet(mode);
        v.S.showGhost = false; v.setTab(tab);
        v.setLayer(v.S.nLayers - 1);
        const t = view.target, d = view.dir, m = Math.hypot(...d);
        v.controls.target.set(...t);
        v.camera.position.set(t[0] + (d[0] / m) * view.dist, t[1] + (d[1] / m) * view.dist, t[2] + (d[2] / m) * view.dist);
        v.camera.near = 1; v.camera.far = 5000; v.camera.updateProjectionMatrix(); v.controls.update();
      }, { mode, tab: spec.tab || 'twin', view: spec.view });
      for (let i = 0; i < fracs.length; i++) {
        const url = await page.evaluate((f) => {
          const v = window.__vms;
          if (v.S.tab === 'twin') { v.twin.dist = f * v.data.totalLen; v.applyPose(v.poseAt(v.twin.dist)); }
          else v.setLayer(Math.max(0, Math.round(f * v.S.nLayers) - 1));
          v.controls.update();
          v.renderer.render(v.scene, v.camera);
          return v.renderer.domElement.toDataURL('image/png');
        }, fracs[i]);
        fs.writeFileSync(path.join(OUT, `${key}_${mode}_${String(i).padStart(3, '0')}.png`), Buffer.from(url.split(',')[1], 'base64'));
      }
      console.log(key, mode, fracs.length, 'frames');
    }
  }
  fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 1));
  await browser.close();
  srv.close();
})().catch((e) => { console.error('RENDER FAILED', e); process.exit(1); });
