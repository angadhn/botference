// library-note.test.mjs — `botference library-note` (library-note.mjs, library-note-cli.mjs): find, add (placed, tolerant, unplaced, duplicate, ambiguous), add-book
// for a book held on paper only (notes by page or chapter, no quote needed), list in reading order, the Hub's edit of the owner's first message, and that a note
// is an ordinary thread the Library reads. Invented books only; no model is called and nothing reads a picture.
//
//   node --test test/library-note.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-libnote-'));
const store = await import('../store.mjs');
const { createLibrary } = await import('../hub-library.mjs');
const { createLibraryNote, NOTE_FORMS } = await import('../library-note.mjs');
const { main, parseArgs } = await import('../library-note-cli.mjs');
const { citationOf } = await import('../library-notes.mjs');
const R = createRequire(import.meta.url);
const Anchor = R('../extension/anchor.js');
const Adapters = R('../extension/adapters.js');

const URL_A = 'bfp-book://isbn/9780000000002', URL_B = 'bfp-book://isbn/9780000000019', URL_C = 'bfp-book://isbn/9780000000026';
const CHAPTERS = [
  { index: 0, title: 'Chapter 1: The Lamp', lines: ['The keeper of the lighthouse counted every step of the spiral stair each evening before he lit the lamp.', 'A moth came to the lamp and stayed until morning.', 'Nobody on the quay said anything about it that year.'] },
  { index: 1, title: 'Chapter 2: The Tide', lines: ['The harbour fishermen never trusted the ﬁrst tide of autumn because it brought in the cold-', 'water herring and nothing else.', 'The wall was cold & the lamp was out.', 'Nobody on the quay said anything about it that year.'] },
  { index: 2, title: 'Chapter 3: The Wall', lines: ['She said, "The sea keeps its own accounts", and nobody on the quay argued with her about the matter.', 'The tide came in and the tide went out.', 'The tide came in and the tide went out.'] }
];
const mk = (url, title, author, chapters) => {
  const rec = store.upsertPage({ url, title, kind: 'book', article_meta: { title, author } });
  if (chapters) store.saveSnapshot(rec.url, Adapters.bookSnapshotHtml(chapters));
  return store.pageKey(url);
};
const keyA = mk(URL_A, 'The Invented Lighthouse', 'A. Writer', CHAPTERS);
const keyB = mk(URL_B, 'Another Invented Lighthouse', 'B. Maker', CHAPTERS);
const keyDup1 = mk('bfp-book://isbn/9780000000033', 'Twin Title', 'C. One', CHAPTERS);
const keyDup2 = mk('bfp-book://isbn/9780000000040', 'Twin Title', 'D. Two', CHAPTERS);
const keyAway = mk(URL_C, 'Put Away Lighthouse', 'E. Gone', CHAPTERS);
const library = createLibrary({ store });
library.setShelf(keyAway, 'put-away');
const notes = createLibraryNote({ store, library, author: () => 'the owner', hubOrigin: () => 'https://hub.example.test' });
const threadsOf = key => store.readPageByKey(key).threads.filter(t => !t.deleted);

test('the forms a note can take are one list', () => { assert.deepEqual(NOTE_FORMS, ['placed', 'unplaced', 'placeless']); });

test('find: every word, in the title or the author, case and accents aside; put-away items are left out; what is held is said', () => {
  const r = notes.find('invented LIGHTHOUSE');
  assert.deepEqual(r.map(b => b.title).sort(), ['Another Invented Lighthouse', 'The Invented Lighthouse']);
  assert.deepEqual([r[0].held, r[0].kind], ['text', 'book']);
  assert.deepEqual(notes.find('writer lamp'), []);
  assert.equal(notes.find('writer').length, 1);
  assert.deepEqual(notes.find('put away'), [], 'put-away is not offered');
  assert.deepEqual(notes.find('   '), []);
});

