// library-put-away.test.mjs — the third shelf, `put-away`: a book or paper the owner never wants to see in a list, with its record kept.
// One field (the shelf) with one named list (SHELVES) and one refusing setter (setShelf); putting away makes the item private through the one
// visibility setter; no list shows it (the Hub's two shelves, the marked list for the public shelf, the companion's /pages and the /index the
// extension's list reads); its address still opens.
//
//   node test/library-put-away.test.mjs
//
// Invented records only (example names). No model is called; nothing leaves this machine.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, POST, GET } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import { SHELVES, DEFAULT_SHELF, PUT_AWAY } from '../hub-library.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(TEST, '..', 'server.mjs');
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: SERVER, tag: 'hubaway', waitMs: 20000 });

await test('the shelves are one named list of three, the first is the default', () => {
  assert.deepEqual([...SHELVES], ['reading', 'not-reading', 'put-away']);
  assert.equal(DEFAULT_SHELF, 'reading'); assert.equal(PUT_AWAY, 'put-away');
  assert.ok(Object.isFrozen(SHELVES));
});

const PUBLIC = 'companion.example.com';
const root = tmp('away');
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner' }));
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000' };
const srv = await startServer({ root, args: ['--hosted'], env });
const S = srv.base;
{ const out = []; assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: s => out.push(s) }), 0, out.join('\n')); }
const OWNER = { host: PUBLIC, authorization: 'Bearer owner-pw' };
const key = () => L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`;
  const text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key(), p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}
const A_URL = 'https://papers.example.test/kept-one.pdf', B_URL = 'https://papers.example.test/kept-two.pdf', C_URL = 'https://papers.example.test/third.pdf';
const titles = async q => (await send('library', q)).json.books.map(b => b.title).sort();
let K = {};
await test('seed: three papers, all marked for the public shelf', async () => {
  for (const [u, t] of [[A_URL, 'Kept One'], [B_URL, 'Kept Two'], [C_URL, 'Third']]) await POST(S, '/page', { url: u, title: t, kind: 'pdf' });
  const all = (await send('library', {})).json.books;
  K = { a: all.find(b => b.title === 'Kept One').key, b: all.find(b => b.title === 'Kept Two').key, c: all.find(b => b.title === 'Third').key };
  for (const k of Object.values(K)) assert.equal((await send('library-visibility', { key: k, visibility: 'public' })).json.visibility, 'public');
  assert.deepEqual(await titles({ visibility: 'public' }), ['Kept One', 'Kept Two', 'Third']);
});

await test('the setter refuses anything not on the list, and an unknown record; nothing changes', async () => {
  for (const bad of ['away', 'Put-Away', '', 7, null]) assert.equal((await send('library-shelf', { key: K.a, shelf: bad })).status, 400, String(bad));
  assert.equal((await send('library-shelf', { key: K.a })).json.shelf, 'reading');
  assert.equal((await send('library-shelf', { key: '0'.repeat(40), shelf: 'put-away' })).status, 404);
  assert.equal((await send('library', { shelf: 'away' })).status, 400, 'a list asked for a shelf off the list');
});

await test('putting away makes it private through the visibility setter, leaves it out of the two shelves and the marked list, and keeps the record', async () => {
  const r = await send('library-shelf', { key: K.a, shelf: 'put-away' });
  assert.deepEqual([r.status, r.json.shelf], [200, 'put-away']);
  assert.equal((await send('library-visibility', { key: K.a })).json.visibility, 'private', 'private now');
  assert.deepEqual(await titles({ visibility: 'public' }), ['Kept Two', 'Third'], 'not on the public shelf');
  assert.deepEqual(await titles({ shelf: 'reading' }), ['Kept Two', 'Third']);
  assert.deepEqual(await titles({ shelf: 'not-reading' }), []);
  assert.deepEqual(await titles({ shelf: 'put-away' }), ['Kept One'], 'the put-away view lists only it');
  assert.equal((await send('library', { shelf: 'put-away' })).json.books[0].shelf, 'put-away');
  // kept: its record and its document still answer
  assert.equal((await send('library-doc', { key: K.a })).status, 200);
  assert.equal((await send('library-shelf', { key: K.a })).json.shelf, 'put-away');
});

await test('a put-away item cannot be marked public again until it is brought back; bringing it back leaves it private', async () => {
  const r = await send('library-visibility', { key: K.a, visibility: 'public' });
  assert.deepEqual([r.status, r.json.error], [400, 'put-away']);
  assert.equal((await send('library-shelf', { key: K.a, shelf: 'reading' })).json.shelf, 'reading');
  assert.equal((await send('library-visibility', { key: K.a })).json.visibility, 'private');
  assert.deepEqual(await titles({ shelf: 'reading' }), ['Kept One', 'Kept Two', 'Third']);
  assert.deepEqual(await titles({ shelf: 'put-away' }), []);
});

await test('even a marks file that still says public cannot put a put-away item on the shelf', async () => {
  await send('library-visibility', { key: K.b, visibility: 'public' });
  assert.equal((await send('library-shelf', { key: K.b, shelf: 'put-away' })).json.shelf, 'put-away');
  const marks = path.join(root, '.botference', 'plugin', 'library-visibility.json');
  assert.ok(fs.existsSync(marks), 'the marks file is where this test writes');
  fs.writeFileSync(marks, JSON.stringify({ [K.b]: 'public', [K.c]: 'public' }));
  assert.ok(!(await titles({ visibility: 'public' })).includes('Kept Two'), 'put away is private whatever the file says');
  assert.equal((await send('library-visibility', { key: K.b })).json.visibility, 'private');
});

await test('the companion\'s pages list and the extension\'s index: a put-away item is not listed (counts too), says so in /index, and its address still opens', async () => {
  const html = String((await GET(S, '/pages', OWNER)).body);
  assert.ok(!html.includes('Kept Two'), 'not in /pages');
  assert.ok(html.includes('Kept One') && html.includes('Third'));
  const idx = (await GET(S, '/index', OWNER)).json;
  assert.equal(idx[K.b].shelf, 'put-away', 'in /index, for the extension\'s list to leave out');
  assert.equal(idx[K.a].shelf, undefined);
  assert.equal((await GET(S, `/p/${K.b}`, OWNER)).status, 200, 'its address still opens');
});

await test('the extension\'s pages list leaves out a put-away row (and the extension\'s version was bumped)', () => {
  const content = fs.readFileSync(path.join(TEST, '..', 'extension', 'content.js'), 'utf8');
  assert.match(content, /filter\(\(\[, row\]\) => !\(row && row\.shelf === 'put-away'\)\)/);
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(TEST, '..', 'extension', 'manifest.json'), 'utf8')).version, '1.3.12');
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
