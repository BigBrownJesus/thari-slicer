// Still panels for the comparison figures, rendered by the built app with the interface cropped away.
// usage (from app/): NODE_PATH=$(npm root -g) node tools/render_figs.cjs <docs_dir> <fea_dir> <out_dir> <figs.json>
// Panel kinds: lines (layer lines on the skin), fea (failure index on the skin, from tools/fea_printed.mjs),
// beads (top layer close-up, beads as ribbons coloured by angle to the load).
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { storyKit } = require('./page_helpers.cjs');

const [DOCS, FEA, OUT, SPEC] = process.argv.slice(2);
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

// utilisation: sqrt(failure index / flat 99th-percentile index), so 1 = the flat print starting to fail
function feaValues(job, mode) {
  const d = JSON.parse(fs.readFileSync(path.join(FEA, `${job}_fea.json`), 'utf8'));
  const ref = d.cases.flat.metrics.fi99;
  const raw = Buffer.from(d.cases[mode].nodeFi, 'base64');
  const fi = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  return Array.from(fi, (x) => Math.round(Math.sqrt(x / ref) * 1000) / 1000);
}

(async () => {
  const srv = await serve(path.resolve(DOCS));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  await page.goto(`http://127.0.0.1:${srv.address().port}/index.html`);
  await page.addStyleTag({ content: '.top,.side,.status,.ov{display:none!important} .app{display:block} #view{position:fixed;inset:0;background:none}' });
  await page.waitForFunction(() => window.__vms && window.__vms.S.sliced && !window.__vms.S.busy, null, { timeout: 180000 });
  await page.addScriptTag({ content: `window.__storyKit = ${storyKit.toString()};` });
  const metrics = {};
  for (const p of spec.panels) {
    const [w, h] = p.size.map((x) => x * (spec.scale || 2));
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate((k) => { if (window.__vms.S.exampleKey !== k) window.__vms.loadExample(k); }, p.example);
    await page.waitForFunction((k) => window.__vms.S.exampleKey === k && window.__vms.S.sliced && !window.__vms.S.busy, p.example, { timeout: 180000 });
    metrics[p.example] = await page.evaluate(() => window.__vms.S.both);
    const values = p.kind === 'fea' ? feaValues(p.job, p.mode) : null;
    await page.evaluate(({ p }) => {
      const v = window.__vms;
      v.setTab('layers');
      if (v.S.mode !== p.mode) v.useSet(p.mode);
      v.setLayer(v.S.nLayers - 1);
      window.__storyKit();
    }, { p });
    await page.waitForTimeout(250);
    const url = await page.evaluate(({ p, values }) => {
      const v = window.__vms, kit = window.__kit;
      kit.hideAll(); kit.clear('ribbons'); kit.clear('skinribbons'); kit.clear('story');
      kit.camera(p.view);
      if (p.kind === 'lines') {
        v.obj.skin.visible = true;
        kit.skinColours(null, null, 0xdfe3e8);
        kit.skinRibbons({ width: p.lineWidth || 0.45, color: 0xc8283c });
      } else if (p.kind === 'fea') {
        v.obj.skin.visible = true;
        kit.skinColours(values, [[0, 0x1f3fbf], [0.25, 0x1f9fe0], [0.5, 0x3cc46a], [0.75, 0xf2d230], [1, 0xe8382c]]);
      } else if (p.kind === 'beads') {
        kit.ribbons({ window: p.window, width: p.beadWidth || 0.32 });
      }
      if (p.overlay) kit.overlay(p.overlay);
      return kit.shot();
    }, { p, values });
    fs.writeFileSync(path.join(OUT, p.file), Buffer.from(url.split(',')[1], 'base64'));
    console.log(p.file);
  }
  fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 1));
  await browser.close();
  srv.close();
})().catch((e) => { console.error('RENDER FAILED', e); process.exit(1); });
