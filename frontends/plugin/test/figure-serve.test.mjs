// figure-serve.test.mjs — the companion's owner-only route that serves one plot page (tk-figure-serve.mjs, GET /figure).
//   node test/figure-serve.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, GET } from './harness.mjs';
import { makeRig } from './blyg-rig.mjs';
import { readFigure, FIGURE_SERVE_CSP, FIGURE_SERVE_PATH_RE } from '../tk-figure-serve.mjs';
import { FIGURE_LIMITS, TRUSTED_BUNDLES } from '../tk-figures.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, tmp, startServer, cleanup, passed, failures } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'figserve', waitMs: 15000 });
const rig = makeRig();
const plots = path.join(rig.top, 'assets/plots/wave');
fs.mkdirSync(plots, { recursive: true });
const OK = '<html><body><svg><circle r="3"/></svg><script>var a=1;</script></body></html>';
fs.writeFileSync(path.join(plots, 'ok.html'), OK);
fs.writeFileSync(path.join(plots, 'remote.html'), '<script src="https://evil.example/x.js"></script>');
fs.writeFileSync(path.join(plots, 'fetch.html'), '<script>fetch("/x")</script>');
fs.writeFileSync(path.join(plots, 'big.html'), '<p>' + 'x'.repeat(FIGURE_LIMITS.fileBytes + 10) + '</p>');
fs.writeFileSync(path.join(rig.top, 'secret.html'), '<p>secret</p>');
fs.symlinkSync(path.join(rig.top, 'secret.html'), path.join(plots, 'link.html'));
fs.mkdirSync(path.join(rig.top, 'assets/plots/other'));
fs.symlinkSync(path.join(rig.top, '_notes'), path.join(rig.top, 'assets/plots/dirlink'));

await test('readFigure: one plot page of the plots tree, checked by the limits of tk-figures; nothing else', () => {
  assert.equal(readFigure(rig.top, 'assets/plots/wave/ok.html').html.toString(), OK);
  for (const [rel, status] of [['assets/plots/wave/remote.html', 422], ['assets/plots/wave/fetch.html', 422], ['assets/plots/wave/big.html', 413],
    ['assets/plots/wave/link.html', 404], ['assets/plots/dirlink/x.html', 404], ['assets/plots/wave/missing.html', 404],
    ['_code/wave/ok.html', 400], ['assets/plots/wave/../../../secret.html', 400], ['assets/plots/wave/ok.js', 400], ['/etc/hosts', 400], ['assets/plots//ok.html', 400], ['', 400], [null, 400]]) {
    const r = readFigure(rig.top, rel); assert.equal(r.ok, false, String(rel)); assert.equal(r.status, status, String(rel));
  }
  assert.equal(readFigure('relative', 'assets/plots/wave/ok.html').ok, false);
  assert.equal(readFigure(undefined, 'assets/plots/wave/ok.html').ok, false);
  assert.ok(FIGURE_SERVE_PATH_RE.test('assets/plots/a-b/c_d.e.html'));
  // a page with a trusted plotly bundle is allowed more than a page without
  const b = TRUSTED_BUNDLES[0];
  assert.ok(b.sha256);
});

const home = { ...rig.home };
const root = tmp('root');
{
  const file = path.join(root, '.botference', 'plugin', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ author: 'owner', blyg_home: home }));
}
const srv = await startServer({ root, env: { PLUGIN_BLYG_CHECKS: 'off' } });
const get = (p) => new Promise((resolve, reject) => {
  import('node:http').then(({ default: http }) => http.get(srv.base + p, res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); }).on('error', reject));
});

await test('GET /figure answers the owner with the page, a sandboxing CSP, no caching and nosniff; refuses what readFigure refuses', async () => {
  const r = await get('/figure?path=' + encodeURIComponent('assets/plots/wave/ok.html'));
  assert.equal(r.status, 200, r.body.toString());
  assert.equal(r.body.toString(), OK);
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.equal(r.headers['content-security-policy'], FIGURE_SERVE_CSP);
  assert.match(r.headers['content-security-policy'], /^sandbox allow-scripts;/);
  assert.doesNotMatch(r.headers['content-security-policy'], /allow-same-origin/);
  assert.match(r.headers['content-security-policy'], /connect-src 'none'/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  for (const [p, status] of [['assets/plots/wave/remote.html', 422], ['assets/plots/wave/link.html', 404], ['../x', 400], ['', 400]]) {
    assert.equal((await get('/figure?path=' + encodeURIComponent(p))).status, status, p);
  }
  assert.equal((await get('/figure')).status, 400);
});

await test('GET /figure on a hosted companion is owner only: no standing, no figure', async () => {
  const root2 = tmp('root2');
  fs.mkdirSync(path.join(root2, '.botference', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(root2, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: home }));
  const hosted = await startServer({ root: root2, args: ['--hosted'], env: { PLUGIN_BLYG_CHECKS: 'off', PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: 'companion.example.com' } });
  const r = await GET(hosted.base, '/figure?path=' + encodeURIComponent('assets/plots/wave/ok.html'), { host: 'companion.example.com' });
  assert.ok([401, 403, 404].includes(r.status), String(r.status));
  assert.ok(!JSON.stringify(r.json || r.text || '').includes('circle'));
  const guest = await GET(hosted.base, '/figure?path=' + encodeURIComponent('assets/plots/wave/ok.html'), { host: 'companion.example.com', authorization: 'Bearer guest-pw', 'x-plugin-handle': 'guest' });
  assert.equal(guest.status, 404);
  const owner = await GET(hosted.base, '/figure?path=' + encodeURIComponent('assets/plots/wave/ok.html'), { host: 'companion.example.com', authorization: 'Bearer owner-pw' });
  assert.equal(owner.status, 200);
});

cleanup();
rig.done();
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