test('add: a passage as written is placed in the text, the quote kept is the BOOK\'S text, as an ordinary thread authored as the owner, and the answer says where and gives the Hub address', () => {
  const r = notes.add({ book: 'the invented lighthouse', quote: 'A moth came to the lamp and stayed until morning.', note: 'Why the moth?', page: 12 });
  assert.equal(r.ok, true); assert.equal(r.form, 'placed');
  assert.match(r.say, /in the text, Chapter 1: The Lamp/);
  assert.equal(r.address, `https://hub.example.test/blyg/hub?view=book&id=${keyA}&t=${r.id}`);
  const t = threadsOf(keyA).find(x => x.id === r.id);
  assert.deepEqual([t.quote, t.printed_page, t.via, t.msgs[0].text, t.msgs[0].author, t.msgs[0].provenance, t.msgs[0].channel],
    ['A moth came to the lamp and stayed until morning.', 12, 'hub-link', 'Why the moth?', 'the owner', 'owner-typed', 'hub-link']);
  assert.equal(t.mark, undefined, 'no mark field: the store\'s own highlight');
  // the extension finds it again by its own matching
  const raw = CHAPTERS.map(c => c.lines.join('\n')).join('\n');
  assert.equal(Anchor.locate(raw, { quote: t.quote, prefix: t.prefix, suffix: t.suffix, ordinal: t.ordinal, occurrences: t.occurrences }).ok, true);
  // and the Library reader draws it as an anchored comment of that chapter
  const d = library.doc(keyA);
  assert.deepEqual(d.sections.filter(s => s.open).map(s => s.title), ['Chapter 1: The Lamp']);
  assert.equal(library.section(keyA, d.sections[0].n).threads.find(x => x.id === r.id).anchored, true);
});

test('add: tolerant of a line-break hyphen, a ligature, straight and curly quotes, and a small misreading (the longest reliable run), and says which was done', () => {
  const a = notes.add({ book: keyA, quote: 'never trusted the first tide of autumn because it brought in the cold water herring', note: 'hyphen and ligature' });
  assert.equal(a.form, 'placed'); assert.match(a.say, /ignoring line-break hyphens, ligatures and quote marks/);
  assert.match(threadsOf(keyA).find(x => x.id === a.id).quote, /ﬁrst tide of autumn/, 'the saved words are the book\'s, with its ligature');
  const q = notes.add({ book: keyA, quote: 'She said, “The sea keeps its own accounts”, and nobody on the quay argued', note: 'quotes' });
  assert.equal(q.form, 'placed');
  const m = notes.add({ book: keyA, quote: 'The keeper of the lighthouse counted every step of the spiral stare each evening before he lit the lamp.', note: 'misread' });
  assert.equal(m.form, 'placed'); assert.match(m.say, /longest reliable run of its words/);
  const saved = threadsOf(keyA).find(x => x.id === m.id).quote;
  assert.ok(!saved.includes('stare'), 'the misread word is not kept'); assert.ok(CHAPTERS[0].lines[0].includes(saved));
});

test('add: a passage that is not in the text, or in it twice, is kept UNPLACED with its quote and page, and says so', () => {
  const nf = notes.add({ book: keyA, quote: 'This sentence is not anywhere in the book at all.', note: 'lost', page: 99 });
  assert.equal(nf.form, 'unplaced'); assert.match(nf.say, /NOT placed/);
  const t = threadsOf(keyA).find(x => x.id === nf.id);
  assert.deepEqual([t.quote, t.printed_page], ['This sentence is not anywhere in the book at all.', 99]);
  const amb = notes.add({ book: keyA, quote: 'Nobody on the quay said anything about it that year.', note: 'twice' });
  assert.equal(amb.form, 'unplaced'); assert.match(amb.say, /more than once/);
  const d = library.doc(keyA);
  assert.ok(d.unplaced_threads.some(x => x.id === nf.id && x.label === 'p. 99'), 'listed where the reader lists unplaced ones');
  assert.ok(d.highlights.some(h => h.id === nf.id && h.n === undefined));
});

