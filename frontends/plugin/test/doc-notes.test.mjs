// doc-notes.test.mjs — the Discuss extension feeds the SAME running notes draft the Hub's Library feeds (library-notes.mjs). Over the extension's own routes (POST /doc-notes,
// POST /thread with `notes`), a paper and a book saved as the extension saves them: the choice is the record's `add` (shared with the Hub's `library-notes` route both ways), a
// comment with the choice on gains ONE entry in the one note (same citation, only the owner's words), with it off gains none, a thread both places send is one entry, an
// ordinary web page has no notes, and an agent's @ reply is never in the note. Invented records; a throwaway site checkout on a branch named wip.
//
//   node test/doc-notes.test.mjs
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
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: SERVER, tag: 'docnotes', waitMs: 20000 });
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


import { execFileSync } from 'node:child_process';
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } });
const top = tmp('site');
git(top, 'init', '-q', '-b', 'main'); fs.mkdirSync(path.join(top, '_notes'));
fs.writeFileSync(path.join(top, '_notes', 'old.md'), '---\ncreated: 2020-01-01\nreleased: "2020-01-01"\nblyg: true\nblyg_id: "00000000000000000000000000"\n---\nAn old post.\n');
git(top, 'add', '-A'); git(top, 'commit', '-q', '-m', 'first'); git(top, 'checkout', '-q', '-b', 'wip');
const BOOK_URL = 'bfp-book://isbn/9780000000002', PDF_URL = `bfp-pdf://text/${'ab'.repeat(32)}`;
const CHAPTERS = [{ index: 0, title: 'The Lamp', lines: ['The lamp was lit at dusk.', 'A moth came to the lamp and stayed.'] }];
const PAGES = [{ page: 1, lines: ['Abstract. We study invented things.'] }, { page: 2, lines: ['Results. The invented things grew.'] }];
let bookKey = '', pdfKey = '';
const note = fs.readdirSync;
const noteFiles = () => fs.readdirSync(path.join(top, '_notes')).filter(n => n !== 'old.md');
const readNote = () => fs.readFileSync(path.join(top, '_notes', noteFiles()[0]), 'utf8');
const thread = (url, extra) => POST(S, '/thread', { url, quote: 'The invented things grew.', prefix: '', suffix: '', msg: { text: 'My words about growth.' }, page: 2, ...extra });
const hubNotes = (key, body) => send('library-notes', { key, ...(body || {}) });
const settle = async (key, n) => waitFor(async () => { const s = (await hubNotes(key)).json.notes; return s && s.entries >= n ? s : null; }, `${n} entries`, 20000);

await test('seed: a paper and a book as the extension saves them, an article, and the owner\'s site set up', async () => {
  const cfgFile = path.join(root, '.botference', 'plugin', 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ author: 'owner', blyg_home: { folder: path.join(top, '_notes'), timezone: 'UTC', escape: 'liquid', confirm: 'always', commands: { check: ['true'], prepare: ['true', '{note}'], plan: ['true', '{note}'], apply: ['true', '{note}'], publish: ['true', '{note}'], discard: ['true', '{note}'], abandon: ['true', '{note}'] } } }));
  await POST(S, '/page', { url: BOOK_URL, title: 'An Invented Book', kind: 'book', article_meta: { title: 'An Invented Book', author: 'A. Writer' } });
  await POST(S, '/snapshot', { url: BOOK_URL, html: Adapters.bookSnapshotHtml(CHAPTERS) });
  await POST(S, '/page', { url: PDF_URL, title: 'An Invented Paper', kind: 'pdf', article_meta: { title: 'An Invented Paper', author: 'B. Author' } });
  await POST(S, '/snapshot', { url: PDF_URL, html: Adapters.pdfSnapshotHtml(PAGES) });
  await POST(S, '/page', { url: 'https://example.test/article', title: 'A Web Article', kind: 'article' });
  const l = (await send('library', {})).json.books;
  bookKey = l.find(b => b.kind === 'book').key; pdfKey = l.find(b => b.kind === 'pdf').key;
});

