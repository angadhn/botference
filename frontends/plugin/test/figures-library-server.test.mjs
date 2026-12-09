// figures-library-server.test.mjs — a /tk line in a comment on a saved BOOK or PAPER (the Hub Library, channel hub-link; the extension's drawer, channel drawer) may
// make figures, under the name of that document's running note, through the real companion with a stand-in agent (no model is called).
//
//   node test/figures-library-server.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';
import { makeRig, FAKE } from './blyg-rig.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import { createRequire } from 'node:module';

const R = createRequire(import.meta.url);
const Adapters = R('../extension/adapters.js');
const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'figlib', waitMs: 20000 });
const PUBLIC = 'companion.example.com';
const EXT = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const rig = makeRig({ confirm: 'never' });
const root = tmp('root');
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: { ...rig.home, confirm: 'never', plan_guard: ['--only-note'] } }));
const srv = await startServer({ root, args: ['--hosted'], env: { PLUGIN_BLYG_CHECKS: 'off', PLUGIN_BRIDGE_POOL: '1',
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl'),
  PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl'),
  PLUGIN_EXTENSION_IDS: EXT, PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000' } });
const S = srv.base;
assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: () => {} }), 0);
const key = L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`;
  const text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key, p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}
const BOOK_URL = 'bfp-book://isbn/9780000000003', PDF_URL = `bfp-pdf://text/${'cd'.repeat(32)}`;
const CHAPTERS = [{ index: 0, title: '1. The Lamp', lines: ['The lamp was lit at dusk.', 'Nothing else moved in the house.'] }];
const PAGES = [{ page: 1, lines: ['Results. The invented things grew.', 'Invented things are measured here.'] }];
const PLOT = '<html><body><svg width="10" height="10"><circle r="3"/></svg><script>var a=1;</script></body></html>';
const tree = d => { try { return fs.readdirSync(path.join(rig.top, d)); } catch { return []; } };
const oneshot = () => fs.readFileSync(path.join(root, 'oneshot.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const pageAt = async url => (await GET(S, '/page?url=' + encodeURIComponent(url))).json;
let bookKey = '', pdfKey = '';

await test('seed: a book and a paper saved as the extension saves them', async () => {
  let r = await POST(S, '/page', { url: BOOK_URL, title: 'An Invented Book', kind: 'book', article_meta: { title: 'An Invented Book', author: 'A. Writer' } });
  assert.equal(r.status, 200);
  assert.equal((await POST(S, '/snapshot', { url: BOOK_URL, html: Adapters.bookSnapshotHtml(CHAPTERS) })).json.stored, true);
  await POST(S, '/page', { url: PDF_URL, title: 'An Invented Paper', kind: 'pdf', article_meta: { title: 'An Invented Paper', author: 'B. Author' } });
  assert.equal((await POST(S, '/snapshot', { url: PDF_URL, html: Adapters.pdfSnapshotHtml(PAGES) })).json.stored, true);
  const books = (await send('library', {})).json.books;
  bookKey = books.find(b => b.kind === 'book').key; pdfKey = books.find(b => b.kind === 'pdf').key;
});

const write = (file = 'wave.html') => fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), JSON.stringify([
  { root: rig.top, tree: 'assets/plots', file, content: PLOT }, { root: rig.top, tree: '_code', file: 'wave.js', content: 'var a = 1;\n' },
  { root: rig.top, tree: 'assets/plots', file: 'evil.html', content: '<script src="https://evil.example/x.js"></script>' }]));
fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'The figure shows a wave.');