test('add: --chapter narrows the search first (a repeated passage in the named chapter is the one), and falls back to the whole book when it does not match', () => {
  const r = notes.add({ book: keyA, quote: 'Nobody on the quay said anything about it that year.', note: 'hint', chapter: '2' });
  assert.equal(r.form, 'placed'); assert.match(r.say, /chapter you named/); assert.match(r.say, /Chapter 2: The Tide/);
  const t2 = notes.add({ book: keyA, quote: 'Nobody on the quay said anything about it that year.', note: 'by title', chapter: 'the tide' });
  assert.match(t2.say, /Chapter 2/);
  const back = notes.add({ book: keyA, quote: 'A moth came to the lamp and stayed until morning.', note: 'wrong hint', chapter: '3' });
  assert.equal(back.form, 'placed'); assert.equal(back.duplicate, undefined);
});

test('add: a bare highlight is the store\'s own form (no mark, an empty first message); the same quote and note again writes nothing', () => {
  const h = notes.add({ book: keyA, quote: 'The harbour fishermen never trusted' });
  assert.equal(h.form, 'placed'); assert.match(h.say, /a highlight with no note/);
  const t = threadsOf(keyA).find(x => x.id === h.id);
  assert.deepEqual([t.msgs.length, t.msgs[0].text, t.mark], [1, '', undefined]);
  const before = threadsOf(keyA).length;
  const again = notes.add({ book: keyA, quote: 'The harbour fishermen never trusted' });
  assert.deepEqual([again.ok, again.duplicate, again.id], [true, true, h.id]);
  const same = notes.add({ book: keyA, quote: 'A moth came to the lamp and stayed until morning.', note: 'Why the moth?', page: 12 });
  assert.equal(same.duplicate, true);
  assert.equal(threadsOf(keyA).length, before, 'nothing was written');
  assert.equal(notes.add({ book: keyA, quote: 'A moth came to the lamp and stayed until morning.', note: 'A different thought' }).duplicate, undefined);
});

test('add: an ambiguous title lists the candidates and writes nothing; an unknown or put-away title is refused; a book with text needs a quote; a bad page is refused', () => {
  const n = threadsOf(keyDup1).length + threadsOf(keyDup2).length;
  const amb = notes.add({ book: 'Twin Title', quote: 'A moth came to the lamp', note: 'x' });
  assert.deepEqual([amb.ok, amb.code, amb.candidates.map(c => c.key).sort()], [false, 'ambiguous', [keyDup1, keyDup2].sort()]);
  assert.equal(threadsOf(keyDup1).length + threadsOf(keyDup2).length, n);
  assert.equal(notes.add({ book: keyDup2, quote: 'A moth came to the lamp', note: 'by key' }).ok, true);
  assert.equal(notes.add({ book: 'No Such Book', quote: 'x', note: 'y' }).code, 'not-found');
  assert.equal(notes.add({ book: 'Put Away Lighthouse', quote: 'x', note: 'y' }).code, 'not-found');
  assert.equal(notes.add({ book: keyAway, quote: 'x', note: 'y' }).code, 'not-found');
  assert.equal(notes.add({ book: keyA, note: 'no passage' }).code, 'needs-quote');
  assert.equal(notes.add({ book: keyA, quote: 'A moth', note: 'p', page: 0 }).code, 'bad-page');
  assert.equal(notes.add({ book: keyA, quote: 'A moth', note: 'p', page: '12x' }).code, 'bad-page');
});