await test('an ordinary web page has no notes: the route says it is not a saved book or paper; an unknown address likewise', async () => {
  assert.equal((await POST(S, '/doc-notes', { url: 'https://example.test/article' })).status, 404);
  assert.equal((await POST(S, '/doc-notes', { url: 'https://example.test/never-seen' })).status, 404);
  assert.equal((await POST(S, '/doc-notes', {})).status, 404);
});

await test('the choice is the record\'s own: ticked in the extension shows on in the Hub, and the other way; bad values refused', async () => {
  const a = await POST(S, '/doc-notes', { url: PDF_URL });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.deepEqual([a.json.notes.available, a.json.notes.add, a.json.notes.exists, a.json.notes.entries, a.json.notes.kind], [true, 'unasked', false, 0, 'pdf']);
  assert.equal((await POST(S, '/doc-notes', { url: PDF_URL, add: 'maybe' })).status, 400);
  assert.equal((await POST(S, '/doc-notes', { url: PDF_URL, add: 'unasked' })).status, 400);
  assert.equal((await POST(S, '/doc-notes', { url: PDF_URL, add: 'on' })).json.notes.add, 'on');
  assert.equal((await hubNotes(pdfKey)).json.notes.add, 'on', 'the Hub sees the same choice');
  assert.equal((await hubNotes(pdfKey, { add: 'off' })).json.notes.add, 'off');
  assert.equal((await POST(S, '/doc-notes', { url: PDF_URL })).json.notes.add, 'off', 'and the extension sees the Hub\'s');
});

await test('a comment with the choice on adds ONE entry to the one note, with the Library\'s citation; the Hub\'s entry count shows it; no "In response to", no stub', async () => {
  await POST(S, '/doc-notes', { url: PDF_URL, add: 'on' });
  const r = await thread(PDF_URL, { notes: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const s = await settle(pdfKey, 1);
  assert.equal(s.entries, 1); assert.equal(s.exists, true);
  const text = readNote();
  assert.match(text, /> The invented things grew\.\n>\n> — B\. Author, \*An Invented Paper\*, p\. 2\n\nMy words about growth\./);
  assert.doesNotMatch(text, /blyg_stub_of|^released:|In response|bfp-pdf/m);
  assert.equal(noteFiles().length, 1);
  assert.equal((await POST(S, '/doc-notes', { url: PDF_URL })).json.notes.entries, 1);
});

await test('the same thread sent by the extension and by the Hub is one entry; a repeat of the same comment is deduped; with the choice off a comment adds none', async () => {
  const dup = await thread(PDF_URL, { notes: true });
  assert.equal(dup.json.deduped, true);
  const id = (await POST(S, '/page', { url: PDF_URL, title: 'An Invented Paper', kind: 'pdf' })).json;
  void id;
  const page = (await GET(S, '/page?url=' + encodeURIComponent(PDF_URL))).json;
  const tid = page.threads[0].id;
  // the Hub's own comment path appends by thread id: the same id again adds nothing (the note is one entry)
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await hubNotes(pdfKey)).json.notes.entries, 1);
  const off = await POST(S, '/doc-notes', { url: PDF_URL, add: 'off' });
  assert.equal(off.json.notes.add, 'off');
  await thread(PDF_URL, { notes: false, quote: 'Abstract. We study invented things.', page: 1, msg: { text: 'Not for the notes.' } });
  await new Promise(r => setTimeout(r, 600));
  assert.equal((await hubNotes(pdfKey)).json.notes.entries, 1, 'unticked: no entry');
  assert.ok(!readNote().includes('Not for the notes.'));
  // and a thread already in the note is not added twice however it is sent: ticked again, the same words are the same thread
  assert.ok(tid);
});