await test('a /tk line in a Hub Library comment on a BOOK may make figures, under the slug of the book\'s running note', async () => {
  write();
  const r = await send('reply', { rid: 'rid-figlib-book1', library: bookKey, section: 1, start: 0, quote: 'The lamp was lit at dusk.', comment: 'Draw it.\n/tk-claude plot a wave', intent: 'draft' });
  assert.equal(r.status, 200, r.body);
  const t = await waitFor(async () => (await pageAt(BOOK_URL)).threads.find(x => x.msgs[0].gaps && x.msgs[0].gaps[0].mode === 'filled-by-agent'), 'the fill', 30000);
  const name = 'notes-on-an-invented-book';
  assert.deepEqual(tree(`assets/plots/${name}`), ['wave.html'], JSON.stringify({ plots: tree('assets/plots'), gap: t.msgs[0].gaps[0] }));
  assert.deepEqual(tree(`_code/${name}`), ['wave.js']);
  assert.deepEqual(t.msgs[0].gaps[0].figures.map(f => f.path).sort(), [`_code/${name}/wave.js`, `assets/plots/${name}/wave.html`]);
  assert.ok(oneshot().pop().input.includes('FIGURES.'));
});

await test('the same for a PAPER, and a figure folder the agent was not given stays untouched', async () => {
  write();
  const r = await send('reply', { rid: 'rid-figlib-pdf01', library: pdfKey, section: 1, start: 0, quote: 'Invented things are measured here.', comment: 'Draw it.\n/tk-claude plot a wave', intent: 'draft' });
  assert.equal(r.status, 200, r.body);
  await waitFor(async () => (await pageAt(PDF_URL)).threads.find(x => x.msgs[0].gaps && x.msgs[0].gaps[0].mode === 'filled-by-agent'), 'the fill', 30000);
  assert.deepEqual(tree('assets/plots/notes-on-an-invented-paper'), ['wave.html']);
  assert.ok(!tree('assets/plots').includes('evil.html'));
});

await test('a /tk line in a comment made in the extension\'s drawer on a book gets the same figures, in the same folder', async () => {
  write('wave3.html');
  const r = await POST(S, '/thread', { url: BOOK_URL, quote: 'Nothing else moved in the house.', msg: { text: 'Drawer.\n/tk-claude plot a wave' } }, { origin: `chrome-extension://${EXT}`, 'sec-fetch-site': 'cross-site' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const t = await waitFor(async () => (await pageAt(BOOK_URL)).threads.find(x => x.msgs[0].text.startsWith('Drawer.') && x.msgs[0].gaps && x.msgs[0].gaps[0].mode === 'filled-by-agent'), 'the fill', 30000);
  assert.equal(t.msgs[0].gaps[0].from, 'drawer');
  assert.deepEqual(t.msgs[0].gaps[0].figures.map(f => f.path).sort(), ['assets/plots/notes-on-an-invented-book/wave3.html']);
});

await test('with notes on, the entry in the running note carries the figures (blyg_figures) and the note\'s own slug names their folder', async () => {
  execFileSync('git', ['checkout', '-q', '-b', 'wip'], { cwd: rig.top });
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'The figure shows a wave.\n\n<iframe src="/assets/plots/notes-on-an-invented-book/wave2.html" title="A wave" height="500"></iframe>');
  write('wave2.html');
  const r = await send('reply', { rid: 'rid-figlib-note01', library: bookKey, section: 1, start: 0, quote: 'The lamp was lit at dusk.', comment: 'Into the notes.\n/tk-claude plot a wave', intent: 'draft', notes: true });
  assert.equal(r.status, 200, r.body);
  const file = await waitFor(() => fs.readdirSync(rig.folder).find(n => n.endsWith('.md')), 'the note', 30000);
  assert.equal(file, 'notes-on-an-invented-book.md', 'the note takes the name its figures sit under');
  const note = fs.readFileSync(path.join(rig.folder, file), 'utf8');
  assert.match(note, /blyg_figures:\n  - "(?:_code|assets\/plots)\/notes-on-an-invented-book\/wave2\.html"/, note);
  assert.match(note, /\[TK\]/);
  assert.match(note, /iframe src="\/assets\/plots\/notes-on-an-invented-book\/wave2\.html"/);
});

cleanup();
rig.done();
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
