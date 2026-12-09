// book-library.test.mjs — a book is in the reader's library the moment it is
// opened, its figures are files an agent can look at, and every ordinary turn
// says where the library is.
//
//   node --test test/book-library.test.mjs
//
// A  the receipt (`sig`) a saved snapshot carries and GET /page reports, so an
//    opened book already held is not sent again; the author in the index
// B  figure selection under limits (epub.js), the figure line in the
//    snapshot (adapters.js), and the companion's door (/book-figure: sniffed,
//    capped, never SVG), its path rewrite and its cleanup
// C  the standing block on an ordinary turn, and its absence on the four
//    turns that are about no page
//
// The book is built here out of invented words and a made-up picture: no real
// book, and no text from one, is in this repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-booklib-')));
process.env.BOTFERENCE_PROJECT_ROOT = ROOT;
const fflate = require(path.join(here, '..', 'extension', 'vendor', 'fflate', 'fflate.min.js'));
const E = require(path.join(here, '..', 'extension', 'epub', 'epub.js'));
const A = require(path.join(here, '..', 'extension', 'adapters.js'));
const { DOMParser, parseHTML } = require('linkedom');
const store = await import('../store.mjs');
const chat = await import('../chat.mjs');

const enc = s => new TextEncoder().encode(s);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
// a picture-shaped file: the PNG signature, then `seed`-filled padding up to `n` bytes
const fakePng = (n, seed = 1) => {
  const b = Buffer.alloc(n, seed & 255);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  if (n >= 10) b.writeUInt16LE(seed & 0xffff, 8);
  return b;
};
const XH = body => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${body}</body></html>`;

function makeBook() {
  return fflate.zipSync({
    'mimetype': enc('application/epub+zip'),
    'META-INF/container.xml': enc('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OPS/book.opf': enc(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>The Quiet Orchard</dc:title><dc:creator>Rowan, Ada</dc:creator><dc:identifier id="bid">9780306406157</dc:identifier></metadata>
      <manifest><item id="c1" href="a.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="b.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`),
    'OPS/a.xhtml': enc(XH('<h1>Roots</h1><p>The orchard was quiet.</p>')),
    'OPS/b.xhtml': enc(XH('<h1>Branches</h1><p>A fig tree leaned over the wall.</p><figure><img src="pic.png" alt="a plum curve"/><figcaption>Figure 4.1 Plums by week</figcaption></figure><img src="tiny.png" alt="dot"/><img src="logo.svg" alt="mark"/>')),
    'OPS/pic.png': fakePng(4000), 'OPS/tiny.png': fakePng(100, 2), 'OPS/logo.svg': enc('<svg onload="x()"/>'),
  });
}
function mount() {
  const b = E.readBook(makeBook(), { fflate, DOMParser });
  const { document } = parseHTML('<html><body><main id="doc"></main></body></html>');
  const host = document.getElementById('doc');
  const done = b.meta.spine.map((s, i) => E.sanitizeChapter(b.doc(i), { document, index: i, path: s.href, assetUrl: p => 'blob:fake/' + p, spineIndex: b.spineIndex }));
  const chapters = E.chapterList(b.meta.spine, b.toc, i => done[i].heading);
  done.forEach(d => host.appendChild(d.root));
  return { b, document, chapters, book: { title: 'T', chapters: chapters.map(c => ({ index: c.index, href: c.href, title: c.title })), marks: {} } };
}
const LIMITS = { types: A.BOOK_FIGURE_TYPES, min: A.BOOK_FIGURE_MIN_BYTES, max: A.BOOK_FIGURE_MAX_BYTES, count: A.BOOK_FIGURES_MAX_COUNT, total: A.BOOK_FIGURES_MAX_TOTAL };
const shaOf = async b => sha(Buffer.from(b));

// ---- B: what the book offers ------------------------------------------------
test('B: the sanitiser says which file of the zip a picture is; only a fitting raster picture is offered', async () => {
  const { document, b } = mount();
  const imgs = [...document.querySelectorAll('img[data-bfp-asset]')];
  assert.deepEqual(imgs.map(i => i.getAttribute('data-bfp-asset')), ['OPS/pic.png', 'OPS/tiny.png', 'OPS/logo.svg']);
  const items = imgs.map(i => ({ path: i.getAttribute('data-bfp-asset'), bytes: b.files.get(i.getAttribute('data-bfp-asset')) }));
  const chosen = await E.chooseFigures(items, shaOf, LIMITS);
  assert.deepEqual(chosen.map(f => f.path), ['OPS/pic.png'], 'too small (an ornament) and SVG are left out');
  assert.equal(chosen[0].name, 'fig-' + sha(Buffer.from(b.files.get('OPS/pic.png'))).slice(0, 12) + '.png');
});

