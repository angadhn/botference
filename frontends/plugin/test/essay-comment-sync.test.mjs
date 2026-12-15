// essay-comment-sync.test.mjs — comments on a saved essay show in BOTH of the owner's interfaces: the extension on the live page, and the Hub's
// view of the saved essay (a clipping). One record is the source of truth: the page record for the essay's own address.
//
//   Hub -> extension   a reply written in the Hub is filed on that record (the extension reads it from there), and the extension's own `locate`
//                      finds its quote in the live page's text.
//   extension -> Hub   a comment made with the extension on the live page (POST /thread, at the live address as the tab has it) is shown by the
//                      `clipping-threads` route, placed in the essay's text on the right page; a quote the saved text does not have is listed
//                      with its quote, on every page; an address with a secret taken out shows nothing until the owner confirms it.
//
//   node test/essay-comment-sync.test.mjs
// Invented essays only (example.test). No network, no model.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import * as C from '../clippings.mjs';
import * as store from '../store.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'essaysync', waitMs: 20000 });
const Anchor = createRequire(import.meta.url)('../extension/anchor.js');
const PUBLIC = 'companion.example.com';

const vault = tmp('vault');
const clipFile = (title, source, body) => `---\ntitle: ${title}\nsource: ${source}\nauthor:\n  - "[[A Writer]]"\npublished: 2025-05-07\ntags:\n  - clippings\n---\n${body}\n`;
// two sections (so two pages), a link and emphasis in the first (the saved text has them as plain words), and a repeated sentence
const ESSAY = '## First\n\nThe harbour was *quiet* at dawn. The [tide tables](https://tides.example.test/t) said so.\n\nA lantern hung by the gate.\n\n## Second\n\nBy noon the harbour was loud.\n\nA lantern hung by the gate.\n\nThe last boat left before dark.\n';
fs.writeFileSync(path.join(vault, 'Essay.md'), clipFile('An invented essay', 'https://essay.example.test/posts/one/?utm_source=feed', ESSAY));
fs.writeFileSync(path.join(vault, 'Sheet.md'), clipFile('A shared sheet', 'https://sheet.example.test/s/1?key=0AbC&gid=1', 'A sheet of numbers about boats in the harbour.'));
const ID = C.clippingId('Essay.md'), SHEET = C.clippingId('Sheet.md');
const SOURCE = 'https://essay.example.test/posts/one/';          // the clipping's canonical address (tracking dropped)
const LIVE = 'https://essay.example.test/posts/one#comments';    // the live page as a tab has it: no trailing slash, a fragment

