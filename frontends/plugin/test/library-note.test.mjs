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
import { spawn, spawnSync } from 'node:child_process';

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
  assert.equal(m.form, 'placed'); assert.match(m.say, /placed on \d+ of \d+ words/);
  const saved = threadsOf(keyA).find(x => x.id === m.id).quote;
  assert.ok(!saved.includes('stare'), 'the misread word is not kept'); assert.ok(CHAPTERS[0].lines[0].includes(saved));
  assert.match(threadsOf(keyA).find(x => x.id === m.id).quote_given, /spiral stare each/, 'the passage as given is kept beside the book\'s words');
  assert.match(notes.list(keyA).notes.find(n => n.id === m.id).quote_given, /spiral stare each/, 'and list shows it');
  assert.equal(threadsOf(keyA).find(x => x.id === a.id).quote_given, undefined, 'a whole match keeps no second copy');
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

test('add: --chapter only chooses between repeats (a repeated passage in the named chapter is the one); the whole book is always searched', () => {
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
  const tsOf = (key, id) => threadsOf(key).find(x => x.id === id).msgs[0].ts;
  const ts = tsOf(keyB, r.id);
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: 'no time given' }).code, 'unknown-thread', 'the page says which message it means, by its time');
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: 'wrong time', ts: 'x' }).code, 'unknown-thread');
  assert.deepEqual(notes.edit({ key: keyB, thread_id: r.id, text: 'second thoughts\nover two lines', ts }), { ok: true });
  const t = threadsOf(keyB).find(x => x.id === r.id);
  assert.deepEqual([t.msgs[0].text, typeof t.msgs[0].edited_at], ['second thoughts\nover two lines', 'string']);
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: 'second thoughts\nover two lines', ts }).same, true);
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: '', ts }).ok, true);
  assert.equal(threadsOf(keyB).find(x => x.id === r.id).msgs[0].text, '');
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: '/tk-claude explain', ts }).code, 'bad-text');
  assert.equal(notes.edit({ key: keyB, thread_id: r.id, text: 'x'.repeat(4001), ts }).code, 'bad-text');
  assert.equal(notes.edit({ key: keyB, thread_id: 'nope', text: 'x', ts }).code, 'unknown-thread');
  assert.equal(notes.edit({ key: 'z', thread_id: r.id, text: 'x', ts }).code, 'unknown');
  // a comment made in the extension (not through the Hub) is not edited from here
  const page = store.readPageByKey(keyB);
  const other = store.addThread(page, { quote: 'The tide came in', text: 'typed in the extension', author: 'the owner' });
  store.savePage(page);
  assert.equal(notes.edit({ key: keyB, thread_id: other.id, text: 'changed', ts: other.msgs[0].ts }).code, 'not-yours');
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

// ---- the reviewer's findings -------------------------------------------------------------------------------------------------------------------------
const GREEK = [{ index: 0, title: 'Κεφάλαιο 1', lines: ['Η θάλασσα ήταν ήσυχη εκείνο το πρωί και ο φύλακας μέτρησε τα σκαλιά.', 'Κανείς δεν είπε τίποτα εκείνη τη χρονιά στην προβλήτα του λιμανιού.'] }];
const HINDI = [{ index: 0, title: 'अध्याय 1', lines: ['समुद्र उस सुबह शांत था और रखवाले ने सीढ़ियाँ गिनीं।', 'उस साल घाट पर किसी ने कुछ नहीं कहा।'] }];
const keyGreek = mk('bfp-book://isbn/9780000000057', 'Βιβλίο πρώτο', 'Συγγραφέας', GREEK);
const keyHindi = mk('bfp-book://isbn/9780000000064', 'पहली किताब', 'लेखक', HINDI);