test('B: limits — type, size, count and total are each enforced, and the rest still goes', async () => {
  const mk = (p, n, seed) => ({ path: p, bytes: fakePng(n, seed) });
  const L = { types: ['png', 'jpeg'], min: 10, max: 100, count: 3, total: 250 };
  const names = r => r.filter(f => f.bytes).map(f => f.path);
  assert.deepEqual(names(await E.chooseFigures([mk('a.gif', 50, 1), mk('b.png', 50, 2), mk('c.svg', 50, 3), mk('d.png', 101, 4), mk('e.png', 12, 5), mk('f.jpeg', 50, 6), mk('g.png', 5, 7)], shaOf, L)),
    ['b.png', 'e.png', 'f.jpeg'], 'gif was not allowed here; svg, oversized and tiny never');
  assert.deepEqual(names(await E.chooseFigures([1, 2, 3, 4, 5].map(i => mk('p' + i + '.png', 90, i)), shaOf, L)), ['p1.png', 'p2.png'], 'total 250 stops at two of 90');
  assert.deepEqual(names(await E.chooseFigures([1, 2, 3, 4, 5].map(i => mk('p' + i + '.png', 20, i)), shaOf, L)), ['p1.png', 'p2.png', 'p3.png'], 'count 3');
  const same = await E.chooseFigures([mk('x/one.png', 50, 9), mk('y/two.png', 50, 9)], shaOf, L);
  assert.equal(same.length, 2);
  assert.equal(same[0].name, same[1].name);
  assert.equal(same.filter(f => f.bytes).length, 1, 'the same picture twice is one file');
  assert.ok(A.BOOK_FIGURE_TYPES.every(t => ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(t)) && !A.BOOK_FIGURE_TYPES.includes('svg'));
});

