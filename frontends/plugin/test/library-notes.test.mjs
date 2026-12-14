// library-notes.test.mjs — the running note per saved book or paper (library-notes.mjs): its entries, its draft status, its staging.
//
//   node --test test/library-notes.test.mjs
//
// Invented documents only, in a throwaway root and a throwaway git checkout on a branch named wip; nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-notes-'));
const store = await import('../store.mjs');
const N = await import('../library-notes.mjs');
const { listPosts } = await import('../hub-posts.mjs');
const { DEFAULT_TEMPLATE } = await import('../blyg-note.mjs');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } });
function site() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-site-'));
  git(top, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(top, '_notes'));
  fs.writeFileSync(path.join(top, '_notes', 'old.md'), '---\ncreated: 2020-01-01\nreleased: "2020-01-01"\nblyg: true\nblyg_id: "00000000000000000000000000"\n---\nAn old post.\n');
  git(top, 'add', '-A'); git(top, 'commit', '-q', '-m', 'first');
  git(top, 'checkout', '-q', '-b', 'wip');
  return { top, folder: path.join(top, '_notes'), filename: '${slug}.md', template: DEFAULT_TEMPLATE, escape: 'liquid', timezone: 'UTC', drafts_url: '' };
}
let S = site();
const mk = (extra = {}) => N.createLibraryNotes({ store, home: () => S, now: () => new Date('2026-12-08T12:00:00Z'), ...extra });
const BOOK = 'bfp-book://isbn/9780000000011', PAPER = 'bfp-pdf://text/' + 'cd'.repeat(32), PAPER2 = 'bfp-pdf://text/' + 'ef'.repeat(32);
const book = store.upsertPage({ url: BOOK, title: 'An Invented Book', kind: 'book', article_meta: { title: 'An Invented Book', author: 'A. Writer' } });
const paper = store.upsertPage({ url: PAPER, title: 'An Invented Paper', kind: 'pdf', article_meta: { title: 'An Invented Paper', author: 'B. Author' } });
const paper2 = store.upsertPage({ url: PAPER2, title: 'Another Paper', kind: 'pdf', article_meta: { title: 'Another Paper', author: 'C. Author' }, file_name: '2301.01234v2.pdf' });
const keyOf = p => store.pageKey(p.url);
function comment(page, over) {
  const p = store.readPage(page.url);
  const t = store.addThread(p, { quote: 'The lamp was lit at dusk.', prefix: '', suffix: '', text: 'My thought.', author: 'owner', ...over });
  const m = t.msgs[0]; m.provenance = 'owner-typed'; m.channel = 'hub-link';
  store.savePage(p);
  return t.id;
}
const readNote = n => fs.readFileSync(path.join(S.folder, n.file), 'utf8');

test('a book entry: the quote, then author, title, chapter, then the words; a draft with no stub', async () => {
  const n = mk(), key = keyOf(book);
  assert.equal(n.status(key).exists, false);
  assert.equal(n.status(key).title, 'Notes on An Invented Book');
  const id = comment(book, { chapter_no: 3, section: 'The Lamp' });
  const r = await n.append(key, id);
  assert.equal(r.ok, true, JSON.stringify(r));
  const text = readNote(r);
  assert.match(text, /^---\n/);
  assert.match(text, /\ntitle: "Notes on An Invented Book"\n/);
  assert.match(text, new RegExp(`\\nlibrary_key: "${key}"\\n`));
  assert.match(text, /> The lamp was lit at dusk\.\n>\n> — A\. Writer, \*An Invented Book\*, The Lamp\n\nMy thought\./);
  assert.doesNotMatch(text, /blyg_stub_of|^released:|blyg_sources|bfp-book|In response/m);
  assert.match(text, /^blyg: true$/m);
});