test('a title in another script is found, resolved only when it is that title, and never "resolves" to some other book in that script', () => {
  assert.deepEqual(notes.find('Βιβλίο').map(b => b.key), [keyGreek]);
  assert.deepEqual(notes.find('किताब').map(b => b.key), [keyHindi]);
  assert.equal(notes.resolve('Βιβλίο πρώτο').ok, true);
  const before = threadsOf(keyGreek).length + threadsOf(keyHindi).length;
  for (const book of ['Ένα άλλο βιβλίο που δεν υπάρχει', 'दूसरी किताब', '???', '   ']) {
    const r = notes.add({ book, quote: 'Η θάλασσα ήταν ήσυχη εκείνο το πρωί', note: 'x' });
    assert.deepEqual([r.ok, r.code], [false, 'not-found'], book);
  }
  assert.equal(threadsOf(keyGreek).length + threadsOf(keyHindi).length, before, 'nothing was written to another book');
});
test('different highlights in another script are different notes, and the same one again is a duplicate', () => {
  const a = notes.add({ book: keyGreek, quote: 'Η θάλασσα ήταν ήσυχη εκείνο το πρωί', note: 'α' });
  const b = notes.add({ book: keyGreek, quote: 'Κανείς δεν είπε τίποτα εκείνη τη χρονιά', note: 'α' });
  assert.deepEqual([a.form, b.form, b.duplicate], ['placed', 'placed', undefined]);
  assert.equal(notes.add({ book: keyGreek, quote: 'Η θάλασσα ήταν ήσυχη εκείνο το πρωί', note: 'α' }).duplicate, true);
  const h = notes.add({ book: keyHindi, quote: 'उस साल घाट पर किसी ने कुछ नहीं कहा', note: 'ख' });
  assert.equal(h.form, 'placed');
});
test('books held on paper with titles in other scripts are different books; a title with no letters at all is refused', () => {
  const p = notes.addBook({ title: 'Ψ', author: '' }), o = notes.addBook({ title: 'Ω', author: '' });
  assert.deepEqual([p.ok, o.ok, p.existing, o.existing], [true, true, undefined, undefined]);
  assert.notEqual(p.key, o.key);
  assert.equal(notes.addBook({ title: 'Ψ', author: '' }).existing, true);
  assert.equal(notes.addBook({ title: '!!! ???' }).code, 'no-title');
  const x = notes.add({ book: p.key, note: 'α', page: 1 }), y = notes.add({ book: p.key, note: 'β', page: 1 });
  assert.equal(y.duplicate, undefined, 'two different notes in Greek on one page');
  assert.ok(x.ok && y.ok);
});