test('A/B: the snapshot has one section per chapter headed with its number and title, and a figure line only for a saved picture', async () => {
  const { document, book } = mount();
  const figs = { 'OPS/pic.png': 'fig-0123456789ab.png' };
  const snap = A.bookSnapshotHtml(A.bookChaptersFromDom(document, { ...book, figures: figs }));
  const heads = [...snap.matchAll(/<section data-bfp-n="(\d+)"><h2>([^<]*)<\/h2>/g)].map(m => m[1] + ':' + m[2]);
  assert.deepEqual(heads, ['1:Roots', '2:Branches']);
  assert.match(snap, /\[figure fig-0123456789ab\.png: a plum curve\]<\/p><p>Figure 4\.1 Plums by week/, 'the figure line sits where the picture is, beside its caption');
  assert.ok(!/tiny|logo|dot|mark/.test(snap), 'a picture that was not saved is not named');
  const none = A.bookSnapshotHtml(A.bookChaptersFromDom(document, book));
  assert.ok(!/\[figure/.test(none), 'no figures map, no figure lines');
  const { sanitizeArticle } = await import('../sanitize.mjs');
  assert.match(sanitizeArticle(snap).html, /\[figure fig-0123456789ab\.png: a plum curve\]/, 'the companion’s sanitiser keeps the line');
});

// ---- the companion ------------------------------------------------------------
const h = createHarness({ server: path.join(here, '..', 'server.mjs'), tag: 'booklib', waitMs: 8000 });
test('A/B: the companion — receipt, author in the index, figure door, path rewrite, cleanup', async t => {
  const root = h.tmp('root');
  fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
  const srv = await h.startServer({ root, args: ['--no-agents'] });
  t.after(() => h.cleanup());
  const base = srv.base;
  const data = path.join(root, '.botference', 'plugin');
  const URL_ = 'bfp-book://isbn/9780306406157';
  const key = crypto.createHash('sha1').update(URL_).digest('hex');
  const snapDir = path.join(data, 'snapshots');
  const pageOf = async () => (await GET(base, '/page?url=' + encodeURIComponent(URL_))).json;

  // a book that was only OPENED: record first, no comment
  const rec = await POST(base, '/page', { url: URL_, title: 'The Quiet Orchard', site: 'book', kind: 'book', file_name: 'o.epub',
    article_meta: { title: 'The Quiet Orchard', author: 'Ada Rowan' }, book: { authors: ['Rowan, Ada'], identifier: '9780306406157' } });
  assert.equal(rec.status, 200);
  assert.equal((await pageOf()).snapshot, undefined, 'no text held yet: nothing to skip');
  const idx = (await GET(base, '/index')).json;
  assert.equal(idx[key].author, 'Ada Rowan', 'the index names the author, so the library can be grepped by it');
  assert.equal(idx[key].kind, 'book');

  // a figure, before the snapshot that names it
  const png = fakePng(5000);
  const fig = await POST(base, '/book-figure', { url: URL_, data: png.toString('base64') });
  assert.equal(fig.json.stored, true);
  const name = fig.json.name;
  assert.equal(name, 'fig-' + sha(png).slice(0, 12) + '.png', 'named by its own bytes: the name the viewer computed');
  const file = path.join(snapDir, key + '-figs', name);
  assert.ok(fs.readFileSync(file).equals(png));
  const again = await POST(base, '/book-figure', { url: URL_, name, data: png.toString('base64') });
  assert.equal(again.json.stored, false, 'the same picture twice writes nothing');

  // the snapshot, with its receipt; the figure's bare name becomes a path relative to the snapshots folder
  const html = `<section><h2>Section 2: Branches</h2><p>A fig tree.<br>[figure ${name}: a plum curve]<br>Figure 4.1 Plums</p></section>`;
  const snap = await POST(base, '/snapshot', { url: URL_, html, sig: 'b2:abc123' });
  assert.equal(snap.json.stored, true);
  const saved = fs.readFileSync(path.join(snapDir, key + '.html'), 'utf8');
  assert.ok(saved.includes(`[figure ${key}-figs/${name}: a plum curve]`));
  assert.ok(fs.existsSync(path.join(snapDir, `${key}-figs/${name}`)), 'and the path it now says is a real file under snapshots/');
  const held = (await pageOf()).snapshot;
  assert.equal(held.sig, 'b2:abc123', 'the next opening can see that this exact text is held');
  assert.ok(held.bytes > 0);
  // a snapshot without a usable receipt clears it: an old receipt never vouches for new text
  await POST(base, '/snapshot', { url: URL_, html, sig: 'bad sig!' });
  assert.equal((await pageOf()).snapshot.sig, '');

  // the door
  const post = d => POST(base, '/book-figure', { url: URL_, data: Buffer.from(d).toString('base64') });
  assert.equal((await post('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>')).json.stored, false, 'SVG is never kept');
  assert.equal((await post('#!/bin/sh\necho hi, this is only a script\n')).json.stored, false, 'nor anything executable');
  const huge = await POST(base, '/book-figure', { url: URL_, data: fakePng(store.BOOK_FIGURE_MAX_BYTES + 1, 3).toString('base64') });
  assert.equal(huge.json.stored, false);
  assert.match(huge.json.reason, /too large/);
  const wrong = await POST(base, '/book-figure', { url: URL_, name: 'fig-000000000000.png', data: fakePng(3000, 4).toString('base64') });
  assert.equal(wrong.json.stored, false, 'a name that is not the bytes’ own is refused');
  const jpg = Buffer.alloc(3000, 1);
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]).copy(jpg);
  assert.match((await POST(base, '/book-figure', { url: URL_, data: jpg.toString('base64') })).json.name, /\.jpg$/, 'the type is the bytes’, not the sender’s word');
  assert.equal((await POST(base, '/book-figure', { url: 'bfp-book://isbn/9780306406999', data: png.toString('base64') })).status, 404, 'no record, no figure');
  await POST(base, '/page', { url: 'https://example.test/a', title: 'An article', site: 'example.test' });
  assert.equal((await POST(base, '/book-figure', { url: 'https://example.test/a', data: png.toString('base64') })).status, 400, 'only a book has figures');
  assert.equal((await POST(base, '/book-figure', { url: URL_, data: '' })).status, 400);
  const kept = fs.readdirSync(path.join(snapDir, key + '-figs'));
  assert.ok(kept.every(n => /^fig-[0-9a-f]{12}\.(png|jpg)$/.test(n)));
  assert.equal(kept.length, 2, 'only the png and the jpg were kept');

  // gone with the page
  await POST(base, '/delete-page', { url: URL_ });
  assert.equal(fs.existsSync(path.join(snapDir, key + '-figs')), false, 'the figures go with the page');
  assert.equal(fs.existsSync(path.join(snapDir, key + '.sig')), false);
  assert.equal(fs.existsSync(path.join(snapDir, key + '.html')), false);
});

