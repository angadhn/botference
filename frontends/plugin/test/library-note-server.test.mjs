// library-note-server.test.mjs — `botference library-note` as a separate process beside a RUNNING companion (the two share the data folder), and what the Hub
// then reads over the signed link: the notes in the document's jump list (`highlights`), a physical-only book's list in the order of its pages, the Hub's edit of the
// owner's first message (`library-edit`), and the address the command prints. The command is run as the agent runs it, from its file.
//
//   node test/library-note-server.test.mjs
//
// Invented books; no model is called.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHarness, POST } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(TEST, '..', 'server.mjs');
const NOTE_CLI = path.join(TEST, '..', 'library-note-cli.mjs');
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: SERVER, tag: 'libnote', waitMs: 20000 });
const Adapters = createRequire(import.meta.url)('../extension/adapters.js');
const PUBLIC = 'companion.example.com';
const root = tmp('note');
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000', PLUGIN_BRIDGE_POOL: '1',
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl'),
  PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl') };
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'the owner' }));
const srv = await startServer({ root, args: ['--hosted'], env });
const S = srv.base;
{ const out = []; assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: s => out.push(s) }), 0, out.join('\n')); }
const key = () => L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`, text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key(), p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}
// the command, as an agent runs it: its own process, the same data folder and secrets, and --json
const note = (...args) => {
  const r = spawnSync(process.execPath, [NOTE_CLI, ...args, '--json'], { env: { ...process.env, BOTFERENCE_PROJECT_ROOT: root, BOTFERENCE_SECRETS_DIR: SECRETS }, encoding: 'utf8' });
  let json = null; try { json = JSON.parse(r.stdout); } catch { }
  return { code: r.status, json, text: r.stdout + r.stderr };
};

const URL = 'bfp-book://isbn/9780000000002';
const CHAPTERS = [{ index: 0, title: 'The Lamp', lines: ['The lamp was lit at dusk.', 'A moth came to the lamp and stayed all night until the morning came.'] },
  { index: 1, title: 'The Wall', lines: ['The moth left at dawn and the wall was cold.', 'Nothing else moved in the house for a long while.'] }];
let bookKey = '', physKey = '', first = null;

await test('seed: a book with text, saved as the extension saves it, listed over the signed link while the companion runs', async () => {
  await POST(S, '/page', { url: URL, title: 'An Invented Book', kind: 'book', article_meta: { author: 'A. Writer' } });
  assert.equal((await POST(S, '/snapshot', { url: URL, html: Adapters.bookSnapshotHtml(CHAPTERS) })).json.stored, true);
  const f = note('find', 'invented');
  assert.equal(f.code, 0, f.text);
  bookKey = f.json.books[0].key;
  assert.deepEqual([f.json.books[0].title, f.json.books[0].held], ['An Invented Book', 'text']);
  assert.equal((await send('library', {})).json.books.find(b => b.key === bookKey).title, 'An Invented Book');
});

await test('a note left by the command is an ordinary thread the Hub reads: anchored in its chapter, authored as the owner, and in the jump list with its address', async () => {
  const r = note('add', '--book', 'An Invented Book', '--quote', 'The moth left at dawn and the wall was cold.', '--note', 'The moth again.', '--page', '31');
  assert.equal(r.code, 0, r.text);
  first = r.json;
  assert.deepEqual([first.form, first.address.startsWith('https://blog.example.com/blyg/hub?view=book&id=')], ['placed', true]);
  assert.ok(first.address.endsWith(`&t=${first.id}`));
  const d = (await send('library-doc', { key: bookKey })).json;
  assert.deepEqual(d.highlights.map(h => [h.id, h.first, h.label, typeof h.n]), [[first.id, 'The moth left at dawn and the wall was cold.', 'The Wall, p. 31', 'number']]);
  const sec = (await send('library-section', { key: bookKey, n: d.highlights[0].n })).json;
  const t = sec.threads.find(x => x.id === first.id);
  assert.deepEqual([t.anchored, t.msgs[0].text, t.msgs[0].mine, t.printed_page], [true, 'The moth again.', true, 31]);
});

await test('the Hub\'s edit changes only the owner\'s first message, named by its time; the companion refuses a stranger\'s message, a wrong time, an empty id and an over-long text', async () => {
  const sectionOf = async () => (await send('library-section', { key: bookKey, n: (await send('library-doc', { key: bookKey })).json.highlights[0].n })).json;
  const view = (await sectionOf()).threads.find(x => x.id === first.id).msgs[0];
  assert.deepEqual([view.first, view.mine, typeof view.ts], [true, true, 'string'], 'the page is told which message is the first');
  assert.equal((await send('library-edit', { key: bookKey, thread_id: first.id, text: 'no time' })).status, 400);
  assert.equal((await send('library-edit', { key: bookKey, thread_id: first.id, text: 'wrong time', ts: '1999' })).status, 404);
  const ok = await send('library-edit', { key: bookKey, thread_id: first.id, text: 'The moth again, and why it leaves.', ts: view.ts });
  assert.equal(ok.status, 200, ok.body);
  assert.equal((await sectionOf()).threads.find(x => x.id === first.id).msgs[0].text, 'The moth again, and why it leaves.');
  assert.equal((await send('library-edit', { key: bookKey, thread_id: 'nope', text: 'x', ts: view.ts })).status, 404);
  assert.equal((await send('library-edit', { key: bookKey, thread_id: first.id, text: 'x'.repeat(4001), ts: view.ts })).status, 400);
  assert.equal((await send('library-edit', { key: bookKey, thread_id: first.id, ts: view.ts })).status, 400);
  assert.equal((await send('library-edit', { key: 'short', thread_id: first.id, text: 'x', ts: view.ts })).status, 400);
  // a comment typed in the extension is not the Hub's to edit: it must be THERE (checked first, so the test cannot pass by finding nothing)
  const made = await POST(S, '/thread', { url: URL, quote: 'The lamp was lit at dusk.', prefix: '', suffix: '', msg: { text: 'my own' }, section: 'The Lamp', chapter_no: 1 });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  const ext = (await send('library-doc', { key: bookKey })).json.highlights.find(h => h.first === 'The lamp was lit at dusk.');
  assert.ok(ext, 'the extension\'s comment is in the book\'s list');
  const extTs = (await send('library-section', { key: bookKey, n: ext.n })).json.threads.find(x => x.id === ext.id).msgs[0].ts;
  assert.equal((await send('library-edit', { key: bookKey, thread_id: ext.id, text: 'changed', ts: extTs })).status, 403);
});

await test('a book held on paper only: added by the command, listed with no text, and its reader list is the notes by page, then chapter as typed, then when added', async () => {
  const b = note('add-book', '--title', 'The Paper Lighthouse', '--author', 'P. Maker', '--year', '1987');
  assert.equal(b.code, 0, b.text);
  physKey = b.json.key;
  const row = (await send('library', {})).json.books.find(x => x.key === physKey);
  assert.deepEqual([row.kind, row.holding, row.has_text, row.year], ['book', 'physical', false, 1987]);
  for (const a of [['--note', 'late thought', '--page', '112'], ['--note', 'early thought', '--page', '9', '--quote', 'a line from the paper copy'], ['--note', 'in a chapter', '--chapter', '4'], ['--note', 'floating']]) assert.equal(note('add', '--book', physKey, ...a).code, 0);
  const d = (await send('library-doc', { key: physKey })).json;
  assert.deepEqual([d.holding, d.has_text], ['physical', false]);
  assert.deepEqual(d.kept.map(k => [k.label, k.msgs[0].text]), [['p. 9', 'early thought'], ['p. 112', 'late thought'], ['ch. 4', 'in a chapter'], ['', 'floating']]);
  assert.deepEqual(d.highlights.map(h => h.label), ['p. 9', 'p. 112', 'ch. 4', '']);
  assert.equal(d.kept[0].quote, 'a line from the paper copy');
  const l = note('list', '--book', 'The Paper Lighthouse');
  assert.deepEqual(l.json.notes.map(n => n.note), ['early thought', 'late thought', 'in a chapter', 'floating']);
});

await test('put away, ambiguous and unknown: nothing is written, and the command says why', async () => {
  const twin = k => note('add-book', '--title', 'Twin', '--author', k);
  twin('One'); twin('Two');
  const r = note('add', '--book', 'Twin', '--note', 'x');
  assert.deepEqual([r.code, r.json.code, r.json.candidates.length], [1, 'ambiguous', 2]);
  assert.equal(note('add', '--book', 'Nothing Called This', '--note', 'x').code, 1);
  await send('library-shelf', { key: physKey, shelf: 'put-away' });
  assert.equal(note('find', 'paper lighthouse').json.books.length, 0);
  assert.equal(note('add', '--book', physKey, '--note', 'x').code, 1);
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