const HOSTILE = 'He wrote $(touch /tmp/never-made) and `id` and "$5" and \'x\' \\ done';
test('--from: text with $( ), backticks, $5, both kinds of quote and a newline is saved and matched byte for byte, because it never passes a shell', async () => {
  const keyH = mk('bfp-book://isbn/9780000000071', 'Shell Hostile Book', 'H. Writer', [{ index: 0, title: 'Chapter 1', lines: [`${HOSTILE} and then it ended.`, 'Another line follows here.'] }]);
  const file = path.join(os.tmpdir(), `bfp-from-${process.pid}.json`);
  const note = 'My note: $(whoami) `date` $5 "q"\nsecond line';
  fs.writeFileSync(file, JSON.stringify({ book: 'Shell Hostile Book', quote: `${HOSTILE}\nand then it ended.`, note, page: 7, chapter: '1' }));
  const lines = []; const code = await main(['add', '--from', file, '--json'], { note: notes, say: s => lines.push(s) });
  fs.rmSync(file, { force: true });
  const r = JSON.parse(lines.join('\n'));
  assert.deepEqual([code, r.ok, r.form], [0, true, 'placed']);
  const t = threadsOf(keyH).find(x => x.id === r.id);
  assert.equal(t.quote, `${HOSTILE} and then it ended.`, 'the book\'s own bytes');
  assert.equal(t.msgs[0].text, note.replace(/\s+/g, ' '), 'the note as given (whitespace made plain)');
  assert.equal(fs.existsSync('/tmp/never-made'), false);
});
test('--from: only the command\'s own names, text or whole numbers, a JSON object; a value in both places is refused; flags still work', async () => {
  const run = async argv => { const lines = []; const code = await main(argv, { note: notes, say: s => lines.push(s) }); return { code, text: lines.join('\n') }; };
  const f = (o, raw) => { const file = path.join(os.tmpdir(), `bfp-from-${process.pid}-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(file, raw === undefined ? JSON.stringify(o) : raw); return file; };
  assert.equal((await run(['add', '--from', f({ book: keyA, quote: 'x', bogus: 1 })])).code, 2);
  assert.equal((await run(['add', '--from', f(null, '[1]')])).code, 2);
  assert.equal((await run(['add', '--from', f(null, 'not json')])).code, 2);
  assert.equal((await run(['add', '--from', f({ book: keyA, quote: { a: 1 } })])).code, 2);
  assert.equal((await run(['add', '--from', '/no/such/file.json'])).code, 2);
  assert.match((await run(['add', '--book', keyA, '--from', f({ book: keyA, quote: 'x' })])).text, /twice/);
  const found = await run(['find', '--from', f({ words: 'invented lighthouse' }), '--json']);
  assert.equal(JSON.parse(found.text).books.length >= 2, true);
  const ab = await run(['add-book', '--from', f({ title: 'From File Book', author: '$(x)', year: 1999 }), '--json']);
  assert.equal(JSON.parse(ab.text).ok, true);
  assert.equal(store.readPageByKey(JSON.parse(ab.text).key).article_meta.author, '$(x)');
  assert.equal((await run(['list', '--from', f({ book: keyA })])).code, 0);
});
test('--from -: a real process reads standard input, whatever the working directory', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-from-proc-'));
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'library-note-cli.mjs');
  const r = spawnSync(process.execPath, [cli, 'find', '--from', '-', '--json'], { input: JSON.stringify({ words: '$(whoami) `id`' }), cwd: '/', encoding: 'utf8', env: { ...process.env, BOTFERENCE_PROJECT_ROOT: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, books: [] });
});

test('a note whose text starts a line with /tk- is refused by add, as edit refuses it', () => {
  const n = threadsOf(keyA).length;
  const r = notes.add({ book: keyA, quote: 'A moth came to the lamp', note: 'fine\n/tk-claude explain this' });
  assert.deepEqual([r.ok, r.code], [false, 'bad-text']);
  assert.equal(threadsOf(keyA).length, n);
});
test('edit: an empty text on a note with no passage is refused, not saved as a blank thread; a first message with a live agent passage is refused', () => {
  const key = notes.addBook({ title: 'Blank Guard Book' }).key;
  const r = notes.add({ book: key, note: 'only words', page: 3 });
  const ts = store.readPageByKey(key).threads.find(x => x.id === r.id).msgs[0].ts;
  assert.equal(notes.edit({ key, thread_id: r.id, text: '   ', ts }).code, 'bad-text');
  assert.equal(store.readPageByKey(key).threads.find(x => x.id === r.id).msgs[0].text, 'only words');
  const page = store.readPageByKey(key);
  page.threads.find(x => x.id === r.id).msgs[0].gaps = [{ id: 'g1', mode: 'pending', kind: 'tk' }];
  store.savePage(page);
  assert.equal(notes.edit({ key, thread_id: r.id, text: 'new words', ts }).code, 'has-passage');
  page.threads.find(x => x.id === r.id).msgs[0].gaps[0].mode = 'removed';
  store.savePage(page);
  assert.equal(notes.edit({ key, thread_id: r.id, text: 'new words', ts }).ok, true);
});
test('edit: the time of the first message is checked against the store\'s own first message (a page that names a later message is refused)', () => {
  const key = notes.addBook({ title: 'Second Message Book' }).key;
  const r = notes.add({ book: key, note: 'first', page: 1 });
  const page = store.readPageByKey(key); const t = page.threads.find(x => x.id === r.id);
  t.msgs.push({ id: 'm2', ts: '2030-01-01T00:00:00.000Z', author: 'someone', text: 'a later message', provenance: 'owner-typed', channel: 'hub-link' });
  store.savePage(page);
  assert.equal(notes.edit({ key, thread_id: r.id, text: 'overwritten', ts: '2030-01-01T00:00:00.000Z' }).code, 'unknown-thread');
  assert.equal(store.readPageByKey(key).threads.find(x => x.id === r.id).msgs[0].text, 'first');
});
test('add-book leaves no half-made record when the holding cannot be set; a deleted page leaves no holding behind', () => {
  const failing = { ...store, setHolding: () => ({ ok: false, reason: 'no' }) };
  const n = Object.keys(store.readIndex()).length;
  const r = createLibraryNote({ store: failing, library }).addBook({ title: 'Never Made Book' });
  assert.deepEqual([r.ok, r.code], [false, 'not-made']);
  assert.equal(Object.keys(store.readIndex()).length, n, 'no record, no index row');
  const b = notes.addBook({ title: 'Deleted Paper Book' });
  const url = store.readPageByKey(b.key).url;
  assert.equal(store.holdingOf(b.key), 'physical');
  store.deletePage(url);
  assert.equal(JSON.parse(fs.readFileSync(path.join(store.DIR, 'library-holdings.json'), 'utf8'))[b.key], undefined);
});

test('the store lock: one lock file, re-entrant, taken over when stale, removed when done; three processes saving at once lose no index row', async () => {
  const lock = path.join(store.DIR, '.store.lock');
  assert.equal(store.withStoreLock(() => store.withStoreLock(() => fs.existsSync(lock))), true, 'held inside, and re-entered');
  assert.equal(fs.existsSync(lock), false, 'removed when done');
  fs.writeFileSync(lock, '999999'); const old = new Date(Date.now() - 60_000); fs.utimesSync(lock, old, old);
  assert.equal(store.withStoreLock(() => 'ran'), 'ran', 'a crashed holder\'s lock is taken over');
  const worker = `
    process.env.BOTFERENCE_PROJECT_ROOT = ${JSON.stringify(process.env.BOTFERENCE_PROJECT_ROOT)};
    const s = await import(${JSON.stringify(new URL('../store.mjs', import.meta.url).href)});
    for (let i = 0; i < 40; i++) s.upsertPage({ url: 'bfp-book://isbn/' + process.argv[2] + String(i).padStart(4, '0') + '000', title: 'W' + process.argv[2] + i, kind: 'book' });`;
  const file = path.join(os.tmpdir(), `bfp-lock-worker-${process.pid}.mjs`); fs.writeFileSync(file, worker);
  const before = Object.keys(store.readIndex()).length;
  const run = tag => new Promise(res => { const c = spawn(process.execPath, [file, tag], { stdio: 'inherit' }); c.on('exit', res); });
  await Promise.all([run('1'), run('2'), run('3')]);
  fs.rmSync(file, { force: true });
  assert.equal(Object.keys(store.readIndex()).length - before, 120, 'every row of every writer is in the index');
});

test('the Library document: every highlight up to 400 (60 cards), what is left out is said, a first message is marked, a full book with no saved text lists its notes, and a row says it has notes while all are resolved', () => {
  const rowOf = k => { for (let off = 0; off != null;) { const L = library.list({ kind: 'book', offset: off }); const r = L.books.find(b => b.key === k); if (r) return r; off = L.next; } };
  const key = notes.addBook({ title: 'Many Notes Book' }).key;
  const rec = store.readPageByKey(key);
  for (let i = 0; i < 405; i++) store.addThread(rec, { quote: '', text: `note ${i}`, author: 'the owner', page_number: 0 });
  store.savePage(rec);
  const d = library.doc(key);
  assert.deepEqual([d.highlights.length, d.highlights_cut, d.kept.length, d.cards_cut], [400, 5, 60, 345]);
  assert.equal(d.kept[0].msgs[0].first, true, 'the thread\'s own first message is marked');
  const few = notes.addBook({ title: 'Some Notes Book' }).key;
  for (let i = 0; i < 70; i++) assert.equal(notes.add({ book: few, note: `n ${i}`, page: i + 1 }).ok, true);
  const d2 = library.doc(few);
  assert.deepEqual([d2.highlights.length, d2.highlights_cut, d2.kept.length, d2.cards_cut], [70, undefined, 60, 10], 'the list names all seventy; the cards stop at sixty, and the doc says so');
  // a full book whose text was never saved: its notes are in unplaced_threads, as the Hub draws them
  const bare = mk('bfp-book://isbn/9780000000088', 'Textless Full Book', 'T. Writer');
  const r = notes.add({ book: bare, quote: 'a line from the paper edition', note: 'kept anyway', page: 4 });
  assert.equal(r.form, 'placeless');
  const d3 = library.doc(bare);
  assert.deepEqual([d3.has_text, d3.holding, d3.unplaced_threads.map(t => [t.id, t.label, t.msgs[0].first, t.msgs[0].mine])], [false, 'full', [[r.id, 'p. 4', true, true]]]);
  // every comment resolved: the row still offers the list (has_notes), and counts nothing open
  const page = store.readPageByKey(bare); page.threads.forEach(t => { t.status = 'resolved'; }); store.savePage(page);
  assert.deepEqual([rowOf(bare).open_threads, rowOf(bare).has_notes], [0, true]);
  assert.equal(rowOf(few).has_notes, true);
  assert.equal(rowOf(keyDup1).has_notes, undefined, 'a book with no comment has no link');
});