test('a paper entry: the page, with the identifier link only when the record carries one', async () => {
  const n = mk();
  const a = await n.append(keyOf(paper), comment(paper, { page_number: 2 }));
  assert.equal(a.ok, true);
  const ta = readNote(a);
  assert.match(ta, /> — B\. Author, \*An Invented Paper\*, p\. 2\n/);
  assert.doesNotMatch(ta, /doi\.org|arxiv\.org/);
  const b = await n.append(keyOf(paper2), comment(paper2, { page_number: 5 }));
  assert.match(readNote(b), /> — C\. Author, \*Another Paper\*, p\. 5 · \[arXiv:2301\.01234\]\(https:\/\/arxiv\.org\/abs\/2301\.01234\)\n/);
  assert.doesNotMatch(readNote(b), /blyg_stub_of/);
  assert.equal(N.identifierOf({ article_meta: { title: '10.9999/not-a-field-for-it' }, title: 'arXiv 2301.01234' }), null);
  assert.deepEqual(N.identifierOf({ file_name: '2301.01234v2.pdf' }), { label: 'arXiv:2301.01234', url: 'https://arxiv.org/abs/2301.01234' });
  assert.equal(N.identifierOf({ file_name: 'report-2301.pdf' }), null);
});

test('idempotent: the same comment again adds nothing; a later one is added after it, in order', async () => {
  const n = mk(), key = keyOf(book);
  const before = readNote(n.status(key));
  const first = [...store.readPage(BOOK).threads][0].id;
  const again = await n.append(key, first);
  assert.equal(again.added, 0);
  assert.equal(readNote(n.status(key)), before);
  const id2 = comment(book, { quote: 'A moth came to the lamp and stayed.', text: 'Second thought.', chapter_no: 3, section: 'The Lamp' });
  const [x, y] = await Promise.all([n.append(key, id2), n.append(key, id2)]);
  assert.equal(x.added + y.added, 1, 'two at once: one wins, the other finds it done');
  const t = readNote(n.status(key));
  assert.equal(t.split('Second thought.').length - 1, 1);
  assert.ok(t.indexOf('My thought.') < t.indexOf('Second thought.'));
});

test('a title edit keeps appending to the same note and renames nothing', async () => {
  const n = mk(), key = keyOf(book);
  const file = n.status(key).file;
  const r = await n.setTitle(key, 'My running notes: Invented');
  assert.equal(r.ok, true);
  assert.equal(n.status(key).file, file);
  assert.match(readNote(n.status(key)), /\ntitle: "My running notes: Invented"\n/);
  const id = comment(book, { quote: 'The moth left at dawn.', text: 'Third thought.', chapter_no: 4, section: 'The Wall' });
  await n.append(key, id);
  assert.equal(n.status(key).file, file);
  assert.equal(fs.readdirSync(S.folder).filter(f => f !== 'old.md').filter(f => !/paper|another/i.test(f)).length, 1);
  assert.match(readNote(n.status(key)), /Third thought\./);
  assert.equal(git(S.top, 'status', '--porcelain'), '');
});

test('a /tk passage is carried as the site\'s generated box, with its blyg_generated entry', async () => {
  const n = mk(), key = keyOf(paper);
  const p = store.readPage(PAPER);
  const t = store.addThread(p, { quote: 'The lamp was lit at dusk.', text: 'Why?\n/tk explain the lamp\n', author: 'owner', page_number: 1 });
  const m = t.msgs[0]; m.provenance = 'owner-typed'; m.channel = 'hub-link';
  m.gaps = [{ id: 'g1', instruction: 'explain the lamp', mode: 'filled-by-agent', agent: 'claude', text: 'A lamp gives light.', model: 'claude-x', at: '2026-12-08T10:00:00Z' }];
  store.savePage(p);
  const r = await n.append(key, t.id);
  assert.equal(r.ok, true, JSON.stringify(r));
  const text = readNote(r);
  if (r.ok) { assert.match(text, /blyg_generated:/); assert.match(text, /A lamp gives light\./); assert.doesNotMatch(text, /\/tk/); }
  else assert.fail(JSON.stringify(r));
  assert.equal(git(S.top, 'status', '--porcelain'), '');
});