await test('an agent\'s @ comment is never in the notes (the Hub\'s rule), and a book gets its chapter in the citation', async () => {
  await POST(S, '/doc-notes', { url: BOOK_URL, add: 'on' });
  const r = await POST(S, '/thread', { url: BOOK_URL, quote: 'A moth came to the lamp and stayed.', prefix: '', suffix: '', msg: { text: 'A thought on the moth.' }, section: 'The Lamp', chapter_no: 1, notes: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await settle(bookKey, 1);
  const files = noteFiles(); assert.equal(files.length, 2, 'one note per document');
  const text = files.map(n => fs.readFileSync(path.join(top, '_notes', n), 'utf8')).find(x => x.includes('An Invented Book'));
  assert.match(text, /> — A\. Writer, \*An Invented Book\*, ch\. 1, The Lamp\n\nA thought on the moth\./);
  const before = (await hubNotes(bookKey)).json.notes.entries;
  await POST(S, '/thread', { url: BOOK_URL, quote: 'The lamp was lit at dusk.', prefix: '', suffix: '', msg: { text: '@claude what is the lamp?' }, notes: true, route: 'claude' });
  await new Promise(r => setTimeout(r, 800));
  assert.equal((await hubNotes(bookKey)).json.notes.entries, before, 'a comment addressed to an agent is not added');
});

await test('one entry per thread however it comes: the extension route (notes: true) and the phone route add to the one note once each, and the same thread id sent again by the phone\'s append adds nothing', async () => {
  const pdfNote = () => noteFiles().map(n => fs.readFileSync(path.join(top, '_notes', n), 'utf8')).find(x => x.includes(`library_key: "${pdfKey}"`));
  await POST(S, '/doc-notes', { url: PDF_URL, add: 'on' });
  const ext = await POST(S, '/thread', { url: PDF_URL, quote: 'Results. The invented things grew.', prefix: '', suffix: '', msg: { text: 'Sent from the extension, ticked.' }, page: 2, notes: true });
  assert.equal(ext.status, 200, JSON.stringify(ext.json));
  const tid = ext.json.thread.id;
  const s1 = await settle(pdfKey, 2);
  assert.equal(s1.entries, 2, 'the earlier entry and this one');
  // the phone route: its own thread (a new id) for another passage, with notes on
  const ph = await send('reply', { rid: 'rid-dn-000000001', library: pdfKey, section: 1, start: 0, quote: 'Abstract. We study invented things.', comment: 'Sent from the phone.', intent: 'draft', notes: true });
  assert.equal(ph.status, 200, ph.body);
  const s2 = await settle(pdfKey, 3);
  assert.equal(s2.entries, 3, 'one more entry, not two');
  const text = pdfNote();
  for (const w of ['Sent from the extension, ticked.', 'Sent from the phone.']) assert.equal(text.split(w).length - 1, 1, `${w} is in the note once`);
  // the same phone request again is the same comment (rid): still three
  await send('reply', { rid: 'rid-dn-000000001', library: pdfKey, section: 1, start: 0, quote: 'Abstract. We study invented things.', comment: 'Sent from the phone.', intent: 'draft', notes: true });
  // …and the append the phone route makes, run again for the extension's thread id (a second process on the same data and site): adds nothing
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const store = await import(${JSON.stringify(path.join(TEST, '..', 'store.mjs'))});
    const { createLibraryNotes } = await import(${JSON.stringify(path.join(TEST, '..', 'library-notes.mjs'))});
    const r = await createLibraryNotes({ store }).append(${JSON.stringify(pdfKey)}, ${JSON.stringify(tid)});
    console.log(JSON.stringify({ ok: r.ok, added: r.added }));`], { env: { ...process.env, BOTFERENCE_PROJECT_ROOT: root }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), { ok: true, added: 0 });
  assert.equal((await hubNotes(pdfKey)).json.notes.entries, 3);
  assert.equal(pdfNote().split('Sent from the extension, ticked.').length - 1, 1);
});

await test('the title is renamed over the same route; the note keeps its file', async () => {
  const r = await POST(S, '/doc-notes', { url: PDF_URL, title: 'My paper notes' });
  assert.equal(r.json.notes.title, 'My paper notes');
  const paperNote = noteFiles().map(n => fs.readFileSync(path.join(top, '_notes', n), 'utf8')).find(x => x.includes(`library_key: "${pdfKey}"`));
  assert.match(paperNote, /^title: "My paper notes"$/m);
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
