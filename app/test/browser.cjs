// Headless browser check of the built app: every tab, an .frd upload, timings, console errors.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

// usage (from app/): node test/browser.cjs <app.html> <out_dir> [file.frd]
const HTML = process.argv[2] || '../docs/index.html';
const OUT = process.argv[3] || '/tmp/thari-shots';
const FRD = process.argv[4];
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const t0 = Date.now();
  await page.goto('file://' + path.resolve(HTML));
  await page.waitForFunction(() => window.__vms && window.__vms.S.sliced, null, { timeout: 120000 });
  const tFirst = Date.now() - t0;
  const state = await page.evaluate(() => ({ local: !!window.__vmsLocal, metrics: window.__vms.S.metrics, tab: window.__vms.S.tab, sliceMs: window.__vms.S.sliceMs }));
  console.log('first slice visible after', tFirst, 'ms; slice', Math.round(state.sliceMs), 'ms; tab', state.tab);
  console.log('metrics', JSON.stringify({ a: state.metrics.angleMedian, flat: state.metrics.flatAngleMedian, seam: state.metrics.seamLayersPerTurn, layers: state.metrics.layers, paths: state.metrics.paths, m: state.metrics.pathLengthM }));
  await page.waitForTimeout(600);
  for (const tab of ['prepare', 'mask', 'layers', 'toolpath', 'twin']) {
    await page.click(`.tabs button[data-tab=${tab}]`);
    await page.waitForTimeout(500);
    if (tab === 'layers') { await page.evaluate(() => window.__vms.setLayer(Math.floor(window.__vms.S.nLayers * 0.6))); await page.waitForTimeout(300); }
    if (tab === 'twin') {
      await page.evaluate(() => { const v = window.__vms; v.twin.dist = v.data.totalLen * 0.35; v.applyPose(v.poseAt(v.twin.dist)); });
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: `${OUT}/cone_${tab}.png` });
  }
  // play the twin for a moment
  await page.click('#play'); await page.waitForTimeout(1500); await page.click('#play');
  const prog = await page.evaluate(() => window.__vms.twin.dist / window.__vms.data.totalLen);
  console.log('twin advanced to', (prog * 100).toFixed(1), '%');
  // other examples
  for (const key of ['cone-side', 'bracket']) {
    const t1 = Date.now();
    await page.click(`.ex[data-ex=${key}]`);
    await page.waitForFunction((k) => window.__vms.S.sliced && window.__vms.S.info && window.__vms.S.metrics && document.querySelector('.ex.on')?.dataset.ex === k, key, { timeout: 120000 });
    const m = await page.evaluate(() => window.__vms.S.metrics);
    console.log(key, 'sliced in', Date.now() - t1, 'ms', JSON.stringify({ a: m.angleMedian, flat: m.flatAngleMedian, tilt: m.tiltMedian, over60: m.tiltOver60Pct, layers: m.layers, paths: m.paths, m: m.pathLengthM }));
    for (const tab of ['layers', 'toolpath', 'twin']) {
      await page.click(`.tabs button[data-tab=${tab}]`);
      if (tab === 'layers' || tab === 'toolpath') await page.evaluate(() => window.__vms.setLayer(Math.floor(window.__vms.S.nLayers * (window.__vms.S.nLayers < 30 ? 0.5 : 0.6))));
      if (tab === 'twin') await page.evaluate(() => { const v = window.__vms; v.twin.dist = v.data.totalLen * 0.4; v.applyPose(v.poseAt(v.twin.dist)); });
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/${key}_${tab}.png` });
    }
  }
  // upload a real .frd
  if (FRD) {
    await page.click('.tabs button[data-tab=prepare]');
    const t2 = Date.now();
    await page.setInputFiles('#file', FRD);
    await page.waitForFunction((n) => window.__vms.S.info && window.__vms.S.info.label === n && window.__vms.S.sliced, path.basename(FRD), { timeout: 180000 });
    const m = await page.evaluate(() => window.__vms.S.metrics);
    console.log('upload', path.basename(FRD), 'loaded+sliced in', Date.now() - t2, 'ms', JSON.stringify({ a: m.angleMedian, flat: m.flatAngleMedian, seam: m.seamLayersPerTurn, layers: m.layers }));
    await page.screenshot({ path: `${OUT}/upload_layers.png` });
  }
  // exports produce files
  const dl = [];
  page.on('download', (d) => dl.push(d.suggestedFilename()));
  for (const k of ['csv', 'json']) {
    await page.click('#btn-export'); await page.click(`[data-exp=${k}]`); await page.waitForTimeout(1500);
  }
  console.log('downloads', dl);
  // narrow screen
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForTimeout(500);
  await page.click('.tabs button[data-tab=layers]');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/narrow_layers.png` });
  await page.click('#btn-side'); await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/narrow_side.png` });
  console.log('console errors/warnings:', errors.length ? errors.slice(0, 20) : 'none');
  await browser.close();
})().catch((e) => { console.error('TEST FAILED', e); process.exit(1); });
