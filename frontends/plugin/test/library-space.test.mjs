// library-space.test.mjs — "free up space" (library-space.mjs, store.mjs HOLDINGS, library-space-cli.mjs): trim MOVES, never deletes; the record is never
// touched; restore brings back identical files; rollback on a failed rename; purge only what is old and only when asked.
//
//   node --test test/library-space.test.mjs
//
// Synthetic documents only, in a throwaway root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-space-'));
const store = await import('../store.mjs');
const { createLibrary } = await import('../hub-library.mjs');
const { createLibrarySpace, RETENTION_DAYS } = await import('../library-space.mjs');
const chat = await import('../chat.mjs');

const PAPER = `bfp-pdf://text/${'ab'.repeat(32)}`, BOOK = 'bfp-book://isbn/9780000000044';
const pk = store.pageKey(PAPER), bk = store.pageKey(BOOK);
const pageFile = key => path.join(store.DIR, 'pages', `${key}.json`);
const snaps = path.join(store.DIR, 'snapshots');
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(300)]);

function seed() {
  store.upsertPage({ url: PAPER, title: 'An Invented Paper', kind: 'pdf', file_name: '2301.01234v2.pdf', article_meta: { author: 'B. Author' } });
  store.setPaperIds(PAPER, { arxiv_id: '2301.01234', doi: '10.1234/invented' });
  store.saveSnapshot(PAPER, '<section><h2>Page 1</h2><p>Words of page one.</p></section>', 'sig-1');
  store.savePageImage(PAPER, 1, png, 'png'); store.savePageImage(PAPER, 2, Buffer.concat([png, Buffer.from('2')]), 'png');
  fs.mkdirSync(path.join(snaps, `${pk}-src`), { recursive: true }); fs.writeFileSync(path.join(snaps, `${pk}-src`, 'main.tex'), '\\documentclass{article}');
  store.upsertPage({ url: BOOK, title: 'An Invented Book', kind: 'book', article_meta: { title: 'An Invented Book', author: 'A. Writer' } });
  store.saveSnapshot(BOOK, '<section><h2>Section 1: One</h2><p>Words.</p></section>');
  store.saveBookFigure(BOOK, png);
  for (const [url, extra] of [[PAPER, { page_number: 1 }], [BOOK, { chapter_no: 1, section: 'One' }]]) {
    const p = store.readPage(url);
    const t = store.addThread(p, { quote: 'Words of page one', prefix: 'a ', suffix: ' b', text: 'My question', author: 'owner', ...extra });
    t.msgs.push({ author: 'claude', text: 'An answer.', ts: new Date().toISOString() });
    store.savePage(p);
  }
}
seed();
let shelf = 'not-reading';
const lib = createLibrary({ store });
const clock = { t: Date.parse('2026-12-08T12:00:00Z') };
const mk = (extra = {}) => createLibrarySpace({ store, shelfOf: () => shelf, kindOk: k => lib.has(k), now: () => new Date(clock.t), ...extra });
const treeHash = () => {
  const out = {};
  const walk = (d, rel) => { for (const n of fs.readdirSync(d).sort()) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p, `${rel}${n}/`); else out[`${rel}${n}`] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } };
  walk(snaps, ''); return out;
};
const heavy = key => Object.keys(treeHash()).filter(n => n.startsWith(key));

