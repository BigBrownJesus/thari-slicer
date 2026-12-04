// App screenshots for the README, from the built demo.
// usage (from app/): NODE_PATH=$(npm root -g) node tools/screens.cjs <docs_dir> <out_dir>
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const http = require('http');

const [DOCS, OUT] = process.argv.slice(2);
const SHOTS = [
  { file: 'layers_twist.jpg', ex: 'cone-twist', tab: 'layers', mode: 'thari', at: 0.7 },
  { file: 'toolpath_bracket.jpg', ex: 'bracket', tab: 'toolpath', mode: 'thari', at: 0.55 },
  { file: 'toolpath_bracket_flat.jpg', ex: 'bracket', tab: 'toolpath', mode: 'flat', at: 0.55 },
  { file: 'twin_cone.jpg', ex: 'cone-twist', tab: 'twin', mode: 'thari', at: 0.8 },
];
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await page.goto(`http://127.0.0.1:${srv.address().port}/index.html`);
  await page.waitForFunction(() => window.__vms && window.__vms.S.sliced && !window.__vms.S.busy, null, { timeout: 180000 });
  for (const s of SHOTS) {
    await page.evaluate((k) => { if (window.__vms.S.exampleKey !== k) window.__vms.loadExample(k); }, s.ex);
    await page.waitForFunction((k) => window.__vms.S.exampleKey === k && window.__vms.S.sliced && !window.__vms.S.busy, s.ex, { timeout: 180000 });
    await page.evaluate((s) => {
      const v = window.__vms;
      v.setTab(s.tab);
      if (v.S.mode !== s.mode) v.useSet(s.mode);
      v.frame('iso');
      if (s.tab === 'twin') { v.twin.dist = s.at * v.data.totalLen; v.applyPose(v.poseAt(v.twin.dist)); }
      else v.setLayer(Math.round(s.at * (v.S.nLayers - 1)));
    }, s);
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(OUT, s.file), type: 'jpeg', quality: 88 });
    console.log(s.file);
  }
  await browser.close();
  srv.close();
})().catch((e) => { console.error('SCREENS FAILED', e); process.exit(1); });
