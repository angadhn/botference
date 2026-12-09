// library-publish.test.mjs — publishing the running note of a saved book or paper from the Library: the note's own module (library-notes.mjs release,
// plan, settle), and the real publish queue and runner (blyg-queue.mjs pressLibrary, blyg-run.mjs startLibrary) driving the fake command set in a
// throwaway git checkout on a branch named wip. Invented documents only; no network; the real scripts/blyg-publish is not used here (it was run, plan only, against a scratch
// clone of the site by hand: see the hand-off report).
//
//   node test/library-publish.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-libpub-'));
const store = await import('../store.mjs');
const N = await import('../library-notes.mjs');
const R = await import('../blyg-run.mjs');
const Q = await import('../blyg-queue.mjs');
const { validateHome } = await import('../blyg-home.mjs');
const { DEFAULT_TEMPLATE } = await import('../blyg-note.mjs');
const { FAKE, until, mine } = await import('./blyg-rig.mjs');

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env });
const DAY = '2026-12-08';

function rig({ confirm = 'never' } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-libsite-')));
  git(top, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(top, '_notes'));
  fs.writeFileSync(path.join(top, '_notes', 'old.md'), '---\ncreated: 2020-01-01\nreleased: "2020-01-01"\nblyg: true\nblyg_id: "00000000000000000000000000"\n---\nAn old post.\n');
  git(top, 'add', '-A'); git(top, 'commit', '-q', '-m', 'first');
  git(top, 'checkout', '-q', '-b', 'wip');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-libpub-out-'));
  const log = path.join(out, 'calls.jsonl'), ctl = path.join(out, 'control.json');
  fs.writeFileSync(ctl, '{}');
  const cmd = step => [process.execPath, FAKE, log, ctl, step, '{note}'];
  const cmdEdit = step => [process.execPath, FAKE, log, ctl, step, '{note}', '{changelog}'];
  const raw = { folder: path.join(top, '_notes'), filename: '${slug}.md', timezone: 'UTC', escape: 'liquid', confirm, template: DEFAULT_TEMPLATE,
    ...(confirm === 'never' ? { plan_guard: ['--only-note'] } : {}),
    commands: { prepare: cmd('prepare'), plan: cmd('plan'), apply: cmd('apply'), publish: cmd('publish'), plan_edit: cmdEdit('plan_edit'), apply_edit: cmdEdit('apply_edit'), publish_edit: cmdEdit('publish_edit'), discard: cmd('discard') } };
  const v = validateHome(raw);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return { top, out, raw, S: v.settings, ctl, calls, control: o => fs.writeFileSync(ctl, JSON.stringify(o)) };
}
// the pieces, wired as the companion wires them (server.mjs)
function boot(r) {
  let notes = null, q = null;
  const pages = new Map();
  const pub = R.createPublisher({ file: path.join(r.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: r.raw }), readPage: u => pages.get(u) || store.readPage(u), savePage: p => store.savePage(p),
    libraryNotes: () => notes, onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(r.out, 'queue.json'), publisher: pub, readPage: u => store.readPage(u), confirmNow: () => r.S.confirm, log: () => {}, broadcast: () => {}, fillCheckMs: 20 });
  notes = N.createLibraryNotes({ store, home: () => r.S, now: () => new Date(`${DAY}T12:00:00Z`), siteBusy: () => false,
    press: ({ key, label }) => q.pressLibrary({ library: { key, label } }), entry: id => q.view().entries.find(e => e.id === id) || null });
  return { pub, q, notes, entries: () => q.view().entries };
}
// a fresh document for each test (the sidecar is one file in the throwaway root, by record key)
let seq = 0;
const newBook = () => { const url = `bfp-book://isbn/97800000${String(++seq).padStart(5, '0')}`; store.upsertPage({ url, title: 'The Invented Lamp', kind: 'book', article_meta: { title: 'The Invented Lamp', author: 'A. Writer' } }); return url; };
const newPaper = () => { const url = `bfp-pdf://text/${String(++seq).padStart(2, '0').repeat(32)}`; store.upsertPage({ url, title: 'Invented Things', kind: 'pdf', article_meta: { title: 'Invented Things', author: 'B. Author' }, file_name: '2301.01234v2.pdf' }); return url; };
const keyOf = u => store.pageKey(u);
function comment(url, over = {}) {
  const p = store.readPage(url);
  const t = store.addThread(p, { quote: 'The lamp was lit at dusk.', prefix: '', suffix: '', text: 'My thought.', author: 'owner', ...over });
  const m = t.msgs[0]; m.provenance = 'owner-typed'; m.channel = 'hub-link';
  store.savePage(p);
  return t.id;
}
const read = (r, rel) => fs.readFileSync(path.join(r.top, rel), 'utf8');
const notesDir = r => fs.readdirSync(path.join(r.top, '_notes')).sort();
const live = (r, rel) => { git(r.top, 'add', '--', rel); git(r.top, 'commit', '-q', '-m', 'stage (what --prepare-note does)', '--', rel); };