test('add-book: a book held on paper only, in the one holding list (no new flag), listed in the Library with no text; the same title and author again makes nothing', () => {
  assert.deepEqual(store.HOLDINGS, ['full', 'trimmed', 'physical']);
  const r = notes.addBook({ title: 'The Paper Lighthouse', author: 'P. Maker', year: 1987, isbn: '0 00 000000 2' });
  assert.equal(r.ok, true);
  assert.equal(store.holdingOf(r.key), 'physical');
  assert.deepEqual(store.HOLDING_MOVES.physical, [], 'no move leaves it');
  const row = library.list({ kind: 'book', limit: 100 }).books.find(b => b.key === r.key);
  assert.deepEqual([row.title, row.author, row.has_text, row.holding, row.year], ['The Paper Lighthouse', 'P. Maker', false, 'physical', 1987]);
  assert.equal(store.readPageByKey(r.key).book.identifier, 'isbn:0000000002');
  assert.deepEqual(notes.find('paper lighthouse').map(b => b.held), ['none']);
  const again = notes.addBook({ title: 'the paper lighthouse', author: 'P. MAKER' });
  assert.deepEqual([again.ok, again.existing, again.key], [true, true, r.key]);
  for (const bad of [{ title: '' }, { title: 'x', year: 99 }, { title: 'x', year: 'abc' }, { title: 'x', isbn: '123' }]) assert.equal(notes.addBook(bad).ok, false, JSON.stringify(bad));
});

test('a book with no text takes a note with no quote at all: a page and/or a chapter as given; listed by page, then chapter as typed (2 before 10), then when added', () => {
  const key = notes.addBook({ title: 'Notes Only Book', author: 'Q. Author' }).key;
  const a = notes.add({ book: 'Notes Only Book', note: 'chapter ten thought', chapter: '10' });
  const b = notes.add({ book: 'Notes Only Book', note: 'chapter two thought', chapter: '2' });
  const c = notes.add({ book: 'Notes Only Book', note: 'page 40 thought', page: 40 });
  const d = notes.add({ book: 'Notes Only Book', quote: 'a quoted line from the paper copy', note: 'page 7 with a quote', page: 7, chapter: 'Overview' });
  const e = notes.add({ book: 'Notes Only Book', note: 'no place at all' });
  for (const r of [a, b, c, d, e]) { assert.equal(r.ok, true); assert.equal(r.form, 'placeless'); }
  assert.match(c.say, /page 40/);
  const l = notes.list('Notes Only Book');
  assert.deepEqual(l.notes.map(n => n.note), ['page 7 with a quote', 'page 40 thought', 'chapter two thought', 'chapter ten thought', 'no place at all']);
  assert.deepEqual(l.notes.map(n => n.where), ['Overview, p. 7', 'p. 40', 'ch. 2', 'ch. 10', '']);
  assert.equal(l.notes[0].quote, 'a quoted line from the paper copy');
  assert.equal(notes.add({ book: key, note: 'chapter two thought', chapter: '2' }).duplicate, true);
  assert.equal(notes.add({ book: key }).code, 'nothing');
  // the Hub's reader view is this list, by the same rule
  const doc = library.doc(key);
  assert.deepEqual(doc.kept.map(k => k.label), ['Overview, p. 7', 'p. 40', 'ch. 2', 'ch. 10', '']);
  assert.deepEqual(doc.highlights.map(h => h.id), l.notes.map(n => n.id));
  assert.equal(doc.has_text, false);
});

test('list: a book with text in reading order (placed ones by their place in the text, the rest after), each with its Hub address', () => {
  const l = notes.list(keyA);
  assert.equal(l.ok, true);
  const placed = l.notes.filter(n => n.placed).map(n => n.where.split(',')[0]);
  assert.deepEqual(placed, [...placed].sort((x, y) => x.localeCompare(y)), 'chapters in order');
  assert.ok(l.notes.slice(-2).every(n => !n.placed), 'the unplaced ones come last');
  assert.ok(l.notes.every(n => n.address.startsWith('https://hub.example.test/blyg/hub?view=book&id=')));
  assert.equal(notes.list('Twin Title').code, 'ambiguous');
});

