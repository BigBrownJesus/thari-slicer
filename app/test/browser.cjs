// Headless browser check of the built app: every example, Thari and flat slices, every tab,
// an .frd upload, exports, phone width, console errors.
// usage (from app/): node test/browser.cjs <app.html> <out_dir> [file.frd]
// A page with examples.pack beside it is served over http, as GitHub Pages serves it.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const http = require('http');

const HTML = path.resolve(process.argv[2] || '../docs/index.html');
const OUT = process.argv[3] || '/tmp/thari-shots';
const FRD = process.argv[4];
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
  const dir = path.dirname(HTML);
  const srv = fs.existsSync(path.join(dir, 'examples.pack')) ? await serve(dir) : null;
  const url = srv ? `http://127.0.0.1:${srv.address().port}/${path.basename(HTML)}` : 'file://' + HTML;
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const t0 = Date.now();
  await page.goto(url);
  await page.waitForFunction(() => window.__vms && window.__vms.S.sliced, null, { timeout: 180000 });
  console.log('first slice visible after', Date.now() - t0, 'ms via', srv ? 'http' : 'file');
  const keys = await page.evaluate(() => window.__vms.S.examples.map((e) => e.key));
  console.log('examples', keys.join(', '));
  await page.waitForTimeout(400);
  for (const tab of ['prepare', 'mask']) {
    await page.click(`.tabs button[data-tab=${tab}]`); await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/${keys[0]}_${tab}.png` });
  }
  for (const key of keys) {
    const t1 = Date.now();
    if (key !== keys[0]) {
      await page.click(`.ex[data-ex=${key}]`);
      await page.waitForFunction((k) => window.__vms.S.sliced && document.querySelector('.ex.on')?.dataset.ex === k && !window.__vms.S.busy, key, { timeout: 180000 });
    }
    const b = await page.evaluate(() => window.__vms.S.both);
    const pick = (m) => ({ layer: m.angleMedian, bead: m.beadAngleMedian, seam: m.seamLayersPerTurn, tiltP99: m.tiltP99, layers: m.layers, m: m.pathLengthM });
    console.log(key, Date.now() - t1, 'ms  thari', JSON.stringify(pick(b.thari)), ' flat', JSON.stringify(pick(b.flat)));
    for (const mode of ['thari', 'flat']) {
      if (await page.evaluate(() => window.__vms.S.mode) !== mode) await page.click(`#toggles [data-tg=${mode}]`).catch(async () => {
        await page.click('.tabs button[data-tab=layers]'); await page.click(`#toggles [data-tg=${mode}]`);
      });
      for (const tab of ['layers', 'toolpath', 'twin']) {
        await page.click(`.tabs button[data-tab=${tab}]`);
        if (tab !== 'twin') await page.evaluate(() => window.__vms.setLayer(Math.floor(window.__vms.S.nLayers * 0.6)));
        else await page.evaluate(() => { const v = window.__vms; v.twin.dist = v.data.totalLen * 0.4; v.applyPose(v.poseAt(v.twin.dist)); });
        await page.waitForTimeout(350);
        await page.screenshot({ path: `${OUT}/${key}_${mode}_${tab}.png` });
      }
      if (await page.evaluate(() => window.__vms.S.mode) !== mode) throw new Error(`mode did not switch to ${mode}`);
    }
  }
  // the toggle keeps print progress: 40% in flat stays 40% in Thari
  await page.click('.tabs button[data-tab=twin]');
  await page.click('#toggles [data-tg=thari]');
  const frac = await page.evaluate(() => window.__vms.twin.dist / window.__vms.data.totalLen);
  console.log('twin progress after switching mode', (frac * 100).toFixed(1), '%');
  await page.click('#play'); await page.waitForTimeout(1200); await page.click('#play');
  const prog = await page.evaluate(() => window.__vms.twin.dist / window.__vms.data.totalLen);
  console.log('twin advanced to', (prog * 100).toFixed(1), '%');
  if (FRD) {
    await page.click('.tabs button[data-tab=prepare]');
    const t2 = Date.now();
    await page.setInputFiles('#file', FRD);
    await page.waitForFunction((n) => window.__vms.S.info && window.__vms.S.info.label === n && window.__vms.S.sliced && !window.__vms.S.busy, path.basename(FRD), { timeout: 180000 });
    const b = await page.evaluate(() => window.__vms.S.both);
    console.log('upload', path.basename(FRD), 'loaded+sliced in', Date.now() - t2, 'ms', JSON.stringify({ layer: b.thari.angleMedian, bead: b.thari.beadAngleMedian, flatLayer: b.flat.angleMedian, flatBead: b.flat.beadAngleMedian, seam: b.thari.seamLayersPerTurn }));
    await page.screenshot({ path: `${OUT}/upload_layers.png` });
  }
  const dl = [];
  page.on('download', (d) => dl.push(d.suggestedFilename()));
  for (const k of ['csv', 'json']) { await page.click('#btn-export'); await page.click(`[data-exp=${k}]`); await page.waitForTimeout(1200); }
  console.log('downloads', dl);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForTimeout(400);
  await page.click('.tabs button[data-tab=toolpath]');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/narrow_toolpath.png` });
  await page.click('#btn-side'); await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/narrow_side.png` });
  console.log('console errors/warnings:', errors.length ? errors.slice(0, 20) : 'none');
  await browser.close();
  if (srv) srv.close();
})().catch((e) => { console.error('TEST FAILED', e); process.exit(1); });
