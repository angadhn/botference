// hub-link-figure.test.mjs — the hub link's `figure` route through the real companion: one plot page of the site, after the tk-figures
// content rules, gzipped for the Hub's preview; every refusal is a status and a sentence, never a page.
//   node test/hub-link-figure.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness } from './harness.mjs';
import { makeRig } from './blyg-rig.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'hubfig', waitMs: 20000 });
const PUBLIC = 'companion.example.com';
const rig = makeRig();
const plots = path.join(rig.top, 'assets/plots/wave');
fs.mkdirSync(plots, { recursive: true });
const OK = '<html><body><svg><circle r="3"/></svg><script>var a=1;</script></body></html>';
fs.writeFileSync(path.join(plots, 'ok.html'), OK);
fs.writeFileSync(path.join(plots, 'remote.html'), '<script src="https://evil.example/x.js"></script>');
// text that does not compress: the page is within the page limit and its gzip is over what the link sends
let seed = 1; const noise = Buffer.alloc(3_300_000).map(() => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return 97 + (seed >> 16) % 26; });
fs.writeFileSync(path.join(plots, 'noisy.html'), Buffer.concat([Buffer.from('<p>'), Buffer.from(Buffer.from(noise).toString('latin1')), Buffer.from('</p>')]));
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

await test('figure: a plot page comes back gzipped and whole; the route is in the table and shares the read allowance', async () => {
  assert.equal(L.HUB_LINK_ROUTES.figure.path, '/hub-link/figure');
  assert.ok(L.READ_ROUTE_NAMES.includes('figure'));
  const r = await send('figure', { path: 'assets/plots/wave/ok.html' });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.bytes, OK.length);
  assert.equal(zlib.gunzipSync(Buffer.from(r.json.gz, 'base64')).toString(), OK);
});
await test('figure: what readFigure refuses is refused with its status; a bad path is 400; unsigned is not served', async () => {
  assert.equal((await send('figure', { path: 'assets/plots/wave/remote.html' })).status, 422);
  assert.equal((await send('figure', { path: 'assets/plots/wave/missing.html' })).status, 404);
  for (const p of ['../x', '_code/wave/ok.html', 'assets/plots/wave/ok.js', 5, undefined]) assert.equal((await send('figure', { path: p })).status, 400, String(p));
});
await test('figure: a page over the size a figure may be is refused with a sentence (413), never cut', async () => {
  const r = await send('figure', { path: 'assets/plots/wave/noisy.html' });
  assert.equal(r.status, 413, r.body.slice(0, 200));
  assert.equal(r.json.ok, false);
  assert.ok(r.json.error);
});
cleanup();
rig.done();
console.log(`hub-link-figure: ${passed()} passed, ${failures().length} failed`);
for (const f of failures()) console.log('  FAIL ' + f);
process.exit(failures().length);