test('the plan is read only and says what would move and the bytes; a trim moves it, keeps the record byte for byte, sets the holding and the index row', () => {
  const sp = mk();
  const before = fs.readFileSync(pageFile(pk));
  const idxBefore = store.readIndex()[pk];
  const files = heavy(pk);
  assert.equal(files.length, 5, files.join());
  const p = sp.plan(pk);
  assert.equal(p.ok, true); assert.ok(p.bytes > 500);
  assert.deepEqual(p.units.map(u => u.name.slice(40)).sort(), ['-p1.png', '-p2.png', '-src', '.html', '.sig']);
  assert.deepEqual(heavy(pk), files, 'a plan moves nothing');
  const r = sp.trim(pk);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(heavy(pk), [], 'every heavy file left snapshots/');
  assert.deepEqual(fs.readFileSync(pageFile(pk)), before, 'the record is byte for byte as it was: every thread, quote, anchor, id');
  assert.equal(store.holdingOf(pk), 'trimmed');
  const idx = store.readIndex()[pk];
  assert.equal(idx.trimmed, true);
  assert.equal(idx.updated_at, idxBefore.updated_at, 'recency untouched');
  assert.equal(idx.arxiv_id, '2301.01234');
  const trash = path.join(store.DIR, 'trash', pk);
  const [stamp] = fs.readdirSync(trash);
  assert.equal(fs.statSync(path.join(store.DIR, 'trash')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(trash, stamp)).mode & 0o777, 0o700);
  const man = JSON.parse(fs.readFileSync(path.join(trash, stamp, 'manifest.json'), 'utf8'));
  assert.equal(man.key, pk); assert.equal(man.bytes, p.bytes); assert.ok(man.files.every(f => f.sha256 && f.bytes >= 0));
  assert.equal(sp.trim(pk).code, 'already-trimmed');
  assert.equal(fs.existsSync(path.join(store.DIR, 'pages', `${bk}.json`)), true);
  assert.deepEqual(heavy(bk).length > 0, true, 'another document is untouched');
});

test('restore brings back identical files (hash compared), leaves the record as it was, holding full, and empties its trash entry', () => {
  const sp = mk();
  const sp2 = mk();
  const before = fs.readFileSync(pageFile(pk));
  const r = sp2.restore(pk);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(store.holdingOf(pk), 'full');
  assert.equal(store.readIndex()[pk].trimmed, undefined);
  assert.deepEqual(fs.readFileSync(pageFile(pk)), before);
  assert.equal(fs.readFileSync(path.join(snaps, `${pk}-src`, 'main.tex'), 'utf8'), '\\documentclass{article}');
  assert.equal(fs.readFileSync(store.snapshotSigFile(pk), 'utf8'), 'sig-1');
  assert.equal(fs.existsSync(path.join(store.DIR, 'trash', pk)), false);
  assert.equal(sp.restore(pk).code, 'not-trimmed');
  // …and a second trim/restore round gives the same tree
  const h = treeHash();
  assert.equal(sp.trim(pk).ok, true); assert.equal(sp.restore(pk).ok, true);
  assert.deepEqual(treeHash(), h);
});

test('refused: off the Not reading shelf, a bad key, an unknown document, nothing saved; the file system is not touched', () => {
  const sp = mk();
  const h = treeHash();
  shelf = 'reading';
  for (const op of ['plan', 'trim']) { const r = sp[op](pk); assert.equal(r.code, 'not-on-shelf', op); assert.match(r.say, /Not reading shelf/); }
  shelf = 'not-reading';
  assert.equal(sp.trim('nope').code, 'bad-key');
  assert.equal(sp.trim('0'.repeat(40)).code, 'unknown');
  assert.deepEqual(treeHash(), h);
  assert.equal(store.holdingOf(pk), 'full');
  // the one function that moves the holding refuses what is not a move
  assert.equal(store.setHolding(pk, 'full').ok, false);
  assert.equal(store.setHolding(pk, 'gone').ok, false);
  assert.equal(store.setHolding('xyz', 'trimmed').ok, false);
});