test('the lists and the one phase field: WHERE has three choices, the phase never goes back, an old `add` is migrated once', () => {
  assert.deepEqual(N.WHERE, ['comment', 'notes', 'publish']);
  assert.deepEqual(N.PHASES, ['draft', 'published']);
  const rec = { phase: 'draft' };
  N.movePhase(rec, 'published');
  assert.throws(() => N.movePhase(rec, 'draft'), N.IllegalPhaseMove);
  assert.throws(() => N.movePhase({ phase: 'draft' }, 'nonsense'), N.IllegalPhaseMove);
  // the sidecar from before: add on / off / unasked
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-libmig-'));
  const k = i => String(i).repeat(40).slice(0, 40);
  fs.writeFileSync(path.join(dir, 'library-notes.json'), JSON.stringify({ [k(1)]: { file: '', title: 'a', add: 'on', entries: [], pending: [] }, [k(2)]: { file: '', title: 'b', add: 'off', entries: [], pending: [] }, [k(3)]: { file: '', title: 'c', add: 'unasked', entries: [], pending: [] } }));
  const n = N.createLibraryNotes({ store, dir, home: () => null });
  void n;
  const after = () => JSON.parse(fs.readFileSync(path.join(dir, 'library-notes.json'), 'utf8'));
  // (the migration happens on the first read: a status of a real page reads it)
  const r1 = rig(); const BOOK = newBook();
  const n2 = N.createLibraryNotes({ store, dir, home: () => r1.S });
  n2.status(keyOf(BOOK));
  const mig = after();
  assert.equal(mig[k(1)].where, 'notes'); assert.equal(mig[k(2)].where, 'comment'); assert.equal(mig[k(3)].where, undefined, 'unasked: not chosen');
  for (const v of Object.values(mig)) assert.equal('add' in v, false, 'the old field is gone, so it is migrated once');
});