test('B: a book’s count and total limits are the store’s, whatever a sender does', () => {
  const url = 'bfp-book://isbn/9780306406998';
  assert.ok(store.BOOK_FIGURE_MAX_BYTES <= 2 * 1024 * 1024 && store.BOOK_FIGURES_MAX_TOTAL <= 40 * 1024 * 1024 && store.BOOK_FIGURES_MAX_COUNT <= 300);
  for (let n = 0; n < store.BOOK_FIGURES_MAX_COUNT; n++) {
    assert.equal(store.saveBookFigure(url, fakePng(64, n + 1)).ok, true, 'figure ' + n);
  }
  const over = store.saveBookFigure(url, fakePng(64, 9999));
  assert.equal(over.ok, false);
  assert.match(over.reason, /too many/);
  store.deleteBookFigures(store.pageKey(url));
  let total = 0;
  let i = 1;
  while (total + store.BOOK_FIGURE_MAX_BYTES <= store.BOOK_FIGURES_MAX_TOTAL) {
    assert.equal(store.saveBookFigure(url, fakePng(store.BOOK_FIGURE_MAX_BYTES, i++)).ok, true);
    total += store.BOOK_FIGURE_MAX_BYTES;
  }
  const full = store.saveBookFigure(url, fakePng(store.BOOK_FIGURE_MAX_BYTES, i));
  assert.equal(full.ok, false);
  assert.match(full.reason, /over the limit/);
  store.deleteBookFigures(store.pageKey(url));
});

// ---- C: the standing block --------------------------------------------------
const turn = extra => chat.envelope({ url: 'https://example.test/p', title: 'A page', target: 't1', text: 'Is this like chapter 4 of the book?',
  quote: 'a plot', history: [], first: false, verbosity: 'short', ...extra });
test('C: an ordinary turn — first or later, on a thread or on the page chat — points at the library, and carries no contents', () => {
  const block = chat.shelfBlock(store.DIR);
  for (const extra of [{}, { first: true, articleText: 'body' }, { target: '__page__', quote: '' }, { snapshotPath: '/x/y.html', pageNumber: 3 }]) {
    const t = turn(extra);
    assert.ok(t.includes(block), JSON.stringify(Object.keys(extra)));
    assert.ok(t.includes(store.DIR + ' :'), 'the archive is named by absolute path');
  }
  assert.match(block, /index\.json/);
  assert.match(block, /title or an author/);
  assert.match(block, /snapshots\/<key>\.html/);
  assert.match(block, /-figs\//);
  assert.match(block, /look it up there and READ the relevant part before you answer/);
  assert.match(block, /If it is not in the library, say so in one sentence and say the answer is from memory/);
  assert.match(block, /do not fetch a copy of a book from the web/);
  assert.ok(block.split('\n').length <= 10 && block.length < 1800, 'a few lines, not a wall: ' + block.length);
});
test('C: the four turns that are about no page (summary, card, tidy, library) do not carry it', () => {
  const block = chat.shelfBlock(store.DIR);
  assert.ok(!chat.envelope({ url: 'https://example.test/p', title: 'A', summary: true, quote: 'q', history: [] }).includes(block));
  assert.ok(!chat.envelope({ url: 'https://example.test/p', title: 'A', card: true, quote: 'q', history: [] }).includes(block));
  assert.ok(!chat.envelope({ url: 'https://example.test/p', title: 'A', tidy: 'words', quote: 'q' }).includes(block));
  const lib = chat.envelope({ url: 'library', title: 'Library', library: store.DIR, text: 'what?', history: [] });
  assert.ok(!lib.includes(block), 'the library turn already has the long form (libraryPrompt)');
});