test('a rename that fails part-way puts everything back: nothing lost, holding full, no half-made trash', () => {
  const h = treeHash(), rec = fs.readFileSync(pageFile(pk));
  for (const failAt of [1, 3, 5]) {
    let calls = 0;
    const sp = mk({ rename: (a, b) => { calls += 1; if (calls === failAt) throw new Error('disk said no'); fs.renameSync(a, b); } });
    const r = sp.trim(pk);
    assert.equal(r.code, 'failed', `fail at ${failAt}`); assert.match(r.say, /Nothing was removed/);
    assert.deepEqual(treeHash(), h, `tree intact after failing at ${failAt}`);
    assert.equal(store.holdingOf(pk), 'full');
    assert.equal(fs.existsSync(path.join(store.DIR, 'trash', pk)), false, 'no trash left behind');
    assert.deepEqual(fs.readFileSync(pageFile(pk)), rec);
  }
  // a restore that fails part-way: back in the trash, still trimmed
  const sp0 = mk(); assert.equal(sp0.trim(pk).ok, true);
  const trashed = JSON.stringify(fs.readdirSync(path.join(store.DIR, 'trash', pk)));
  let calls = 0;
  const bad = mk({ rename: (a, b) => { calls += 1; if (calls === 3) throw new Error('nope'); fs.renameSync(a, b); } });
  assert.equal(bad.restore(pk).code, 'failed');
  assert.equal(store.holdingOf(pk), 'trimmed'); assert.deepEqual(heavy(pk), []);
  assert.equal(JSON.stringify(fs.readdirSync(path.join(store.DIR, 'trash', pk))), trashed);
  assert.equal(sp0.restore(pk).ok, true);
});

test('a restore refuses to write over text that came back by opening the document again', () => {
  const sp = mk();
  assert.equal(sp.trim(pk).ok, true);
  store.saveSnapshot(PAPER, '<section><h2>Page 1</h2><p>Fresh.</p></section>');
  const r = sp.restore(pk);
  assert.equal(r.code, 'in-the-way'); assert.match(r.say, /opened again/);
  assert.match(fs.readFileSync(store.snapshotFile(pk), 'utf8'), /Fresh/);
  // (the server's save-on-open path moves the holding back; here, do it as it does)
  assert.equal(store.setHolding(pk, 'full').ok, true);
  fs.rmSync(path.join(store.DIR, 'trash'), { recursive: true });
});

test('purge: only trash older than the retention, only when asked; a dry run lists and deletes nothing', () => {
  const sp = mk();
  assert.equal(sp.trim(pk).ok, true);
  clock.t += 10 * 86_400_000;
  assert.equal(sp.trim(bk).ok, true);       // newer
  assert.equal(RETENTION_DAYS, 30);
  clock.t += 25 * 86_400_000;               // pk's entry is now 35 days old, bk's 25
  const list = sp.trashList();
  assert.deepEqual(list.map(e => [e.key === pk ? 'paper' : 'book', e.old]), [['paper', true], ['book', false]]);
  const dry = sp.purge({ dry: true });
  assert.equal(dry.entries.length, 1); assert.equal(dry.entries[0].key, pk); assert.ok(dry.bytes > 0);
  assert.equal(sp.trashList().length, 2, 'a dry run deleted nothing');
  assert.equal(sp.purge().dry, true, 'dry is the default: deleting must be asked for');
  assert.equal(sp.trashList().length, 2);
  const done = sp.purge({ dry: false });
  assert.deepEqual([done.removed, done.bytes > 0], [1, true]);
  assert.deepEqual(sp.trashList().map(e => e.key), [bk], 'the newer entry is kept');
  assert.equal(sp.restore(pk).code, 'no-trash', 'the purged one cannot be restored; opening the paper again brings its text back');
  assert.equal(store.holdingOf(pk), 'trimmed');
  assert.equal(sp.restore(bk).ok, true);
  assert.equal(store.setHolding(pk, 'full').ok, true);
  // nothing is purged by startup or by a timer: creating the module again does nothing
  assert.deepEqual(mk().trashList(), []);
});