test('FIRST PUBLISH: the whole note goes out as a new post; the draft is untouched until it is live, then taken away; no key, no stub, no link to the library', async () => {
  const BOOK = newBook();
  const r = rig(); const b = boot(r);
  const key = keyOf(BOOK);
  const t1 = comment(BOOK, { chapter_no: 3, section: 'The Lamp', text: 'First fragment.' });
  const t2 = comment(BOOK, { chapter_no: 4, section: 'The Wall', quote: 'The wall held the light.', text: 'Second fragment.' });
  // an earlier entry, saved to notes only (a draft)
  assert.equal((await b.notes.append(key, t1)).ok, true);
  const draft = b.notes.status(key);
  assert.equal(draft.phase, 'draft'); assert.equal(draft.entries, 1); assert.equal(draft.unpublished, 1);
  assert.match(read(r, `_notes/${draft.file}`), /^library_key: /m, 'a draft carries the key (the sidecar is the mapping)');
  r.control({ apply: 'hold' });
  const go = await b.notes.release(key, t2);
  assert.equal(go.ok, true, JSON.stringify(go));
  await until(() => b.entries().some(e => e.state === 'running'), 'running');
  // while it goes out: the draft is as it was, the new file is the one being published, and a second Publish waits
  assert.equal(b.notes.status(key).release, 'running');
  const more = comment(BOOK, { text: 'Third, during the publish.' });
  const wait = await b.notes.release(key, more);
  assert.equal(wait.ok, false); assert.equal(wait.code, 'release-open'); assert.equal(wait.kept, true);
  assert.equal(b.notes.status(key).pending, 1, 'saved, waiting as a draft entry to come');
  const files = notesDir(r);
  assert.equal(files.length, 3, `old, the draft, the new file: ${files}`);
  r.control({});
  await until(() => b.entries().every(e => e.state === 'published'), 'published', 20000);
  const s = b.notes.status(key);
  assert.equal(s.phase, 'published'); assert.equal(s.version, 1);
  assert.match(s.address, /^https:\/\/site\.example\.test\/b\//);
  const after = notesDir(r);
  assert.equal(after.length, 2, `the old draft is taken away once the post is live: ${after}`);
  const pub = after.find(f => f !== 'old.md');
  const text = read(r, `_notes/${pub}`);
  assert.match(text, /^blyg: true$/m);
  assert.match(text, new RegExp(`^released: "${DAY}"$`, 'm'));
  assert.doesNotMatch(text, /library_key|blyg_stub_of|In response|bfp-book|blyg_sources|hub|library/i);
  assert.match(text, /> The lamp was lit at dusk\.\n>\n> — A\. Writer, \*The Invented Lamp\*, ch\. 3, The Lamp\n\nFirst fragment\./);
  assert.match(text, /Second fragment\./);
  assert.match(text, /ch\. 4, The Wall/);
  assert.deepEqual(r.calls().map(c => c.step), ['prepare', 'plan', 'apply', 'publish']);
  assert.equal(git(r.top, 'status', '--porcelain', '--untracked-files=no'), '', 'nothing of the owner\'s left modified');
  b.q.stop();
});

test('SECOND PUBLISH: a new version of the same post (the edit commands), the same file and address; Save to notes stays a draft; an agent comment stays out', async () => {
  const PAPER = newPaper();
  const r = rig(); const b = boot(r);
  const key = keyOf(PAPER);
  const t1 = comment(PAPER, { page_number: 4, text: 'Paper fragment one.' });
  assert.equal((await b.notes.release(key, t1)).ok, true);
  await until(() => b.entries().every(e => e.state === 'published'), 'first', 20000);
  const first = b.notes.status(key);
  const text1 = read(r, `_notes/${first.file}`);
  assert.match(text1, /— B\. Author, \*Invented Things\*, p\. 4 · \[arXiv:2301\.01234\]\(https:\/\/arxiv\.org\/abs\/2301\.01234\)/);
  live(r, `_notes/${first.file}`);   // (what the site's --prepare-note does with the new file)
  // Save to notes: appended as a draft, nothing queued
  const t2 = comment(PAPER, { page_number: 9, text: 'A draft only.' });
  const before = b.entries().length;
  assert.equal((await b.notes.append(key, t2)).ok, true);
  assert.equal(b.entries().length, before, 'nothing was queued');
  let s = b.notes.status(key);
  assert.equal(s.phase, 'published'); assert.equal(s.unpublished, 1, 'one entry not yet published'); assert.equal(s.version, 1);
  assert.match(read(r, `_notes/${first.file}`), /A draft only\./);
  assert.equal(git(r.top, 'status', '--porcelain', '--untracked-files=no'), '');
  // an agent's comment: never in the note, never queued
  const p = store.readPage(PAPER);
  const ag = store.addThread(p, { quote: 'x y z', text: '@claude what is this', author: 'owner', page_number: 2 });
  ag.msgs[0].provenance = 'owner-typed'; store.savePage(p);
  const refused = await b.notes.release(key, ag.id);
  assert.equal(refused.ok, false); assert.equal(refused.code, 'not-added');
  assert.equal(b.entries().length, before);
  // Publish: the whole note, as a new version of the same post
  const t3 = comment(PAPER, { page_number: 12, text: 'Published later.' });
  const go = await b.notes.release(key, t3);
  assert.equal(go.ok, true, JSON.stringify(go));
  await until(() => b.entries().length === before + 1 && b.entries().every(e => e.state === 'published'), 'second', 20000);
  s = b.notes.status(key);
  assert.equal(s.version, 2); assert.equal(s.unpublished, 0);
  assert.equal(s.file, first.file, 'the same file');
  const text2 = read(r, `_notes/${s.file}`);
  assert.match(text2, /A draft only\./); assert.match(text2, /Published later\./);
  assert.equal(text2.match(/^blyg_id: .*$/m)[0], text1.match(/^blyg_id: .*$/m)[0], 'the same id, so the same address');
  assert.deepEqual(r.calls().map(c => c.step), ['prepare', 'plan', 'apply', 'publish', 'prepare', 'plan_edit', 'apply_edit', 'publish_edit']);
  const edit = r.calls().find(c => c.step === 'publish_edit');
  assert.equal(edit.argv[4], 'Added to the notes.', 'a program-written changelog line');
  b.q.stop();
});

test('HAND-EDITED since the last publish: the fragment is kept in the draft, nothing is queued, the refusal says so; what the owner published themselves is not an edit', async () => {
  const BOOK = newBook();
  const r = rig(); const b = boot(r);
  const key = keyOf(BOOK);
  assert.equal((await b.notes.release(key, comment(BOOK, { text: 'One.' }))).ok, true);
  await until(() => b.entries().every(e => e.state === 'published'), 'first', 20000);
  const f = b.notes.status(key).file;
  live(r, `_notes/${f}`);
  // the owner fixes a word by hand in Obsidian and commits it on wip
  fs.writeFileSync(path.join(r.top, '_notes', f), read(r, `_notes/${f}`).replace('One.', 'One, corrected by hand.'));
  git(r.top, 'commit', '-qam', 'owner edit');
  assert.equal(b.notes.status(key).publish.why, 'cannot-add-outside');
  const n = b.entries().length;
  const x = await b.notes.release(key, comment(BOOK, { text: 'Two.' }));
  assert.equal(x.ok, false); assert.equal(x.code, 'cannot-add-outside'); assert.equal(x.kept, true);
  assert.match(x.say, /edited by hand/);
  assert.equal(b.entries().length, n, 'nothing queued');
  assert.match(read(r, `_notes/${f}`), /One, corrected by hand\.[\s\S]*Two\./, 'both the hand edit and the fragment are there');
  assert.equal(b.notes.status(key).unpublished, 1);
  // Save to notes still works, and stays refused for Publish
  assert.equal((await b.notes.append(key, comment(BOOK, { text: 'Three.' }))).ok, true);
  assert.equal(b.notes.status(key).publish.why, 'cannot-add-outside');
  // the owner publishes their note themselves: main then has exactly what wip has, and the next Publish is allowed
  git(r.top, 'branch', '-f', 'main', 'wip');
  assert.equal(b.notes.status(key).publish.can, true);
  assert.equal((await b.notes.release(key, comment(BOOK, { text: 'Four.' }))).ok, true);
  await until(() => b.entries().length === n + 1 && b.entries().every(e => e.state === 'published'), 'second', 20000);
  assert.equal(b.notes.status(key).version, 2);
  b.q.stop();
});

test('A FAILED PUBLISH loses nothing: the draft (with the fragment) is as it was, the new file is taken away, the next Publish works', async () => {
  const BOOK = newBook();
  const r = rig(); const b = boot(r);
  const key = keyOf(BOOK);
  const t = comment(BOOK, { text: 'Kept whatever happens.' });
  r.control({ apply: 'fail' });
  const go = await b.notes.release(key, t);
  assert.equal(go.ok, true);
  await until(() => b.entries().some(e => e.state === 'failed'), 'failed', 20000);
  const s = b.notes.status(key);
  assert.equal(s.phase, 'draft'); assert.equal(s.release, undefined, 'the publish is over');
  assert.equal(s.entries, 1);
  assert.match(read(r, `_notes/${s.file}`), /Kept whatever happens\./);
  assert.equal(notesDir(r).length, 2, 'the draft and the old post: the new file is gone');
  assert.equal(git(r.top, 'status', '--porcelain', '--untracked-files=no'), '');
  r.control({});
  const again = await b.notes.release(key, comment(BOOK, { text: 'After the failure.' }));
  assert.equal(again.ok, true);
  await until(() => b.notes.status(key).phase === 'published', 'published', 20000);
  b.q.stop();
});

test('CANCELLED while waiting: the entry is gone, the record is as it was; a plan refused when its turn comes hands the comment back (cannot-add)', async () => {
  const BOOK = newBook();
  const r = rig(); const b = boot(r);
  const key = keyOf(BOOK);
  assert.equal((await b.notes.release(key, comment(BOOK, { text: 'Out first.' }))).ok, true);
  await until(() => b.entries().every(e => e.state === 'published'), 'first', 20000);
  live(r, `_notes/${b.notes.status(key).file}`);
  // a run of another kind holds the runner, so the Library entry waits behind it
  r.control({ apply: 'hold' });
  store.upsertPage({ url: 'https://news.example.test/x', title: 'X' });
  const px = store.readPage('https://news.example.test/x');
  const tx = store.addThread(px, { quote: 'A passage.', text: 'Other.', author: 'owner' });
  tx.msgs[0].provenance = 'owner-typed'; tx.msgs[0].channel = 'drawer'; store.savePage(px);
  const first = await b.q.press({ page: store.readPage(px.url), threadId: tx.id, scope: 'one', shown: 'never' });
  assert.equal(first.ok, true);
  const go = await b.notes.release(key, comment(BOOK, { text: 'Waiting.' }));
  assert.equal(go.ok, true);
  const e = b.entries().find(x => x.id === go.queued.id);
  assert.equal(e.state, 'queued'); assert.equal(e.source, 'library');
  // cancel it: the record is as before (no release), the fragment is in the note as a draft
  assert.equal(b.q.cancel({ entry: e.id }).ok, true);
  assert.equal(b.notes.status(key).release, undefined, 'a cancelled publish leaves no release behind');
  assert.equal(b.notes.status(key).unpublished, 1);
  // …and again, then the owner edits the note by hand before its turn: the plan is refused, the queue takes it out as cannot-add
  const go2 = await b.notes.release(key, comment(BOOK, { text: 'Again.' }));
  assert.equal(go2.ok, true);
  const f = b.notes.status(key).file;
  fs.writeFileSync(path.join(r.top, '_notes', f), read(r, `_notes/${f}`).replace('Out first.', 'Out first (hand).'));
  git(r.top, 'commit', '-qam', 'owner edit');
  r.control({});
  await until(() => { const x = b.entries().find(y => y.id === go2.queued.id); return x && x.state === 'cancelled'; }, 'cancelled', 20000);
  assert.equal(b.entries().find(y => y.id === go2.queued.id).cancelled_for, 'cannot-add');
  b.q.stop();
});

test('the queue: one waiting entry per note (a second press finds it), kept on disk with its own source', () => {
  const BOOK = newBook();
  assert.ok(Q.ENTRY_SOURCES.includes('library'));
  const r = rig(); const b = boot(r);
  const key = keyOf(BOOK);
  const one = b.q.pressLibrary({ library: { key, label: 'Notes on the lamp' } });
  const two = b.q.pressLibrary({ library: { key, label: 'Notes on the lamp' } });
  assert.equal(one.ok, true);
  assert.equal(one.queued.id, two.queued.id, 'a second press finds the entry still waiting');
  assert.equal(b.entries().length, 1, 'one entry for the note');
  const saved = JSON.parse(fs.readFileSync(path.join(r.out, 'queue.json'), 'utf8'));
  assert.equal(saved.entries[0].source, 'library'); assert.deepEqual(saved.entries[0].library, { key });
  b.q.stop();
});