test('the draft is in no published surface; the checkout stays clean; the commit is on wip only', async () => {
  const n = mk(), key = keyOf(book);
  const text = readNote(n.status(key));
  assert.doesNotMatch(text, /^released:/m);
  const posts = listPosts({ top: S.top, folder: S.folder });
  assert.deepEqual(posts.posts.map(p => p.id || p.blyg_id), ['00000000000000000000000000']);
  assert.equal(git(S.top, 'status', '--porcelain'), '');
  assert.equal(git(S.top, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'wip');
  assert.match(git(S.top, 'log', '-1', '--format=%s'), /draft, not published/);
  assert.equal(git(S.top, 'log', 'main', '--format=%s').trim(), 'first');
});

test('refused, and kept for the next try: not on wip; uncommitted work of the owner\'s in the note; a publish holding the site', async () => {
  const key = keyOf(book);
  const n = mk();
  const id = comment(book, { quote: 'Nothing else moved in the house.', text: 'Held thought.', chapter_no: 5, section: 'The House' });
  fs.appendFileSync(path.join(S.folder, n.status(key).file), 'my own unsaved line\n');
  let r = await n.append(key, id);
  assert.equal(r.code, 'not-staged'); assert.match(r.say, /not committed yet/);
  git(S.top, 'checkout', '--', '.');
  git(S.top, 'checkout', '-q', 'main');
  r = await n.append(key, id);
  assert.equal(r.code, 'not-staged'); assert.match(r.say, /wip/);
  git(S.top, 'checkout', '-q', 'wip');
  const busy = mk({ siteBusy: () => true });
  r = await busy.append(key, id);
  assert.match(r.say, /busy/);
  assert.equal(n.status(key).pending, 1);
  r = await n.flush(key);
  assert.equal(r.ok, true);
  assert.match(readNote(n.status(key)), /Held thought\./);
  assert.equal(n.status(key).pending, 0);
  assert.equal(git(S.top, 'status', '--porcelain'), '');
});

test('a comment to an agent is not added; the choice is one named field; no site means the option is absent', async () => {
  const n = mk(), key = keyOf(paper2);
  const p = store.readPage(PAPER2);
  const t = store.addThread(p, { quote: 'x y z', text: '@claude what is this', author: 'owner', page_number: 1 });
  t.msgs[0].provenance = 'owner-typed'; store.savePage(p);
  const r = await n.append(key, t.id);
  assert.equal(r.ok, false);
  assert.equal(n.setWhere(key, 'maybe').code, 'bad-where');
  assert.equal(n.setWhere(key, 'unasked').code, 'bad-where');
  assert.equal(n.setAdd(key, 'maybe').code, 'bad-add', 'the old tick still answers, for an older Hub');
  assert.equal(n.status(key).where, 'notes', 'a note exists and nothing was chosen: notes');
  assert.equal(n.setWhere(key, 'comment').ok, true);
  assert.equal(n.status(key).where, 'comment');
  assert.equal(n.setAdd(key, 'on').ok, true);
  assert.equal(n.status(key).where, 'notes');
  assert.equal(mk({ home: () => null }).status(key).available, false);
  assert.equal(n.status('0'.repeat(40)).code, 'unknown');
  const fresh = mk();
  assert.equal(fresh.status(keyOf(book)).where, 'notes');
});

test('the drafts address: https only, never a local or private host; preview_url is not used', async () => {
  const H = await import('../blyg-home.mjs');
  for (const bad of ['http://drafts.example.test/{slug}', 'https://127.0.0.1:4000{permalink}', 'https://localhost/{slug}', 'https://192.168.1.4/{slug}', 'https://mac.local/{slug}', 'https://studio/{slug}', 'https://x.example.test/', 'https://u:p@x.example.test/{slug}'])
    assert.notEqual(H.draftsUrlProblem(bad), '', bad);
  assert.equal(H.draftsUrlProblem('https://drafts.example.test/{slug}'), '');
  assert.equal(H.draftsUrlFor('https://drafts.example.test{permalink}', { permalink: '/b/abc', slug: 'x', id: 'abc' }), 'https://drafts.example.test/b/abc');
  S = { ...S, preview_url: 'http://127.0.0.1:4000{permalink}', drafts_url: '' };
  assert.equal(mk().status(keyOf(book)).url, undefined, 'a loopback preview_url never becomes the link');
  S = { ...S, drafts_url: '' };
});

test('a note\'s preview link only with a configured address', () => {
  const key = keyOf(book);
  assert.equal(mk().status(key).url, undefined);
  S = { ...S, drafts_url: 'https://drafts.example.test/{slug}' };
  const st = mk().status(key);
  assert.match(st.url, /^https:\/\/drafts\.example\.test\//);
  assert.doesNotMatch(JSON.stringify(st), /bfp-/);
});

// ---- a failed or refused append is never silent: logged, kept waiting, retried when the reader asks and the site is free, said in words ----
const PAPER3 = 'bfp-pdf://text/' + '12'.repeat(32);
store.upsertPage({ url: PAPER3, title: 'A Third Paper', kind: 'pdf', article_meta: { title: 'A Third Paper', author: 'D. Author' } });
const key3 = store.pageKey(PAPER3);
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };

test('a busy site: the comment stays in pending (not lost), is said as waiting, and is added when the reader next asks and the site is free (no timer)', async () => {
  let busy = true;
  const n = mk({ siteBusy: () => busy });
  const id = comment({ url: PAPER3 }, { page_number: 3, text: 'A thought while the site was busy.' });
  const r = await n.append(key3, id);
  assert.deepEqual([r.ok, r.code], [false, 'not-staged']);
  assert.deepEqual([n.status(key3).pending, n.status(key3).entries], [1, 0], 'one comment is waiting');
  busy = false;
  n.status(key3);   // asking is what retries
  await waitFor(() => n.status(key3).entries === 1);
  assert.equal(n.status(key3).pending, 0);
  assert.match(readNote(n.status(key3)), /A thought while the site was busy\./);
});

test('a comment that is not the owner\'s own words is refused for good, but logged and counted, never dropped without a trace', async () => {
  const n = mk(), warned = [];
  const orig = console.warn; console.warn = (...a) => { warned.push(a.join(' ')); };
  try {
    const p = store.readPage(PAPER3);
    const t = store.addThread(p, { quote: 'The lamp was lit at dusk.', text: '@claude what is this?', author: 'owner', page_number: 1 });
    t.msgs[0].provenance = 'owner-typed'; t.msgs[0].channel = 'hub-link'; t.msgs[0].route = 'claude';
    store.savePage(p);
    const r = await n.append(key3, t.id);
    assert.equal(r.ok, false);
  } finally { console.warn = orig; }
  const s = n.status(key3);
  assert.equal(s.refused, 1); assert.match(s.refused_why, /not to an agent|did not address|not typed/);
  assert.equal(s.pending, 0);
  assert.ok(warned.some(w => /library-notes/.test(w) && /not added/.test(w)), 'logged');
});

test('flushAll tries every note\'s waiting comments (a publish run finishing calls it)', async () => {
  let busy = true;
  const n = mk({ siteBusy: () => busy });
  const id = comment({ url: PAPER3 }, { page_number: 4, text: 'Another while busy.' });
  await n.append(key3, id);
  assert.equal(n.status(key3).pending, 1);
  busy = false;
  await n.flushAll();
  assert.equal(n.status(key3).pending, 0);
  assert.match(readNote(n.status(key3)), /Another while busy\./);
});

test('the citation of a book names the chapter by its own number, never by its place in the file', () => {
  // a chapter whose title starts with its number: that number, and the title without it (chapter_no is only where the file sits in the EPUB)
  assert.equal(N.citationOf(book, { chapter_no: 13, section: '4. The kinetics of an intelligence explosion' }), '— A. Writer, *An Invented Book*, ch. 4, The kinetics of an intelligence explosion');
  assert.equal(N.citationOf(book, { chapter_no: 2, section: 'Chapter 7: The Wall' }), '— A. Writer, *An Invented Book*, ch. 7, The Wall');
  assert.equal(N.citationOf(book, { section: '12) Dusk' }), '— A. Writer, *An Invented Book*, ch. 12, Dusk');
  // no number of its own: the title alone, whatever the file position
  assert.equal(N.citationOf(book, { chapter_no: 13, section: 'Preface' }), '— A. Writer, *An Invented Book*, Preface');
  assert.equal(N.citationOf(book, { chapter_no: 13, section: '1984: A Year' }), '— A. Writer, *An Invented Book*, 1984: A Year');
  assert.equal(N.citationOf(book, { chapter_no: 13, section: '10.1 A subsection' }), '— A. Writer, *An Invented Book*, 10.1 A subsection');
  assert.equal(N.citationOf(book, { chapter_no: 13, section: '' }), '— A. Writer, *An Invented Book*');
  assert.deepEqual(N.chapterOf('0. Zero'), { n: 0, title: '0. Zero' });
  // a paper is cited by its page as before
  assert.match(N.citationOf(paper, { page: 2, chapter_no: 9 }), /p\. 2$/);
});

test('an entry already in a note is not rewritten when the citation rule changes', async () => {
  const n = mk(), key = keyOf(book);
  const id = comment(book, { quote: 'Old entry quote here.', text: 'Old words.', chapter_no: 13, section: '4. The kinetics of an intelligence explosion' });
  const r = await n.append(key, id);
  assert.equal(r.ok, true);
  const f = path.join(S.folder, r.file);
  const was = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, was.replace('ch. 4, The kinetics', 'ch. 13, 4. The kinetics')); // as an older entry stands
  git(S.top, 'commit', '-q', '-am', 'owner edit');
  const id2 = comment(book, { quote: 'New entry quote here.', text: 'New words.', chapter_no: 13, section: '4. The kinetics of an intelligence explosion' });
  await n.append(key, id2);
  const text = fs.readFileSync(f, 'utf8');
  assert.match(text, /Old entry quote here\.\n>\n> — A\. Writer, \*An Invented Book\*, ch\. 13, 4\. The kinetics/);
  assert.match(text, /New entry quote here\.\n>\n> — A\. Writer, \*An Invented Book\*, ch\. 4, The kinetics/);
});

