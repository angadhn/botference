// hub-link-library-server.test.mjs — the Library routes of the hub link through the real companion: a saved book and a saved paper (made
// the way the extension makes them: POST /page, POST /snapshot) read one section at a time over the signed link, and a comment filed
// from the Hub into the SAME record by the same code that files a Hub reply (its /tk gap asked, the owner's provenance), with an
// agent summoned by an @-mention as the extension's thread summons one.
//
//   node test/hub-link-library-server.test.mjs
//
// Invented records only. No model is called (test/oneshot-stub.mjs, test/mock-bridge.mjs); nothing leaves this machine.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST, inputs } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(TEST, '..', 'server.mjs');
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: SERVER, tag: 'hublib', waitMs: 20000 });
const R = createRequire(import.meta.url);
const Anchor = R('../extension/anchor.js');
const Adapters = R('../extension/adapters.js');

const PUBLIC = 'companion.example.com';
const root = tmp('lib');
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000',
  PLUGIN_BRIDGE_POOL: '1',
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl'),
  PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl') };
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner' }));
const srv = await startServer({ root, args: ['--hosted'], env });
const S = srv.base;
{ const out = []; assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: s => out.push(s) }), 0, out.join('\n')); }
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

// ---- the records, made as the extension makes them ----
const BOOK_URL = 'bfp-book://isbn/9780000000002', PDF_URL = `bfp-pdf://text/${'ab'.repeat(32)}`;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const FIG = `fig-${crypto.createHash('sha256').update(png).digest('hex').slice(0, 12)}.png`;
const CHAPTERS = [{ index: 0, title: 'The Lamp', lines: ['The lamp was lit at dusk.', 'A moth came to the lamp and stayed.', `[figure ${FIG}: A small lamp]`, 'Nothing else moved in the house.'] },
  { index: 1, title: 'The Wall', lines: ['The moth left at dawn.', 'Nothing else moved in the house.'] }];