function resaveHeavy() {   // what opening the paper again does: the text, the pictures, the source come back
  store.saveSnapshot(PAPER, '<section><h2>Page 1</h2><p>Words of page one.</p></section>', 'sig-1');
  store.savePageImage(PAPER, 1, png, 'png'); store.savePageImage(PAPER, 2, Buffer.concat([png, Buffer.from('2')]), 'png');
  fs.mkdirSync(path.join(snaps, `${pk}-src`), { recursive: true }); fs.writeFileSync(path.join(snaps, `${pk}-src`, 'main.tex'), '\\documentclass{article}');
}
test('threads of a trimmed document are listed from the record by page or chapter, with their quotes; the list rows say trimmed and carry the freeable bytes only for the Not reading shelf', () => {
  resaveHeavy();
  const sp = mk();
  assert.equal(sp.trim(pk).ok, true);
  const l = createLibrary({ store, sizes: keys => sp.freeableFor(keys) });
  const d = l.doc(pk);
  assert.equal(d.holding, 'trimmed'); assert.equal(d.has_text, false);
  assert.deepEqual(d.kept.map(k => [k.label, k.quote, k.msgs.length, k.anchored]), [['p. 1', 'Words of page one', 2, false]]);
  assert.equal(l.doc(bk).holding, 'full');
  assert.equal(l.doc(bk).kept, undefined);
  assert.equal(l.list().books.find(b => b.key === pk).holding, 'trimmed');
  assert.equal(sp.restore(pk).ok, true);
  const rows = createLibrary({ store, sizes: keys => sp.freeableFor(keys), dir: store.DIR });
  assert.equal(rows.list({ shelf: 'reading' }).books.every(b => b.freeable === undefined), true, 'only the Not reading shelf is sized');
});

test('an agent can tell: the index row says trimmed, and the shelf block says in one clause that the text is not here', async () => {
  const sp = mk();
  assert.equal(sp.trim(pk).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(store.DIR, 'index.json'), 'utf8'))[pk].trimmed, true);
  const block = chat.shelfBlock(store.DIR);
  assert.match(block, /trimmed:true/); assert.match(block, /not here now/);
  assert.ok(block.length < 2400, `the block stays short (${block.length})`);
  assert.equal(sp.restore(pk).ok, true);
});

test('the CLI: --dir is required; holding only lists; trim and restore work on the copy named; nothing outside it is touched', async () => {
  const live = store.DIR;
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-space-copy-'));
  fs.cpSync(live, copy, { recursive: true });
  // the copy's shelves file puts the paper on Not reading (as the Hub would)
  fs.writeFileSync(path.join(copy, 'library-shelves.json'), JSON.stringify({ [pk]: 'not-reading' }));
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'library-space-cli.mjs');
  const run = (...a) => { try { return { code: 0, out: execFileSync(process.execPath, [cli, ...a], { encoding: 'utf8', env: { ...process.env, BOTFERENCE_PLUGIN_DIR: '' } }) }; } catch (e) { return { code: e.status, out: String(e.stdout) }; } };
  assert.equal(run('holding', '--dry', pk).code, 2, 'no --dir, no run');
  const liveTree = treeHash();
  const dry = run('--dir', copy, 'holding', '--dry', pk);
  assert.equal(dry.code, 0, dry.out); assert.match(dry.out, /would move\s+[0-9a-f]{40}\.html/); assert.match(dry.out, /KEPT: the record with every comment/);
  const trashed = () => (fs.existsSync(path.join(copy, 'trash')) ? fs.readdirSync(path.join(copy, 'trash')).length : 0);
  assert.equal(trashed(), 0, '--dry moved nothing');
  assert.equal(run('--dir', copy, 'holding', pk).code, 0); assert.equal(trashed(), 0, 'holding only ever lists');
  const refused = run('--dir', copy, 'trim', bk);
  assert.equal(refused.code, 1); assert.match(refused.out, /Not reading shelf/);
  const t = run('--dir', copy, 'trim', pk);
  assert.equal(t.code, 0, t.out); assert.match(t.out, /trimmed: /);
  assert.equal(fs.readdirSync(path.join(copy, 'snapshots')).some(n => n.startsWith(pk)), false);
  assert.match(run('--dir', copy, 'trash').out, /kept/);
  assert.match(run('--dir', copy, 'purge', '--dry').out, /0 entries/);
  const r = run('--dir', copy, 'restore', pk);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /holding full/);
  assert.deepEqual(treeHash(), liveTree, 'the live folder was never touched');
  fs.rmSync(copy, { recursive: true });
});