const root = tmp('root');
const cfgFile = path.join(root, '.botference', 'plugin', 'config.json');
fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
fs.writeFileSync(cfgFile, JSON.stringify({ author: 'owner', clippings: { folder: vault, collections: [{ name: 'Essays', files: ['Essay.md', 'Sheet.md'] }] } }));
const srv = await startServer({ root, args: ['--hosted'], env: { PLUGIN_BLYG_CHECKS: 'off', PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000',
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl'),
  PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl') } });
const S = srv.base;
assert.equal(cli(['pair', '--hub', 'https://blog.example.test', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: () => {} }), 0);
const key = L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`, text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key, p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}
const pageOf = url => GET(S, '/page?url=' + encodeURIComponent(url)).then(r => r.json);
const threads = async n => (await send('clipping-threads', { id: ID, page: n })).json;
const part = async n => (await send('clipping', { id: ID, page: n })).json;

await test('BEFORE ANYTHING: the essay has two pages and no comments; the route is read only and checks its body', async () => {
  const p1 = await part(1);
  assert.equal(p1.pages, 2);
  assert.equal(p1.source, SOURCE);
  const t = await threads(1);
  assert.deepEqual([t.ok, t.address, t.threads], [true, 'confirmed', []]);
  assert.equal((await send('clipping-threads', { id: ID, page: 0 })).status, 400);
  assert.equal((await send('clipping-threads', { id: ID, page: 3 })).status, 404);
  assert.equal((await send('clipping-threads', { id: 'nothex' })).status, 400);
  assert.equal((await send('clipping-threads', { id: C.clippingId('nothing.md'), page: 1 })).status, 404);
});

await test('HUB -> EXTENSION: a reply written in the Hub is on the record of the essay\'s address, and the extension\'s own locate finds it in the live page', async () => {
  const r = await send('reply', { rid: 'rid-sync-hub-01', clipping: ID, quote: 'By noon the harbour was loud.', comment: 'From the Hub.', intent: 'draft' });
  assert.equal(r.status, 200, r.body);
  // the record the extension reads for the tab (its address as the tab has it, and the clipping's own): one record
  const viaTab = await pageOf(LIVE), viaClip = await pageOf(SOURCE);
  const t = viaTab.threads.find(x => x.msgs[0].text === 'From the Hub.');
  assert.ok(t, 'the extension\'s page record holds the Hub reply');
  assert.equal(t.quote, 'By noon the harbour was loud.');
  assert.equal(viaClip.url, viaTab.url);
  assert.equal(store.pageKey(LIVE), store.pageKey(SOURCE), 'one key');
  // the live page's text is not the saved text: a menu before it, the link and emphasis drawn, curly marks, the page's own extra words
  const live = 'Menu Home About\nThe harbour was quiet at dawn. The tide tables said so.\nA lantern hung by the gate.\nBy noon the harbour was loud.\nA lantern hung by the gate.\nThe last boat left before dark.\nComments (3)';
  const at = Anchor.locate(live, { quote: t.quote, prefix: t.prefix, suffix: t.suffix, ordinal: t.ordinal, occurrences: t.occurrences });
  assert.equal(at.ok, true);
  assert.equal(live.slice(at.start, at.end), 'By noon the harbour was loud.');
  // …and the same reply is in the Hub's own view, on the page that holds its words (page 2), not on page 1
  const two = (await threads(2)).threads;
  assert.deepEqual(two.map(x => [x.quote, x.anchored, x.msgs[0].text]), [['By noon the harbour was loud.', true, 'From the Hub.']]);
  assert.deepEqual((await threads(1)).threads, []);
});

await test('HUB -> EXTENSION: a quote across two paragraphs and a quote with a marked-up word still anchor in a live page with other spacing', async () => {
  const r = await send('reply', { rid: 'rid-sync-hub-02', clipping: ID, quote: 'The harbour was quiet at dawn. The tide tables said so.\nA lantern hung by the gate.', comment: 'Two paragraphs.', intent: 'draft' });
  assert.equal(r.status, 200, r.body);
  const t = (await pageOf(LIVE)).threads.find(x => x.msgs[0].text === 'Two paragraphs.');
  const live = 'The harbour was quiet at dawn. The tide tables said so. A lantern hung by the gate. By noon the harbour was loud.';
  const at = Anchor.locate(live, { quote: t.quote, prefix: t.prefix, suffix: t.suffix });
  assert.equal(at.ok, true, 'a paragraph break in the quote is found as a space in the live text');
});

await test('EXTENSION -> HUB: a comment made on the live page shows in the Hub\'s view, placed at its quote, on its own page; a repeated sentence takes the copy the anchor names', async () => {
  const msg = { text: 'From the extension.' };
  let r = await POST(S, '/thread', { url: LIVE, quote: 'The last boat left before dark.', prefix: 'A lantern hung by the gate. ', suffix: '', msg });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const two = (await threads(2)).threads;
  const mine = two.find(x => x.msgs[0].text === 'From the extension.');
  assert.ok(mine && mine.anchored);
  const text = (await part(2)).text;
  assert.equal(text.slice(mine.start, mine.end), 'The last boat left before dark.');
  assert.equal(mine.msgs[0].by, 'owner');
  assert.ok(!(await threads(1)).threads.some(x => x.msgs[0].text === 'From the extension.'));
  // a sentence the essay says twice, with the extension's own anchor for the second copy (the first copy is on page 1)
  const t2 = await POST(S, '/thread', { url: SOURCE, quote: 'A lantern hung by the gate.', prefix: 'By noon the harbour was loud.\n', suffix: '', ordinal: 1, occurrences: 2, msg: { text: 'Second lantern.' } });
  assert.equal(t2.status, 200, JSON.stringify(t2.json));
  const one = (await threads(1)).threads.filter(x => x.quote.startsWith('A lantern'));
  const twoL = (await threads(2)).threads.filter(x => x.quote.startsWith('A lantern'));
  assert.deepEqual([one.length, twoL.length], [0, 1], 'it is shown once, on the page of the copy the anchor names');
  assert.equal((await part(2)).text.slice(twoL[0].start, twoL[0].end), 'A lantern hung by the gate.');
});

await test('ADDRESS: the record is found by the store\'s own page key (fragment, trailing slash, tracking parameters); other schemes and hosts are other pages', async () => {
  const same = ['https://essay.example.test/posts/one/', 'https://essay.example.test/posts/one#x', 'https://essay.example.test/posts/one?utm_source=a&fbclid=b', 'https://essay.example.test/posts/one/?utm_medium=m#y'];
  for (const u of same) assert.equal(store.pageKey(u), store.pageKey(SOURCE), u);
  await POST(S, '/thread', { url: same[2], quote: 'By noon the harbour was loud.', prefix: '', suffix: '', msg: { text: 'Via a campaign link.' } });
  assert.ok((await threads(2)).threads.some(x => x.msgs[0].text === 'Via a campaign link.'), 'a tab that arrived from a newsletter link wrote to the same record');
  // not the same page: http, another host, another path. Not shown (no guessing). http and https are different keys in the store, and stay so here.
  for (const u of ['http://essay.example.test/posts/one', 'https://other.example.test/posts/one', 'https://essay.example.test/posts/two']) {
    assert.notEqual(store.pageKey(u), store.pageKey(SOURCE), u);
    await POST(S, '/thread', { url: u, quote: 'By noon the harbour was loud.', prefix: '', suffix: '', msg: { text: `Elsewhere ${u}` } });
  }
  const all = JSON.stringify([await threads(1), await threads(2)]);
  assert.ok(!all.includes('Elsewhere'), 'a comment on another address is not shown');
});

await test('A QUOTE THE SAVED TEXT DOES NOT HAVE: listed with its quote, not placed, on every page', async () => {
  const r = await POST(S, '/thread', { url: LIVE, quote: 'A paragraph only the live page has.', prefix: '', suffix: '', msg: { text: 'Orphan.' } });
  assert.equal(r.status, 200);
  for (const n of [1, 2]) {
    const lost = (await threads(n)).threads.filter(x => x.msgs[0].text === 'Orphan.');
    assert.equal(lost.length, 1, `page ${n}`);
    assert.deepEqual([lost[0].anchored, lost[0].quote, 'start' in lost[0]], [false, 'A paragraph only the live page has.', false]);
  }
});

await test('AN ADDRESS NOT CONFIRMED (a secret-named parameter was dropped): a record is there, but no comments are shown, until the owner confirms it', async () => {
  const src = (await send('clipping', { id: SHEET, page: 1 })).json.source;
  assert.equal(src, 'https://sheet.example.test/s/1?gid=1');
  await POST(S, '/thread', { url: src, quote: 'A sheet of numbers', prefix: '', suffix: '', msg: { text: 'On the sheet.' } });
  assert.equal((await pageOf(src)).threads.length, 1);
  const hidden = (await send('clipping-threads', { id: SHEET, page: 1 })).json;
  assert.deepEqual([hidden.ok, hidden.address, hidden.threads], [true, 'unconfirmed', []]);
  assert.ok(!JSON.stringify(hidden).includes('On the sheet.'));
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.clippings.confirmed_sources = [src];
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const shown = (await send('clipping-threads', { id: SHEET, page: 1 })).json;
  assert.deepEqual([shown.address, shown.threads.map(x => [x.msgs[0].text, x.anchored])], ['confirmed', [['On the sheet.', true]]]);
});

await test('ONE RECORD: reading the comments changes nothing and keeps no copy; the setting removed, the route is 404 at once', async () => {
  const before = (await pageOf(SOURCE)).threads.length;
  await threads(1); await threads(2);
  assert.equal((await pageOf(SOURCE)).threads.length, before, 'reading changes nothing');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  delete cfg.clippings;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  assert.equal((await send('clipping-threads', { id: ID, page: 1 })).status, 404);
});

cleanup();
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