const PAGES = [{ page: 1, lines: ['Abstract. We study invented things.'] }, { page: 2, lines: ['Results. The invented things grew.', 'Invented things are measured here.'] }];
const b64 = s => Buffer.from(s).toString('base64');
let bookKey = '', pdfKey = '';
await test('seed: a book and a paper saved as the extension saves them', async () => {
  let r = await POST(S, '/page', { url: BOOK_URL, title: 'An Invented Book', kind: 'book', article_meta: { author: 'A. Writer' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await POST(S, '/snapshot', { url: BOOK_URL, html: Adapters.bookSnapshotHtml(CHAPTERS) });
  assert.equal(r.json.stored, true);
  r = await POST(S, '/book-figure', { url: BOOK_URL, name: FIG, data: png.toString('base64') });
  assert.equal(r.json.stored, true, JSON.stringify(r.json));
  r = await POST(S, '/page', { url: PDF_URL, title: 'An Invented Paper', kind: 'pdf' });
  r = await POST(S, '/snapshot', { url: PDF_URL, html: Adapters.pdfSnapshotHtml(PAGES) });
  assert.equal(r.json.stored, true);
  await POST(S, '/page', { url: 'https://example.test/article', title: 'A Web Article', kind: 'article' });
  bookKey = (await send('library', {})).json.books.find(b => b.kind === 'book').key;
  pdfKey = (await send('library', {})).json.books.find(b => b.kind === 'pdf').key;
});

await test('library: books and papers only; a body that is not a number is refused', async () => {
  const r = await send('library', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.books.map(b => b.kind).sort(), ['book', 'pdf']);
  assert.ok(!r.body.includes('Web Article'));
  assert.equal((await send('library', { offset: 'x' })).status, 400);
  assert.equal((await send('library', { limit: 0 })).status, 400);
});

await test('library-doc and library-section: one section at a time; the figure line is a name, not a path', async () => {
  const d = (await send('library-doc', { key: bookKey })).json;
  assert.deepEqual(d.sections.map(s => s.title), ['The Lamp', 'The Wall']);
  const s = (await send('library-section', { key: bookKey, n: 1 })).json;
  assert.equal(s.title, 'The Lamp');
  const fig = s.lines.find(l => l.fig);
  assert.match(fig.fig, /^fig-[0-9a-f]{12}\.png$/);
  assert.ok(!s.lines.some(l => l.t && l.t.includes('[figure')));
  assert.equal((await send('library-section', { key: bookKey, n: 99 })).status, 404);
  assert.equal((await send('library-doc', { key: '0'.repeat(40) })).status, 404);
  assert.equal((await send('library-doc', { key: '../x' })).status, 400);
  const f = await send('library-figure', { key: bookKey, file: fig.fig });
  assert.equal(f.json.type, 'image/png');
  assert.deepEqual(Buffer.from(f.json.b64, 'base64'), png);
  assert.equal((await send('library-figure', { key: bookKey, file: '../../config.json' })).status, 404);
  assert.equal((await send('library-figure', { key: bookKey })).status, 400);
  assert.equal((await send('library-figure', { key: bookKey, file: fig.fig, page: 1 })).status, 400);
});

await test('library-place: kept, read back with the document, bad ones refused', async () => {
  assert.equal((await send('library-place', { key: bookKey, section: 2, offset: 12 })).status, 200);
  { const pl = (await send('library-doc', { key: bookKey })).json.place; assert.deepEqual([pl.section, pl.offset, pl.label], [2, 12, 'ch. 2, The Wall']); }
  assert.equal((await send('library-place', { key: bookKey, section: 2, offset: -1 })).status, 400);
  assert.equal((await send('library-place', { key: '0'.repeat(40), section: 1, offset: 0 })).status, 404);
});


await test('library-bookmark: add, rename, remove through the signed route; the document and the places carry them; bad ones refused', async () => {
  const a = await send('library-bookmark', { key: bookKey, op: 'add', id: 'bmtest01', section: 1, offset: 0, label: 'start' });
  assert.equal(a.status, 200); assert.equal(a.json.bookmarks.length, 1); assert.match(a.json.bookmarks[0].snippet, /^The lamp was lit/);
  assert.equal((await send('library-doc', { key: bookKey })).json.bookmarks.length, 1);
  assert.equal((await send('library-bookmark', { key: bookKey, op: 'rename', id: 'bmtest01', label: 'chapter one' })).json.bookmarks[0].label, 'chapter one');
  assert.equal((await send('library-bookmark', { key: bookKey, op: 'remove', id: 'bmtest01' })).json.bookmarks.length, 0);
  for (const [body, status] of [[{ key: bookKey, op: 'nope' }, 400], [{ key: bookKey, op: 'add', section: 1, offset: -3 }, 400], [{ key: '0'.repeat(40), op: 'add', section: 1, offset: 0 }, 404], [{ key: bookKey, op: 'remove', id: 'gone0001' }, 404], [{ op: 'add' }, 400]])
    assert.equal((await send('library-bookmark', body)).status, status, JSON.stringify(body));
});
await test('the extension\'s shared place: owner routes GET/POST /library-place; a fraction in, the Hub\'s offset out; the newest write is what a list and a document say', async () => {
  const w = (await POST(S, '/library-place', { url: BOOK_URL, section: 1, frac: 0.5 })).json;
  assert.equal(w.place.section, 1); assert.ok(w.place.offset > 0);
  const g = (await GET(S, `/library-place?url=${encodeURIComponent(BOOK_URL)}`)).json;
  assert.deepEqual(g.place, w.place);
  assert.equal((await send('library-doc', { key: bookKey })).json.place.at, w.place.at);
  assert.match((await send('library', {})).json.books.find(b => b.key === bookKey).place, /^ch\. 1/);
  assert.equal((await GET(S, `/library-place?url=${encodeURIComponent('bfp-book://isbn/9999999999')}`)).status, 404);
  assert.equal((await POST(S, '/library-place', { url: BOOK_URL, section: 1, frac: 7 })).status, 400);
});

await test('library-shelf: set, filtered list, shown in the document; bad shelf, bad key, article refused', async () => {
  assert.equal((await send('library', {})).json.books.every(b => b.shelf === 'reading'), true);
  assert.equal((await send('library-shelf', { key: bookKey, shelf: 'not-reading' })).status, 200);
  assert.deepEqual((await send('library', { shelf: 'not-reading' })).json.books.map(b => b.key), [bookKey]);
  assert.deepEqual((await send('library', { shelf: 'reading' })).json.books.map(b => b.key), [pdfKey]);
  assert.equal((await send('library-doc', { key: bookKey })).json.shelf, 'not-reading');
  assert.equal((await send('library-shelf', { key: bookKey, shelf: 'done' })).status, 400);
  assert.equal((await send('library-shelf', { key: bookKey })).json.shelf, 'not-reading', 'no shelf given: it says which shelf it is on');
  assert.equal((await send('library', { shelf: 'done' })).status, 400);
  assert.equal((await send('library-shelf', { key: '../x', shelf: 'reading' })).status, 400);
  assert.equal((await send('library-shelf', { key: '0'.repeat(40), shelf: 'reading' })).status, 404);
  assert.equal((await send('library-shelf', { key: bookKey, shelf: 'reading' })).status, 200);
  assert.deepEqual((await send('library', { shelf: 'reading' })).json.books.map(b => b.key).sort(), [bookKey, pdfKey].sort());
});

const comment = (rid, extra = {}) => send('reply', { rid, library: bookKey, section: 2, start: 'The moth left at dawn.'.length + 1, quote: 'Nothing else moved in the house.', comment: 'From the phone.', intent: 'draft', ...extra });
const pageAt = async url => (await GET(S, '/page?url=' + encodeURIComponent(url))).json;

await test('a comment from the Hub is a thread of the SAME record, anchored as the extension anchors it, typed by the owner on the link', async () => {
  const r = await comment('rid-lib-0000001');
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.state, 'saved');
  const page = await pageAt(BOOK_URL);
  assert.equal(page.threads.length, 1);
  const t = page.threads[0];
  assert.equal(t.msgs[0].text, 'From the phone.');
  assert.equal(t.msgs[0].provenance, 'owner-typed');
  assert.equal(t.msgs[0].channel, 'hub-link');
  assert.equal(t.via, 'hub-link');
  assert.deepEqual([t.section, t.chapter_no, t.ordinal, t.occurrences], ['The Wall', 2, 2, 2]);
  // the extension's own matching function finds it where it was made (the second copy of the sentence)
  const raw = CHAPTERS.map(c => c.lines.filter(l => !/^\[figure /.test(l)).join('\n')).join('\n');
  const hit = Anchor.locate(raw, t);
  assert.equal(hit.ok, true);
  assert.equal(hit.start, raw.lastIndexOf('Nothing else moved in the house.'));
  // and the reader shows it in its chapter
  const sec = (await send('library-section', { key: bookKey, n: 2 })).json;
  assert.deepEqual(sec.threads.map(x => [x.id, x.anchored]), [[t.id, true]]);
  // the same rid again files nothing a second time
  const again = await comment('rid-lib-0000001');
  assert.equal(again.json.repeated, true);
  assert.equal((await pageAt(BOOK_URL)).threads.length, 1);
});

await test('a /tk gap in a Library comment is asked exactly as in a Hub reply, and the message holds its filled passage', async () => {
  const r = await comment('rid-lib-0000002', { quote: 'The moth left at dawn.', start: 0, comment: 'Look at this.\n/tk-claude say it in one line' });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.gaps.total, 1);
  const t = await waitFor(async () => (await pageAt(BOOK_URL)).threads.find(x => x.msgs[0].text.startsWith('Look at this.') && x.msgs[0].gaps && x.msgs[0].gaps[0].mode === 'filled-by-agent'), 'the fill');
  assert.equal(t.msgs[0].gaps[0].text, 'ONESHOT filled text.');
  assert.equal(t.msgs[0].provenance, 'owner-typed');
  const st = (await send('status', { rids: ['rid-lib-0000002'], text: true })).json.replies[0];
  assert.deepEqual(st.gaps, { total: 1, written: 1, failed: 0 });
  assert.ok(st.blocks.some(b => b.kind === 'agent' && b.text === 'ONESHOT filled text.'));
  // the reader's section answer carries the same blocks
  const sec = (await send('library-section', { key: bookKey, n: 2 })).json;
  const mine = sec.threads.find(x => x.id === t.id);
  assert.ok(mine.msgs[0].blocks.some(b => b.kind === 'agent' && b.state === 'filled-by-agent'));
});

await test('an @-mention in a Library comment summons the agent as the extension\'s thread does', async () => {
  const r = await comment('rid-lib-0000003', { quote: 'The lamp was lit at dusk.', section: 1, start: 0, comment: '@claude what is the lamp?' });
  assert.equal(r.status, 200, r.body);
  const seen = await waitFor(() => inputs(path.join(root, 'mock.jsonl')).find(t => t.includes('what is the lamp?')), 'the turn');
  assert.ok(seen.includes('what is the lamp?'));
});

await test('a PDF comment carries its page; a passage not in the section, a wrong key, a publish intent and a stray field are refused', async () => {
  const r = await send('reply', { rid: 'rid-lib-0000004', library: pdfKey, section: 2, start: 0, quote: 'Invented things are measured here.', comment: 'Paper note.', intent: 'draft' });
  assert.equal(r.status, 200, r.body);
  const t = (await pageAt(PDF_URL)).threads[0];
  assert.deepEqual([t.page, t.section, t.chapter_no], [2, undefined, undefined]);
  const no = (body, rid) => send('reply', { rid, library: bookKey, section: 1, start: 0, quote: 'The lamp was lit at dusk.', comment: 'x', intent: 'draft', ...body });
  assert.equal((await no({ quote: 'Abstract. We study invented things.' }, 'rid-lib-0000005')).status, 422);
  assert.equal((await no({ library: '1'.repeat(40) }, 'rid-lib-0000006')).status, 404);
  assert.equal((await no({ library: 'nope' }, 'rid-lib-0000007')).status, 400);
  assert.equal((await no({ intent: 'publish' }, 'rid-lib-0000008')).status, 400);
  assert.equal((await no({ section: 'one' }, 'rid-lib-0000009')).status, 400);
  assert.equal((await no({ post: { page: 'x', origin: 'y', id: 'z' } }, 'rid-lib-0000010')).status, 400, 'exactly one target');
  // an article is not in the library: its key is unknown to these routes
  const art = await POST(S, '/page', { url: 'https://example.test/article', title: 'A Web Article', kind: 'article' });
  assert.equal((await send('library-doc', { key: crypto.createHash('sha1').update('https://example.test/article').digest('hex') })).status, 404);
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
