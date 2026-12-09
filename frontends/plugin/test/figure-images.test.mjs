// figure-images.test.mjs — a picture an agent made (assets/imgs/<essay>/<file>.svg|png|jpg|webp) is served by the same function and the same two routes as a plot
// (tk-figure-serve.mjs readFigure; GET /figure; the hub link's `figure`): a plain path under the site's assets/imgs, no link or `..`, tk-figures' size
// (a bitmap 2 MiB, an svg 256 KiB) and content rules (an svg with a script, an event attribute or a remote address is refused; a bitmap must be one), served only as an
// image with a CSP that runs nothing. Synthetic pictures only.
//   node test/figure-images.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, GET } from './harness.mjs';
import { makeRig } from './blyg-rig.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import { readFigure, IMAGE_SERVE_CSP, IMAGE_SERVE_PATH_RE } from '../tk-figure-serve.mjs';
import { FIGURE_LIMITS } from '../tk-figures.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'figimg', waitMs: 20000 });
const PUBLIC = 'companion.example.com';
const rig = makeRig();
const dir = path.join(rig.top, 'assets/imgs/wave');
fs.mkdirSync(dir, { recursive: true });
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10"/></svg>';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const w = (n, b) => fs.writeFileSync(path.join(dir, n), b);
w('ok.svg', SVG); w('ok.png', PNG); w('ok.jpg', JPG);
w('script.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
w('onload.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
w('remote.svg', '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>');
w('notsvg.svg', '<html><body>hello</body></html>');
w('fake.png', 'this is not a png');
w('bigsvg.svg', `<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(FIGURE_LIMITS.fileBytes)}</svg>`);
w('bigpng.png', Buffer.concat([PNG, Buffer.alloc(FIGURE_LIMITS.imageBytes)]));
fs.writeFileSync(path.join(rig.top, 'secret.png'), PNG);
fs.symlinkSync(path.join(rig.top, 'secret.png'), path.join(dir, 'link.png'));
fs.mkdirSync(path.join(rig.top, 'assets/imgs/other'));
fs.symlinkSync(path.join(rig.top, '_notes'), path.join(rig.top, 'assets/imgs/dirlink'));

await test('readFigure on a picture: type and bytes; every refusal has its status', () => {
  for (const [n, type, bytes] of [['ok.svg', 'image/svg+xml', Buffer.from(SVG)], ['ok.png', 'image/png', PNG], ['ok.jpg', 'image/jpeg', JPG]]) {
    const r = readFigure(rig.top, `assets/imgs/wave/${n}`);
    assert.equal(r.ok, true, n); assert.equal(r.type, type); assert.deepEqual(r.buf, bytes);
  }
  for (const [rel, status] of [['assets/imgs/wave/script.svg', 422], ['assets/imgs/wave/onload.svg', 422], ['assets/imgs/wave/remote.svg', 422], ['assets/imgs/wave/notsvg.svg', 422], ['assets/imgs/wave/fake.png', 422],
    ['assets/imgs/wave/bigsvg.svg', 413], ['assets/imgs/wave/bigpng.png', 413], ['assets/imgs/wave/link.png', 404], ['assets/imgs/dirlink/x.png', 404], ['assets/imgs/wave/missing.png', 404],
    ['assets/imgs/wave/../../../secret.png', 400], ['assets/imgs/../secret.png', 400], ['assets/imgs/wave/ok.gif', 400], ['assets/imgs/ok.png', 400], ['_code/wave/ok.png', 400], ['/assets/imgs/wave/ok.png', 400], ['assets/imgs//ok.png', 400], ['assets/imgs/wave/.hid.png', 400]]) {
    const r = readFigure(rig.top, rel); assert.equal(r.ok, false, rel); assert.equal(r.status, status, `${rel}: ${r.error}`);
  }
  assert.equal(readFigure('relative', 'assets/imgs/wave/ok.png').ok, false);
  assert.ok(IMAGE_SERVE_PATH_RE.test('assets/imgs/a-b/c_d.e.webp'));
  assert.equal(FIGURE_LIMITS.imageBytes, 2 * 1024 * 1024);
  assert.equal(FIGURE_LIMITS.fileBytes, 256 * 1024);
});

const root = tmp('root');
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: { ...rig.home } }));
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000', PLUGIN_BLYG_CHECKS: 'off' };
const srv = await startServer({ root, args: ['--hosted'], env });
{ const out = []; assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: s => out.push(s) }), 0, out.join('\n')); }
const key = () => L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`;
  const text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(srv.base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key(), p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}

await test('hub link figure: a picture comes back with its type, in base64, whole; the refusals are statuses with a sentence; a plot still works', async () => {
  const r = await send('figure', { path: 'assets/imgs/wave/ok.png' });
  assert.equal(r.status, 200, r.body.slice(0, 200));
  assert.deepEqual([r.json.type, r.json.bytes], ['image/png', PNG.length]);
  assert.deepEqual(Buffer.from(r.json.b64, 'base64'), PNG);
  assert.equal((await send('figure', { path: 'assets/imgs/wave/ok.svg' })).json.type, 'image/svg+xml');
  for (const [p, status] of [['assets/imgs/wave/script.svg', 422], ['assets/imgs/wave/bigpng.png', 413], ['assets/imgs/wave/link.png', 404], ['assets/imgs/wave/missing.png', 404], ['assets/imgs/wave/../../x.png', 400], ['assets/imgs/wave/ok.gif', 400]]) {
    const x = await send('figure', { path: p }); assert.equal(x.status, status, p); assert.equal(x.json.ok, false); assert.ok(x.json.error);
  }
  assert.equal((await send('figure', { path: 'assets/plots/wave/ok.html' })).status, 404, 'no plot made here: still the plot path');
});

await test('GET /figure serves a picture as an image that runs nothing (CSP sandbox, nosniff, no caching) to the owner; refuses what readFigure refuses', async () => {
  const root2 = tmp('root2');
  fs.mkdirSync(path.join(root2, '.botference', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(root2, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: { ...rig.home } }));
  const solo = await startServer({ root: root2, env: { PLUGIN_BLYG_CHECKS: 'off' } });
  const get = (p) => new Promise((resolve, reject) => http.get(solo.base + p, res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); }).on('error', reject));
  const r = await get('/figure?path=' + encodeURIComponent('assets/imgs/wave/ok.svg'));
  assert.equal(r.status, 200, r.body.toString());
  assert.equal(r.headers['content-type'], 'image/svg+xml');
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  assert.equal(r.headers['content-security-policy'], IMAGE_SERVE_CSP);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.body.toString(), SVG);
  assert.equal((await get('/figure?path=' + encodeURIComponent('assets/imgs/wave/ok.png'))).headers['content-type'], 'image/png');
  for (const [p, status] of [['assets/imgs/wave/script.svg', 422], ['assets/imgs/wave/link.png', 404], ['assets/imgs/../secret.png', 400]]) assert.equal((await get('/figure?path=' + encodeURIComponent(p))).status, status, p);
});

await test('GET /figure of a picture on a hosted companion is owner only', async () => {
  const r = await GET(srv.base, '/figure?path=' + encodeURIComponent('assets/imgs/wave/ok.png'), { host: PUBLIC });
  assert.ok([401, 403, 404].includes(r.status), String(r.status));
  const guest = await GET(srv.base, '/figure?path=' + encodeURIComponent('assets/imgs/wave/ok.png'), { host: PUBLIC, authorization: 'Bearer guest-pw', 'x-plugin-handle': 'guest' });
  assert.ok([401, 403, 404].includes(guest.status), String(guest.status));
});
cleanup();
rig.done();
console.log(`figure-images: ${passed()} passed, ${failures().length} failed`);
for (const f of failures()) console.log('  FAIL ' + f);
process.exit(failures().length);