test('opening a trimmed paper again (the real /snapshot and page-picture routes): threads and ids intact, holding full, files back', async t => {
  const { createHarness, GET, POST } = await import('./harness.mjs');
  const { execFileSync: run } = await import('node:child_process');
  const here = path.dirname(new URL(import.meta.url).pathname);
  const h = createHarness({ server: path.join(here, '..', 'server.mjs'), tag: 'space', waitMs: 8000 });
  const root = h.tmp('root');
  const data = path.join(root, '.botference', 'plugin');
  fs.mkdirSync(data, { recursive: true });
  const srv = await h.startServer({ root, args: ['--no-agents'] });
  t.after(() => h.cleanup());
  const U = `bfp-pdf://text/${'cd'.repeat(32)}`, key = crypto.createHash('sha1').update(U).digest('hex');
  const html = '<section><h2>Page 1</h2><p>Some invented words here.</p></section>';
  await POST(srv.base, '/page', { url: U, title: 'Another Invented Paper', kind: 'pdf', file_name: 'x.pdf' });
  await POST(srv.base, '/snapshot', { url: U, html, sig: 's1', pages: 1, meta: 'Another | arXiv:2501.00001v1' });
  const img = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('pic')]);
  await POST(srv.base, '/page-image', { url: U, page: 1, data: img.toString('base64') });
  const pg = store0 => JSON.parse(fs.readFileSync(path.join(data, 'pages', `${key}.json`), 'utf8'));
  // a thread, written the way the server does (a record on disk)
  const rec = pg(); rec.threads = [{ id: 't1', quote: 'invented words', prefix: 'Some ', suffix: ' here', status: 'open', msgs: [{ author: 'owner', text: 'Why?', ts: new Date().toISOString() }] }];
  fs.writeFileSync(path.join(data, 'pages', `${key}.json`), JSON.stringify(rec));
  fs.writeFileSync(path.join(data, 'library-shelves.json'), JSON.stringify({ [key]: 'not-reading' }));
  const cli = path.join(here, '..', 'library-space-cli.mjs');
  const out = run(process.execPath, [cli, '--dir', data, 'trim', key], { encoding: 'utf8' });
  assert.match(out, /trimmed: /);
  assert.equal(fs.existsSync(path.join(data, 'snapshots', `${key}.html`)), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'index.json'), 'utf8'))[key].trimmed, true);
  const beforeThreads = JSON.stringify(pg().threads), ids = [pg().arxiv_id, pg().file_name];
  // the extension opens it again: the receipt is gone, so it sends
  const p0 = (await GET(srv.base, '/page?url=' + encodeURIComponent(U))).json;
  assert.equal(p0.snapshot, undefined, 'no receipt, so the extension sends the text again');
  const s = await POST(srv.base, '/snapshot', { url: U, html, sig: 's1', pages: 1, meta: 'Another | arXiv:2501.00001v1' });
  assert.equal(s.json.stored, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'index.json'), 'utf8'))[key].trimmed, undefined, 'holding is full as soon as the text is back');
  await POST(srv.base, '/page-image', { url: U, page: 1, data: img.toString('base64') });
  assert.equal(JSON.stringify(pg().threads), beforeThreads, 'threads are exactly as they were');
  assert.deepEqual([pg().arxiv_id, pg().file_name], ids);
  assert.ok(fs.existsSync(path.join(data, 'snapshots', `${key}-p1.png`)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'library-holdings.json'), 'utf8'))[key], undefined);
});
