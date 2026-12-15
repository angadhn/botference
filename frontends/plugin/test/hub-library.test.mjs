// hub-library.test.mjs — the Library reader's side of the hub link (hub-library.mjs): the list, one document, one section, a picture, a
// reading place, and a comment anchored as the extension anchors one, proved by the extension's own matching function.
//
//   node --test test/hub-library.test.mjs
//
// Invented records only: a made-up book and a made-up paper in a throwaway root. The snapshots are made with the extension's OWN
// snapshot writers (adapters.js bookSnapshotHtml, pdfSnapshotHtml), so the shape the companion reads is the shape the extension writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-library-'));
const store = await import('../store.mjs');
const L = await import('../hub-library.mjs');
const R = createRequire(import.meta.url);
const Anchor = R('../extension/anchor.js');
const Adapters = R('../extension/adapters.js');

const BOOK_URL = 'bfp-book://isbn/9780000000002';
const PDF_URL = `bfp-pdf://text/${'ab'.repeat(32)}`;
const ART_URL = 'https://example.test/an-article';
const bookKey = store.pageKey(BOOK_URL), pdfKey = store.pageKey(PDF_URL);

// the chapters as the extension reads them from its DOM ({index, title, lines}), and the snapshot it writes of them
const CHAPTERS = [
  { index: 0, title: 'The Lamp', lines: ['The lamp was lit at dusk.', 'A moth came to the lamp and stayed.', '[figure fig-0123456789ab.png: A small lamp]', 'Nothing else moved in the house.'] },
  { index: 1, title: 'The Moth & the Wall', lines: ['The moth left at dawn.', 'Nothing else moved in the house.', 'The wall was cold & the lamp was out.'] },
  { index: 2, title: 'Dusk Again', lines: ['At dusk the lamp was lit again.'] }
];
const PAGES = [
  { page: 1, lines: ['Abstract. We study invented things.', 'Invented things are measured here.'] },
  { page: 2, lines: ['Results. The invented things grew.', 'Invented things are measured here.'] }
];
const extRaw = chapters => chapters.map(c => c.lines.filter(l => !/^\[figure /.test(l)).join('\n')).join('\n');

function seed() {
  const book = store.upsertPage({ url: BOOK_URL, title: 'An Invented Book', kind: 'book', article_meta: { title: 'An Invented Book', author: 'A. Writer' } });
  // (the companion puts the book's own folder in front of a figure's bare name when it saves the snapshot: server.mjs POST /snapshot)
  store.saveSnapshot(book.url, Adapters.bookSnapshotHtml(CHAPTERS).replace('[figure fig-', `[figure ${bookKey}-figs/fig-`));
  const pdf = store.upsertPage({ url: PDF_URL, title: 'An Invented Paper', kind: 'pdf' });
  store.saveSnapshot(pdf.url, Adapters.pdfSnapshotHtml(PAGES));
  store.upsertPage({ url: ART_URL, title: 'A Web Article', kind: 'article' });
  store.upsertPage({ url: 'https://docs.google.com/document/d/abc/edit', title: 'A Doc', kind: 'gdocs' });
}
const lib = () => L.createLibrary({ store, blocksOf: msg => ({ blocks: [{ kind: 'own', text: String(msg.text) }], cut: false }) });

test('the sections of a snapshot, as the extension writes it', () => {
  seed();
  const html = Adapters.bookSnapshotHtml([{ index: 0, title: 'One & Two', lines: ['a', `[figure fig-0123456789ab.png: pic]`, 'b'] }]);
  const p = L.parseSections(html.replace('fig-0123456789ab.png', `${bookKey}-figs/fig-0123456789ab.png`));
  assert.equal(p.sections.length, 1);
  assert.equal(p.sections[0].n, 1);
  assert.equal(p.sections[0].title, 'One & Two');
  assert.deepEqual(p.sections[0].lines, ['a', { fig: `${bookKey}-figs/fig-0123456789ab.png`, alt: 'pic' }, 'b']);
  const pp = L.parseSections(Adapters.pdfSnapshotHtml(PAGES));
  assert.deepEqual(pp.sections.map(s => [s.n, s.title]), [[1, 'Page 1'], [2, 'Page 2']]);
  const cut = L.parseSections(Adapters.bookSnapshotHtml(CHAPTERS, 120));
  assert.ok(cut.notice, 'a copy cut short says so');
  assert.deepEqual(L.parseSections('<p>no sections</p>').sections, []);
});

test('the list: books and papers only, newest first, open threads counted', () => {
  const l = lib();
  const all = l.list();
  assert.deepEqual(all.books.map(b => b.kind).sort(), ['book', 'pdf']);
  assert.equal(all.total, 2);
  assert.ok(!JSON.stringify(all).includes('Article') && !JSON.stringify(all).includes('A Doc'));
  const book = all.books.find(b => b.kind === 'book');
  assert.equal(book.title, 'An Invented Book');
  assert.equal(book.author, 'A. Writer');
  assert.equal(book.open_threads, 0);
  assert.equal(book.has_text, true);
  const paged = l.list({ offset: 1, limit: 1 });
  assert.equal(paged.books.length, 1);
  assert.equal(paged.next, null);
  assert.equal(l.list({ limit: 1 }).next, 1);
  // a limit above the page size is the page size
  assert.ok(l.list({ limit: 999 }).books.length <= L.LIBRARY_LIMITS.page);
});

test('a paper with no saved text is listed, and says it has none', () => {
  const url = `bfp-pdf://text/${'cd'.repeat(32)}`;
  store.upsertPage({ url, title: 'A Scan', kind: 'pdf' });
  const row = lib().list().books.find(b => b.title === 'A Scan');
  assert.equal(row.has_text, false);
  const d = lib().doc(store.pageKey(url));
  assert.equal(d.has_text, false);
  assert.deepEqual(d.sections, []);
});

test('one document: its facts and its sections; something that is not a book or paper is unknown', () => {
  const d = lib().doc(bookKey);
  assert.equal(d.kind, 'book');
  assert.deepEqual(d.sections.map(s => [s.n, s.title]), [[1, 'The Lamp'], [2, 'The Moth & the Wall'], [3, 'Dusk Again']]);
  assert.equal(d.place, null);
  assert.equal(lib().doc(store.pageKey(ART_URL)).code, 'unknown');
  assert.equal(lib().doc('0'.repeat(40)).code, 'unknown');
  assert.equal(lib().doc('../etc/passwd').code, 'unknown');
});

test('one section: lines with offsets, figures named, neighbours; never more than the limit', () => {
  const s = lib().section(bookKey, 1);
  assert.equal(s.title, 'The Lamp');
  assert.deepEqual(s.lines.filter(l => l.t).map(l => l.t), ['The lamp was lit at dusk.', 'A moth came to the lamp and stayed.', 'Nothing else moved in the house.']);
  assert.equal(s.lines[1].o, 'The lamp was lit at dusk.'.length + 1);
  assert.deepEqual(s.lines.find(l => l.fig), { fig: 'fig-0123456789ab.png', alt: 'A small lamp' });
  assert.equal(s.prev, null); assert.equal(s.next, 2);
  assert.equal(lib().section(bookKey, 99).code, 'no-such-section');
  // a long section is cut into PARTS (the phone's reader shows one section up to a limit and drops the rest), never truncated
  const url = 'bfp-book://isbn/9780000000019';
  const big = store.upsertPage({ url, title: 'Long', kind: 'book' });
  store.saveSnapshot(big.url, Adapters.bookSnapshotHtml([{ index: 0, title: 'Big', lines: Array.from({ length: 4000 }, (_, i) => `Line number ${i} ${'x'.repeat(60)}`) }]));
  const bk = store.pageKey(url);
  const d = lib().doc(bk);
  assert.ok(d.sections.length > 3, 'cut into parts: ' + d.sections.length);
  assert.deepEqual(d.sections.map(x => x.title).slice(0, 2), ['Big', 'Big (cont. 2)']);
  assert.equal(new Set(d.sections.map(x => x.n)).size, d.sections.length, 'each part has its own number');
  let total = 0;
  for (const x of d.sections) {
    const b = lib().section(bk, x.n);
    assert.equal(b.cut, false);
    assert.ok(Buffer.byteLength(JSON.stringify(b.lines.map(l => l.t))) < L.LIBRARY_LIMITS.sectionTextBytes);
    total += b.lines.length;
  }
  assert.equal(total, 4000, 'every line is in some part');
});

test('a thread is placed in its section by its text; one that cannot be found is listed as unanchored', () => {
  const page = store.readPage(BOOK_URL);
  const mk = (over) => store.addThread(page, { quote: 'x', prefix: '', suffix: '', text: 'My note', author: 'owner', ...over });
  mk({ quote: 'A moth came to the lamp', prefix: 'dusk.', suffix: 'and stayed.', section: 'The Lamp', chapter_no: 1 });
  mk({ quote: 'a sentence that was rewritten away', section: 'The Lamp', chapter_no: 1 });
  mk({ quote: 'The wall was cold', chapter_no: 2, section: 'The Moth & the Wall' });
  mk({ quote: 'no such words anywhere', text: 'lost' });
  store.savePage(page);
  const l = lib();
  const s1 = l.section(bookKey, 1);
  const by = Object.fromEntries(s1.threads.map(t => [t.quote.slice(0, 12), t]));
  assert.equal(by['A moth came '].anchored, true);
  const raw = L.rawOf(L.parseSections(store.readSnapshot(bookKey)).sections[0]);
  assert.equal(raw.slice(by['A moth came '].start, by['A moth came '].end), 'A moth came to the lamp');
  assert.equal(by['a sentence t'].anchored, false, 'not dropped: listed for its section, unanchored');
  assert.equal(l.section(bookKey, 2).threads.length, 1);
  const d = l.doc(bookKey);
  assert.equal(d.unplaced, 1, 'a thread with no section and no match is counted apart');
  assert.equal(d.sections[0].open, 2);
  // a thread whose section is wrong but whose words are elsewhere is found where they are
  const p2 = store.readPage(BOOK_URL);
  store.addThread(p2, { quote: 'At dusk the lamp was lit again', text: 'wrong chapter', author: 'owner', chapter_no: 1, section: 'The Lamp' });
  store.savePage(p2);
  assert.equal(l.section(bookKey, 3).threads.length, 1);
});

test('a thread of a PDF is placed on its page', () => {
  const page = store.readPage(PDF_URL);
  store.addThread(page, { quote: 'The invented things grew', text: 'n', author: 'owner', page_number: 2 });
  store.addThread(page, { quote: 'Invented things are measured here', text: 'm', author: 'owner', page_number: 2 });
  store.savePage(page);
  const s = lib().section(pdfKey, 2);
  assert.equal(s.threads.length, 2);
  assert.ok(s.threads.every(t => t.anchored));
  assert.equal(lib().section(pdfKey, 1).threads.length, 0);
});

test('messages: the owner\'s and an agent\'s, tool cards left out, passages as blocks', () => {
  const page = store.readPage(PDF_URL);
  const t = page.threads[0];
  t.msgs.push({ author: 'claude', ts: '2026-01-01T00:00:00.000Z', text: 'A reply.' });
  t.msgs.push({ author: 'claude', ts: '2026-01-01T00:00:01.000Z', text: 'tool use', kind: 'tools' });
  t.msgs[0].gaps = [{ id: 'g1', mode: 'filled-by-agent', instruction: 'x', text: 'y' }];
  store.savePage(page);
  const v = lib().section(pdfKey, 2).threads.find(x => x.id === t.id);
  assert.deepEqual(v.msgs.map(m => m.by), ['owner', 'agent']);
  assert.ok(Array.isArray(v.msgs[0].blocks), 'the passages go through the hub link\'s own blocks');
  assert.equal(v.msgs[1].blocks, undefined);
});

test('a figure: a raster picture whole, or refused (name, type, size)', () => {
  const dir = store.bookFigDir(bookKey);
  fs.mkdirSync(dir, { recursive: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
  fs.writeFileSync(path.join(dir, 'fig-0123456789ab.png'), png);
  const f = lib().figure(bookKey, { file: 'fig-0123456789ab.png' });
  assert.equal(f.type, 'image/png');
  assert.deepEqual(Buffer.from(f.b64, 'base64'), png);
  // SVG (or anything a browser could run) under a raster name is refused: the bytes decide
  fs.writeFileSync(path.join(dir, 'fig-aaaaaaaaaaaa.png'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal(lib().figure(bookKey, { file: 'fig-aaaaaaaaaaaa.png' }).code, 'not-raster');
  fs.writeFileSync(path.join(dir, 'fig-bbbbbbbbbbbb.png'), Buffer.concat([png, Buffer.alloc(L.LIBRARY_LIMITS.figureBytes)]));
  assert.equal(lib().figure(bookKey, { file: 'fig-bbbbbbbbbbbb.png' }).code, 'too-large');
  for (const bad of ['../x.png', 'fig-0123456789ab.svg', 'fig-0123456789ab.png/../..', '', 'fig-ZZZ.png']) assert.equal(lib().figure(bookKey, { file: bad }).code, 'unknown', bad);
  assert.equal(lib().figure(pdfKey, { file: 'fig-0123456789ab.png' }).code, 'unknown', 'a paper has page pictures, not figures');
  // a PDF page's saved picture
  store.savePageImage(PDF_URL, 2, png, 'png');
  assert.equal(lib().section(pdfKey, 2).picture, 'png');
  assert.equal(lib().section(pdfKey, 1).picture, undefined);
  assert.equal(lib().figure(pdfKey, { page: 2 }).type, 'image/png');
  assert.equal(lib().figure(pdfKey, { page: 1 }).code, 'unknown');
  assert.equal(lib().figure(bookKey, { page: 1 }).code, 'unknown');
  assert.equal(lib().figure(store.pageKey(ART_URL), { file: 'fig-0123456789ab.png' }).code, 'unknown');
});

test('the reading place: kept in its own file, per document, validated; pruned with the records', () => {
  const l = lib();
  const r = l.setPlace(bookKey, { section: 2, offset: 40 });
  assert.equal(r.ok, true);
  const pl = l.doc(bookKey).place;
  assert.deepEqual([pl.section, pl.offset, pl.label], [2, 40, 'The Moth & the Wall']);
  assert.match(pl.at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(l.list().books.find(b => b.key === bookKey).place, 'The Moth & the Wall', 'the list row says where the reader is');
  assert.equal(l.doc(pdfKey).place, null);
  assert.equal(l.setPlace(bookKey, { section: -1, offset: 0 }).code, 'bad-place');
  assert.equal(l.setPlace(bookKey, { section: 1, offset: 1e12 }).code, 'bad-place');
  assert.equal(l.setPlace(bookKey, { section: '2', offset: 0 }).code, 'bad-place');
  assert.equal(l.setPlace(store.pageKey(ART_URL), { section: 1, offset: 0 }).code, 'unknown');
  const file = path.join(store.DIR, 'library-places.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // the record's own recency is untouched by a place
  const before = store.readIndex()[bookKey].updated_at;
  l.setPlace(bookKey, { section: 3, offset: 0 });
  assert.equal(store.readIndex()[bookKey].updated_at, before);
});

test('a chapter is named by its own title, never by its place in the EPUB; a place written before that is not shown until it is written again', () => {
  const l = lib();
  l.setPlace(bookKey, { section: 2, offset: 0 });
  const file = path.join(store.DIR, 'library-places.json');
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(all[bookKey].label, 'The Moth & the Wall', 'the title has no number of its own: the title alone, not "ch. 2"');
  assert.equal(all[bookKey].lv, 2);
  all[bookKey] = { ...all[bookKey], label: 'ch. 2, The Moth & the Wall', lv: undefined };
  fs.writeFileSync(file, JSON.stringify(all));
  assert.equal(l.getPlace(bookKey).label, '', 'an older label may carry the file position as a chapter');
  assert.equal(l.list().books.find(b => b.key === bookKey).place, undefined);
  assert.equal(l.doc(bookKey).place.label, '');
  l.setPlace(bookKey, { section: 2, offset: 1 });
  assert.equal(l.getPlace(bookKey).label, 'The Moth & the Wall');
});

test('one shared place: the Hub writes an offset, the extension a fraction; each gets the other worked out; the newest write wins; bad writes are refused', () => {
  let t = 1000;
  const l = L.createLibrary({ store, blocksOf: () => ({ blocks: [], cut: false }), now: () => new Date(2026, 11, 8, 12, 0, t++) });
  const len = 'The moth left at dawn.\nNothing else moved in the house.\nThe wall was cold & the lamp was out.'.length;
  const a = l.setPlace(bookKey, { section: 2, frac: 0.5 });
  assert.equal(a.ok, true); assert.equal(a.place.offset, Math.round(0.5 * len)); assert.equal(a.place.frac, 0.5);
  const b = l.setPlace(bookKey, { section: 2, offset: 23 });
  assert.equal(b.place.offset, 23); assert.ok(b.place.frac > 0.2 && b.place.frac < 0.4);
  assert.ok(b.place.at > a.place.at, 'the later write is the stored one');
  assert.deepEqual(l.getPlace(bookKey), { section: 2, offset: 23, frac: b.place.frac, label: 'The Moth & the Wall', at: b.place.at });
  assert.equal(l.setPlace(bookKey, { section: 2 }).code, 'bad-place');
  assert.equal(l.setPlace(bookKey, { section: 2, offset: 1, frac: 0.1 }).code, 'bad-place');
  assert.equal(l.setPlace(bookKey, { section: 2, frac: 1.5 }).code, 'bad-place');
  assert.equal(l.setPlace(bookKey, { section: 2, frac: '0.5' }).code, 'bad-place');
  assert.equal(l.getPlace(store.pageKey(ART_URL)).code, 'unknown');
  assert.equal(l.setPlace(pdfKey, { section: 2, offset: 0 }).place.label, 'p. 2');
});

test('bookmarks: added with a snippet cut here, listed in reading order, renamed, removed; named limits; an add with the same id is a retry; own file, 0600', () => {
  const l = lib();
  assert.deepEqual(l.bookmarksOf(bookKey), []);
  const a = l.bookmark(bookKey, { op: 'add', id: 'bm0001', section: 2, offset: 23, label: ' my   spot ' });
  assert.equal(a.ok, true);
  assert.deepEqual(a.bookmarks.map(x => [x.id, x.section, x.offset, x.snippet, x.label]), [['bm0001', 2, 23, 'Nothing else moved in the house. The wall was cold & the lamp was out.', 'my spot']]);
  const b = l.bookmark(bookKey, { op: 'add', section: 1, offset: 0 });
  assert.equal(b.bookmarks.length, 2); assert.equal(b.bookmarks[0].section, 1, 'reading order');
  assert.equal(l.bookmark(bookKey, { op: 'add', id: 'bm0001', section: 2, offset: 23 }).bookmarks.length, 2, 'the same id again replaces, never doubles');
  assert.equal(l.bookmark(bookKey, { op: 'rename', id: 'bm0001', label: 'Renamed' }).bookmarks.find(x => x.id === 'bm0001').label, 'Renamed');
  assert.equal(l.doc(bookKey).bookmarks.length, 2, 'the document carries them');
  assert.equal(l.bookmark(bookKey, { op: 'remove', id: 'bm0001' }).bookmarks.length, 1);
  assert.equal(l.bookmark(bookKey, { op: 'remove', id: 'bm0001' }).code, 'no-such-bookmark');
  for (const bad of [{ op: 'add', section: 9, offset: 0 }, { op: 'add', section: 1, offset: -1 }, { op: 'add', id: 'BAD ID', section: 1, offset: 0 }, { op: 'add', section: 1, offset: 0, label: 'x'.repeat(L.BOOKMARK_LIMITS.labelChars + 1) }, { op: 'nope' }]) assert.ok(l.bookmark(bookKey, bad).code, JSON.stringify(bad));
  assert.equal(l.bookmark(store.pageKey(ART_URL), { op: 'add', section: 1, offset: 0 }).code, 'unknown');
  for (let i = 0; i < L.BOOKMARK_LIMITS.perDocument; i++) l.bookmark(pdfKey, { op: 'add', id: `b${String(i).padStart(5, '0')}`, section: 1, offset: i % 5 });
  assert.equal(l.bookmark(pdfKey, { op: 'add', id: 'overflow1', section: 1, offset: 0 }).code, 'too-many');
  assert.equal(l.bookmarksOf(pdfKey).length, L.BOOKMARK_LIMITS.perDocument);
  assert.equal(fs.statSync(path.join(store.DIR, 'library-bookmarks.json')).mode & 0o777, 0o600);
  const before = store.readIndex()[bookKey].updated_at;
  l.bookmark(bookKey, { op: 'add', section: 1, offset: 5 });
  assert.equal(store.readIndex()[bookKey].updated_at, before, 'the record is untouched');
});

test('the shelf: reading unless put elsewhere; one function, one list; its own file; the list filters and pages per shelf; the record is untouched', () => {
  const l = lib();
  assert.deepEqual([...L.SHELVES], ['reading', 'not-reading', 'put-away']);
  assert.equal(l.doc(bookKey).shelf, 'reading');
  assert.ok(l.list().books.every(b => b.shelf === 'reading'));
  const before = JSON.stringify(store.readIndex()[bookKey]);
  assert.deepEqual(l.setShelf(bookKey, 'not-reading'), { ok: true, shelf: 'not-reading' });
  assert.equal(JSON.stringify(store.readIndex()[bookKey]), before, 'the index entry is as it was');
  assert.equal(l.doc(bookKey).shelf, 'not-reading');
  assert.deepEqual(l.list({ shelf: 'not-reading' }).books.map(b => b.key), [bookKey]);
  assert.ok(!l.list({ shelf: 'reading' }).books.some(b => b.key === bookKey));
  assert.equal(l.list({ shelf: 'not-reading' }).total, 1);
  assert.equal(l.list().total, l.list({ shelf: 'reading' }).total + 1);
  const file = path.join(store.DIR, 'library-shelves.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { [bookKey]: 'not-reading' });
  for (const bad of ['', 'Reading', 'done', undefined, null, 1, ['reading']]) assert.equal(l.setShelf(bookKey, bad).code, 'bad-shelf');
  assert.equal(l.setShelf(store.pageKey(ART_URL), 'reading').code, 'unknown');
  assert.equal(l.setShelf('x', 'reading').code, 'unknown');
  assert.deepEqual(l.setShelf(bookKey, 'reading'), { ok: true, shelf: 'reading' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {}, 'back on the default shelf leaves no entry');
});

// ---- THE ROUND TRIP: a comment made here, found by the extension's own matching ----------------------------------------------------
test('a comment made here is found by the extension: a book chapter, including a phrase that repeats', () => {
  const l = lib();
  // the selection: the SECOND "Nothing else moved in the house." (chapter 2), identical to the one in chapter 1
  const b = l.bind(bookKey, { section: 2, quote: 'Nothing else moved in the house.', start: 'The moth left at dawn.'.length + 1 });
  assert.equal(b.ok, true);
  assert.equal(b.anchor.section, 'The Moth & the Wall');
  assert.equal(b.anchor.chapter_no, 2);
  assert.equal(b.anchor.occurrences, 2);
  assert.equal(b.anchor.ordinal, 2);
  // filed the way server.mjs files it: store.addThread with exactly those fields
  const page = store.readPage(BOOK_URL);
  const thread = store.addThread(page, { ...b.anchor, text: 'From the phone', author: 'owner' });
  store.savePage(page);
  // what the extension does with a thread: locate it in the document's text (anchor.js), the text built from ITS OWN chapter lines
  const raw = extRaw(CHAPTERS);
  const stored = store.readPage(BOOK_URL).threads.find(t => t.id === thread.id);
  const hit = Anchor.locate(raw, stored);
  assert.equal(hit.ok, true, JSON.stringify(hit));
  const second = raw.indexOf('Nothing else moved in the house.', raw.indexOf('The moth left at dawn.'));
  assert.equal(hit.start, second, 'the second copy, not the first');
  // …and exactly as the extension's own commitSelection would have cut it for the same selection
  const mine = Anchor.buildAnchor(raw, second, second + 'Nothing else moved in the house.'.length);
  assert.deepEqual({ quote: stored.quote, prefix: stored.prefix, suffix: stored.suffix }, mine);
  const occ = Anchor.occurrenceAt(raw, mine.quote, second);
  assert.deepEqual([stored.ordinal, stored.occurrences], [occ.ordinal, occ.occurrences]);
  assert.equal(stored.chapter_no, 2); assert.equal(stored.section, 'The Moth & the Wall');
  // and it is shown where it was made
  const shown = l.section(bookKey, 2).threads.find(t => t.id === thread.id);
  assert.equal(shown.anchored, true);
});

test('a comment made here is found by the extension: a PDF page carries its page number and no chapter fields', () => {
  const l = lib();
  const b = l.bind(pdfKey, { section: 2, quote: 'Invented things are measured here.', start: 0 });
  assert.equal(b.ok, true);
  assert.deepEqual(Object.keys(b.anchor).sort(), ['page_number', 'prefix', 'quote', 'suffix']);
  assert.equal(b.anchor.page_number, 2);
  const page = store.readPage(PDF_URL);
  const thread = store.addThread(page, { ...b.anchor, text: 'x', author: 'owner' });
  store.savePage(page);
  const stored = store.readPage(PDF_URL).threads.find(t => t.id === thread.id);
  assert.equal(stored.page, 2);
  const raw = PAGES.map(p => p.lines.join('\n')).join('\n');
  const hit = Anchor.locate(raw, stored);
  assert.equal(hit.ok, true);
  // both pages hold the same sentence: the thread's context (what came before it on page 2) picks the second
  assert.equal(hit.start, raw.lastIndexOf('Invented things are measured here.'));
});

test('a selection that is not in the section is refused; a book chapter takes the href another thread of it has', () => {
  const l = lib();
  assert.equal(l.bind(bookKey, { section: 1, quote: 'The wall was cold', start: 0 }).code, 'not-found');
  assert.equal(l.bind(bookKey, { section: 9, quote: 'x', start: 0 }).code, 'no-such-section');
  assert.equal(l.bind(store.pageKey(ART_URL), { section: 1, quote: 'x', start: 0 }).code, 'unknown');
  const page = store.readPage(BOOK_URL);
  store.addThread(page, { quote: 'Dusk Again', text: 'h', author: 'owner', chapter_no: 3, chapter_href: 'text/ch3.xhtml', section: 'Dusk Again' });
  store.savePage(page);
  assert.equal(l.bind(bookKey, { section: 3, quote: 'the lamp was lit again', start: 0 }).anchor.chapter_href, 'text/ch3.xhtml');
  assert.equal(l.bind(bookKey, { section: 1, quote: 'The lamp was lit', start: 0 }).anchor.chapter_href, undefined);
  // whitespace and quotes in the selection are the extension's own normalisation
  const q = l.bind(bookKey, { section: 2, quote: '  The   wall was\n cold & the lamp ', start: 0 });
  assert.equal(q.ok, true);
  assert.equal(q.anchor.quote, 'The wall was cold & the lamp');
});

test('a book whose saved copy was cut short claims no copy counts (the extension counts them all)', () => {
  const url = 'bfp-book://isbn/9780000000026';
  const pg = store.upsertPage({ url, title: 'Cut', kind: 'book' });
  store.saveSnapshot(pg.url, Adapters.bookSnapshotHtml([{ index: 0, title: 'A', lines: ['same words here', 'same words here', 'x'.repeat(400)] }, { index: 1, title: 'B', lines: ['y'.repeat(400)] }], 700));
  const b = lib().bind(store.pageKey(url), { section: 1, quote: 'same words here', start: 0 });
  assert.equal(b.ok, true);
  assert.equal(b.anchor.ordinal, undefined);
  assert.equal(b.anchor.occurrences, undefined);
});