test('the running note cites the page and the chapter as given', () => {
  const page = store.readPageByKey(keyA);
  const t = page.threads.find(x => x.printed_page === 12);
  assert.match(citationOf(page, t, 'book'), /p\. 12/);
  const nb = store.readPageByKey(notes.find('notes only')[0].key);
  assert.match(citationOf(nb, nb.threads.find(x => x.chapter_given === '10'), 'book'), /ch\. 10/);
});

test('edit: the owner\'s own first message is changed from the Hub; an empty text makes a bare highlight; another\'s message, a /tk line and an unknown thread are refused', () => {
  const r = notes.add({ book: keyB, quote: 'A moth came to the lamp and stayed until morning.', note: 'first words' });
  assert.deepEqual(notes.edit({ key: keyB, thread_id: r.id, text: 'second thoughts\nover two lines' }), { ok: true });
  const t = threadsOf(keyB).find(x => x.id === r.id);
  assert.deepEqual([t.msgs[0].text, typeof t.msgs[0].edited_at], ['second thoughts\nover two lines', 'string']);
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: 'second thoughts\nover two lines' }).same, true);
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: '' }).ok, true);
  assert.equal(threadsOf(keyB).find(x => x.id === r.id).msgs[0].text, '');
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: '/tk-claude explain' }).code, 'bad-text');
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: 'x'.repeat(4001) }).code, 'bad-text');
  assert.equal(notes.edit({ key: keyB, thread_id: 'nope', text: 'x' }).code, 'unknown-thread');
  assert.equal(notes.edit({ key: 'z', thread_id: r.id, text: 'x' }).code, 'unknown');
  // a comment made in the extension (not through the Hub) is not edited from here
  const page = store.readPageByKey(keyB);
  const other = store.addThread(page, { quote: 'The tide came in', text: 'typed in the extension', author: 'the owner' });
  store.savePage(page);
  assert.equal(notes.edit({ key: keyB, thread_id: other.id, text: 'changed' }).code, 'not-yours');
});

test('the command line: parsing, find/add/add-book/list with --json, exit codes, and usage', async () => {
  assert.deepEqual(parseArgs(['add', '--book', 'T', '--quote', '--note starts with dashes']).error, undefined);
  assert.equal(parseArgs(['add', '--book']).error, '--book needs a value');
  assert.match(parseArgs(['add', '--bogus', 'x']).error, /unknown option/);
  assert.match(parseArgs(['add', '--book', 'a', '--book', 'b']).error, /twice/);
  const run = async argv => { const lines = []; const code = await main(argv, { note: notes, say: s => lines.push(s) }); return { code, text: lines.join('\n') }; };
  let r = await run(['find', 'invented', 'lighthouse']);
  assert.equal(r.code, 0); assert.match(r.text, new RegExp(keyA));
  r = await run(['find', 'invented', '--json']);
  assert.equal(JSON.parse(r.text).books.length >= 2, true);
  r = await run(['add', '--book', keyB, '--quote', 'A moth came to the lamp', '--note', 'from the shell', '--page', '3', '--json']);
  assert.deepEqual([r.code, JSON.parse(r.text).form], [0, 'placed']);
  r = await run(['add', '--book', 'Twin Title', '--quote', 'x', '--note', 'y']);
  assert.equal(r.code, 1); assert.match(r.text, /More than one book/); assert.ok(r.text.includes(keyDup1));
  r = await run(['add', '--book', keyB, '--quote', 'Zzz nothing like this exists anywhere', '--note', 'n', '--page', '5']);
  assert.equal(r.code, 0); assert.match(r.text, /NOT placed/);
  r = await run(['add-book', '--title', 'Shell Book', '--author', 'S. Author', '--year', '2001']);
  assert.equal(r.code, 0); assert.match(r.text, /held on paper/);
  r = await run(['list', '--book', 'Shell Book']); assert.equal(r.code, 0); assert.match(r.text, /no notes yet/);
  assert.equal((await run(['add'])).code, 2);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['add', '--book', keyB, 'stray'])).code, 2);
  assert.equal((await run(['find'])).code, 2);
});
