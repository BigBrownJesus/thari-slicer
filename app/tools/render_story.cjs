// Frames for the step-by-step comparison GIF, rendered by the built app with the interface cropped away.
// Per load case and slicer: the twin printing the part (wide), a close-up (top-layer beads or layer lines),
// and the failure index from the CalculiX run of the printed part (tools/fea_printed.mjs).
// usage (from app/): NODE_PATH=$(npm root -g) node tools/render_story.cjs <docs_dir> <fea_dir> <out_dir> <story.json>
// Writes <out>/<case>_<mode>_<shot>_<nnn>.png and <out>/metrics.json.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { storyKit } = require('./page_helpers.cjs');

const [DOCS, FEA, OUT, SPEC] = process.argv.slice(2);
const story = JSON.parse(fs.readFileSync(SPEC, 'utf8'));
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
function feaValues(job, mode) {
  const d = JSON.parse(fs.readFileSync(path.join(FEA, `${job}_fea.json`), 'utf8'));
  const ref = d.cases.flat.metrics.fi99;
  const raw = Buffer.from(d.cases[mode].nodeFi, 'base64');
  const fi = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  return Array.from(fi, (x) => Math.round(Math.sqrt(x / ref) * 1000) / 1000);
}
const FEA_RAMP = [[0, 0x1f3fbf], [0.25, 0x1f9fe0], [0.5, 0x3cc46a], [0.75, 0xf2d230], [1, 0xe8382c]];

(async () => {
  const srv = await serve(path.resolve(DOCS));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: story.width, height: story.height }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  await page.goto(`http://127.0.0.1:${srv.address().port}/index.html`);
  await page.addStyleTag({ content: '.top,.side,.status,.ov{display:none!important} .app{display:block} #view{position:fixed;inset:0;background:none}' });
  await page.waitForFunction(() => window.__vms && window.__vms.S.sliced && !window.__vms.S.busy, null, { timeout: 180000 });
  await page.addScriptTag({ content: `window.__storyKit = ${storyKit.toString()};` });
  const metrics = {};
  const save = (name, url) => fs.writeFileSync(path.join(OUT, name), Buffer.from(url.split(',')[1], 'base64'));
  for (const cs of story.cases) {
    await page.evaluate((k) => { if (window.__vms.S.exampleKey !== k) window.__vms.loadExample(k); }, cs.example);
    await page.waitForFunction((k) => window.__vms.S.exampleKey === k && window.__vms.S.sliced && !window.__vms.S.busy, cs.example, { timeout: 180000 });
    await page.waitForTimeout(300);
    metrics[cs.key] = await page.evaluate(() => window.__vms.S.both);
    for (const mode of ['flat', 'thari']) {
      await page.evaluate((mode) => {
        const v = window.__vms;
        v.setTab('twin');
        if (v.S.mode !== mode) v.useSet(mode);
        v.setTab('twin');
        window.__storyKit();
      }, mode);
      for (const shot of cs.shots) {
        const sh = { ...(story.defaults[shot.kind] || {}), ...shot };
        const values = sh.kind === 'fea' ? feaValues(cs.job, mode) : null;
        const n = sh.frames || 1;
        await page.evaluate(({ sh, values, ramp }) => {
          const v = window.__vms, kit = window.__kit;
          kit.hideAll(); kit.clear('ribbons'); kit.clear('skinribbons'); kit.clear('story');
          kit.camera(sh.view);
          v.obj.skin.material.vertexColors = true;
          if (sh.kind === 'wide') {
            v.machine.visible = true; v.obj.twinPaths.visible = true; v.obj.ghost.visible = true;
            if (sh.overlay) kit.overlay(sh.overlay);
          } else if (sh.kind === 'beads') {
            window.__rib = kit.ribbons({ window: sh.window, width: sh.beadWidth || 0.32 });
            if (sh.overlay) kit.overlay(sh.overlay);
          } else if (sh.kind === 'lines') {
            v.obj.skin.visible = true;
            kit.skinColours(null, null, 0xdfe3e8);
            kit.skinRibbons({ width: sh.lineWidth || 0.45, color: 0xc8283c });
            if (sh.overlay) kit.overlay(sh.overlay);
          } else if (sh.kind === 'fea') {
            v.obj.skin.visible = true;
            kit.skinColours(values, ramp);
          }
        }, { sh, values, ramp: FEA_RAMP });
        for (let i = 0; i < n; i++) {
          const f = n > 1 ? i / (n - 1) : 1;
          const url = await page.evaluate(({ sh, f }) => {
            const v = window.__vms, kit = window.__kit;
            if (sh.kind === 'wide') { v.twin.dist = f * v.data.totalLen; v.applyPose(v.poseAt(v.twin.dist)); }
            if (sh.kind === 'beads') kit.ribbonProgress(f);
            return kit.shot();
          }, { sh, f });
          save(`${cs.key}_${mode}_${sh.kind}_${String(i).padStart(3, '0')}.png`, url);
        }
        console.log(cs.key, mode, sh.kind, n);
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 1));
  await browser.close();
  srv.close();
})().catch((e) => { console.error('RENDER FAILED', e); process.exit(1); });
