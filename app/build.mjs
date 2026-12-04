// Build Thari Slicer into one self-contained HTML file.
// node build.mjs [--bare] [--repo https://github.com/owner/repo] [--out path] [--examples-url name]
//   --bare: no built-in examples (the file you send); default: examples inlined (demo)
//   --examples-url: examples fetched from that address at start instead of inlined; the pack is copied next to the output
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
const minify = !argv.includes('--dev');
const bare = argv.includes('--bare');
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const repo = arg('--repo', '');
const exUrl = bare ? '' : arg('--examples-url', '');
const hostKey = arg('--host-key', '');   // set only for a build that runs inside a host page offering a downloads hook
const outFile = arg('--out', bare ? 'dist/Thari_Slicer_1A.html' : 'dist/Thari_Slicer_1A_demo.html');
const w = await build({ entryPoints: ['src/worker.js'], bundle: true, format: 'iife', minify, write: false, target: 'es2020' });
const workerCode = w.outputFiles[0].text;
const a = await build({
  entryPoints: ['src/app.js'], bundle: true, format: 'iife', minify, write: false, target: 'es2020',
  define: { __WORKER__: JSON.stringify(workerCode), __REPO__: JSON.stringify(repo), __HOSTED__: hostKey ? 'true' : 'false', __HOST_KEY__: JSON.stringify(hostKey), __EXAMPLES_URL__: JSON.stringify(exUrl) }, legalComments: 'none',
});
const app = a.outputFiles[0].text.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const css = readFileSync('src/styles.css', 'utf8');
const ex = bare || exUrl ? '' : readFileSync('build/examples.bin.gz').toString('base64');
const html = readFileSync('src/index.template.html', 'utf8')
  .replace('/*__CSS__*/', () => css)
  .replace('__EXAMPLES__', () => ex)
  .replace('/*__APP__*/', () => app);
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, html);
if (exUrl) copyFileSync('build/examples.bin.gz', join(dirname(outFile), exUrl));
console.log(`${outFile}  ${(html.length / 1e6).toFixed(2)} MB  (app ${(app.length / 1e3).toFixed(0)} kB, worker ${(workerCode.length / 1e3).toFixed(0)} kB, examples ${exUrl ? `fetched from ${exUrl}` : `${(ex.length / 1e6).toFixed(2)} MB`})`);