test('slugFor: the name of the running note, reserved before the note exists, taken by the note when it is made, never a name a figure folder holds', async () => {
  const n = mk();
  const doc = store.upsertPage({ url: 'bfp-book://isbn/9780000000077', title: 'Slug Book', kind: 'book', article_meta: { title: 'Slug Book', author: 'S. Writer' } });
  const k = keyOf(doc);
  assert.equal(n.slugFor('0'.repeat(40)), '');
  const held = new Set(['notes-on-slug-book']);
  assert.equal(n.slugFor(k, { also: x => held.has(x) }), 'notes-on-slug-book-2', 'a name something else holds is not chosen');
  assert.equal(n.slugFor(k), 'notes-on-slug-book-2', 'kept: the same name every time');
  const id = comment(doc, { quote: 'Some words here.', text: 'Words.', chapter_no: 1, section: 'One' });
  const r = await n.append(k, id);
  assert.equal(r.file, 'notes-on-slug-book-2.md', 'the note takes the reserved name');
  assert.equal(n.slugFor(k), 'notes-on-slug-book-2');
});

test('the owner\'s rename of a document names its default note; clearing it goes back to the document\'s own title', () => {
  const url = 'bfp-pdf://text/' + '7a'.repeat(32);
  store.upsertPage({ url, title: 'two words', kind: 'pdf', article_meta: { title: 'two words' } });
  const n = mk(), key = store.pageKey(url);
  assert.equal(n.status(key).title, 'Notes on two words');
  store.renamePage(url, '  A Proper Name ');
  assert.equal(n.status(key).title, 'Notes on A Proper Name');
  store.renamePage(url, '');
  assert.equal(n.status(key).title, 'Notes on two words');
});
