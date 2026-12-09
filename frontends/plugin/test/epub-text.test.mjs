// epub-text.test.mjs — how a book's text is saved and how the phone reads it back.
//
//   node --test test/epub-text.test.mjs
//
// Every book is built HERE from invented words (a synthetic EPUB, zipped with the vendored fflate), opened by the extension's own
// parser and sanitiser, laid out in a DOM, saved by the adapter's own snapshot writer and read back by hub-library.mjs: the whole path.
// Cases: soft-wrapped paragraphs, a real <br> verse, a <pre> block, computed white-space, soft hyphens, a book over the old size cap,
// titles several files share, ornament separators, a file the contents list cuts in two, and a book saved in the OLD shape that is saved
// again in the new one with a comment on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-epubtext-'));
const R = createRequire(import.meta.url);
const fflate = R(path.join(here, '..', 'extension', 'vendor', 'fflate', 'fflate.min.js'));
const E = R('../extension/epub/epub.js');
const A = R('../extension/adapters.js');
const Anchor = R('../extension/anchor.js');
const { DOMParser, parseHTML } = R('linkedom');
const store = await import('../store.mjs');
const L = await import('../hub-library.mjs');
const { sanitizeArticle, BOOK_SNAPSHOT_MAX } = await import('../sanitize.mjs');
const enc = s => new TextEncoder().encode(s);

// ---- a synthetic book: files = [{name, body, title?}] (title: the contents entry for that file) ------------------
const XH = body => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${body}</body></html>`;
function makeBook(files, { title = 'An Invented Book', identifier = '9780306406157' } = {}) {
  const z = {
    mimetype: enc('application/epub+zip'),
    'META-INF/container.xml': enc('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OPS/book.opf': enc(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>A. Writer</dc:creator><dc:identifier id="bid">${identifier}</dc:identifier><dc:language>en</dc:language></metadata>
      <manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>${files.map((f, i) => `<item id="c${i}" href="${f.name}" media-type="application/xhtml+xml"/>`).join('')}</manifest>
      <spine toc="ncx">${files.map((f, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`),
    'OPS/toc.ncx': enc(`<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>${files.flatMap((f, i) => (f.toc || (f.title ? [{ t: f.title }] : [])).map((e, k) => `<navPoint id="n${i}-${k}"><navLabel><text>${e.t}</text></navLabel><content src="${f.name}${e.frag ? '#' + e.frag : ''}"/></navPoint>`)).join('')}</navMap></ncx>`),
  };
  for (const f of files) z['OPS/' + f.name] = enc(XH(f.body));
  return fflate.zipSync(z);
}
// the book as the viewer lays it out → {document, book, chapters}; `cs` stands in for the browser's getComputedStyle
function mount(bytes, cs) {
  const b = E.readBook(bytes, { fflate, DOMParser });
  const { document } = parseHTML('<html><body><main id="doc"></main></body></html>');
  if (cs) Object.defineProperty(document, 'defaultView', { value: { getComputedStyle: cs }, configurable: true });
  const host = document.getElementById('doc');
  const done = b.meta.spine.map((s, i) => E.sanitizeChapter(b.doc(i), { document, index: i, path: s.href, assetUrl: () => '', spineIndex: b.spineIndex }));
  const chapters = E.chapterList(b.meta.spine, b.toc, i => done[i].heading);
  done.forEach(d => host.appendChild(d.root));
  const marks = {};
  chapters.forEach(c => { const l = b.marks.get(c.href); if (l) marks[c.index] = l.map(e => ({ id: 'bk' + c.index + '-' + e.frag, title: e.title })); });
  return { document, book: { title: 'T', chapters: chapters.map(c => ({ index: c.index, href: c.href, title: c.title })), marks } };
}
const saved = (bytes, cs) => { const m = mount(bytes, cs); return A.bookSnapshotHtml(A.bookChaptersFromDom(m.document, m.book)); };
const pOf = html => [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => m[1]);
const tag = (html, name) => (html.match(new RegExp('<' + name + '[ >]', 'g')) || []).length;

// ---- 1. paragraphs ------------------------------------------------------------------------------------------------
test('soft-wrapped source lines are spaces, a paragraph is one block, a real <br> stays a break', () => {
  const html = saved(makeBook([{ name: 'a.xhtml', title: 'One', body: `<h1>The Harbour</h1>
<p>The lamp was lit at dusk and the moth
came to it and stayed all evening, while
nothing else moved in the house.</p>
<p>A second paragraph, also wrapped
by the editor that made the file.</p>
<blockquote>A quotation
over two lines.</blockquote>
<ul><li>an item
that wraps</li><li>another item</li></ul>
<p>Roses are red,<br/>violets are blue,<br/>the harbour is quiet<br/>and so are you.</p>
<p>Fourth<span> </span>paragraph with <em>mixed
inline</em> markup.</p>` }]));
  assert.equal(tag(html, 'br'), 3, 'only the three real <br> of the verse');
  assert.deepEqual(pOf(html), ['The Harbour',
    'The lamp was lit at dusk and the moth came to it and stayed all evening, while nothing else moved in the house.',
    'A second paragraph, also wrapped by the editor that made the file.',
    'A quotation over two lines.', 'an item that wraps', 'another item',
    'Roses are red,<br>violets are blue,<br>the harbour is quiet<br>and so are you.',
    'Fourth paragraph with mixed inline markup.']);
  // the companion's sanitiser keeps it as written, and the reader reads each verse line as its own block
  const r = sanitizeArticle(html);
  assert.equal(r.html.includes('data-bfp-n="1"'), true, 'the chapter number survives the companion');
  const sec = L.parseSections(r.html).sections[0];
  assert.equal(sec.lines.length, 11, '7 blocks and a verse of 4 lines');
  assert.equal(sec.lines[0], 'The Harbour');
  assert.ok(sec.lines.includes('Roses are red,') && sec.lines.includes('and so are you.'));
});

test('a <pre> block, and computed white-space: pre*, keep their line breaks; nothing else does', () => {
  const body = `<p>Plain
wrapped</p><pre>first line
   second line

third line</pre><div id="x">kept
as written</div>`;
  const plain = pOf(saved(makeBook([{ name: 'a.xhtml', title: 'One', body }])));
  assert.deepEqual(plain.slice(0, 1), ['Plain wrapped']);
  assert.equal(plain[1], 'first line<br>second line<br>third line', 'a <pre>: lines kept, blank line dropped');
  assert.equal(plain[2], 'kept as written', 'a div with no preformatting is collapsed');
  // the browser says that div is white-space: pre-wrap (a publisher's rule): then it is preformatted, and a <p> that says normal is not
  const cs = el => ({ whiteSpace: /-x$/.test(el.getAttribute('id') || '') || el.nodeName === 'PRE' ? 'pre-wrap' : 'normal' });
  const styled = pOf(saved(makeBook([{ name: 'a.xhtml', title: 'One', body }]), cs));
  assert.equal(styled[2], 'kept<br>as written');
  assert.equal(styled[0], 'Plain wrapped');
});

test('a soft hyphen is dropped, and an ordinary hyphen and a question mark are left alone', () => {
  const html = saved(makeBook([{ name: 'a.xhtml', title: 'One', body: '<p>an extra&#173;ordinary bird-?bright thing</p>' }]));
  assert.deepEqual(pOf(html), ['an extraordinary bird-?bright thing']);
});

// ---- 3. titles ----------------------------------------------------------------------------------------------------
test('titles: the contents entry, numbered where several files share one, no "Section N:" where there is a title', () => {
  const html = saved(makeBook([
    { name: 'a.xhtml', title: 'Dune', body: '<p>Title page words.</p>' },
    { name: 'b.xhtml', title: 'Book 1', body: '<p>Alpha words.</p>' },
    { name: 'c.xhtml', body: '<p>Beta words, no entry of its own.</p>' },
    { name: 'd.xhtml', body: '<p>Gamma words, no entry either.</p>' },
    { name: 'e.xhtml', title: 'Book 2', body: '<p>Delta words.</p>' }]));
  const heads = [...html.matchAll(/<section data-bfp-n="(\d+)"><h2>([^<]*)<\/h2>/g)].map(m => m[1] + ':' + m[2]);
  assert.deepEqual(heads, ['1:Dune', '2:Book 1, part 1', '3:Book 1, part 2', '4:Book 1, part 3', '5:Book 2']);
  assert.ok(!/Section \d/.test(html));
  // a book with no contents at all keeps the plain fallback
  const bare = saved(makeBook([{ name: 'a.xhtml', body: '<p>Words.</p>' }]));
  assert.match(bare, /<h2>Section 1<\/h2>/);
});

test('titles: a file the contents list cuts in two is two sections', () => {
  const html = saved(makeBook([{ name: 'a.xhtml', toc: [{ t: 'Part One', frag: 'p1' }, { t: 'Part Two', frag: 'p2' }],
    body: '<h2 id="p1">One</h2><p>First words.</p><p>More first.</p><h2 id="p2">Two</h2><p>Second words.</p>' }]));
  const secs = L.parseSections(html).sections;
  assert.deepEqual(secs.map(s => [s.n, s.ch, s.title, s.lines.length]), [[1, 1, 'Part One', 3], [1, 1, 'Part Two', 2]]);
  const ex = L.expandSections(secs);
  assert.deepEqual(ex.map(s => s.title), ['Part One', 'Part Two']);
  assert.equal(new Set(ex.map(s => s.n)).size, 2, 'the two have different numbers');
  assert.deepEqual(ex.map(s => s.ch), [1, 1], 'and the same chapter');
});

// ---- 4. separators ------------------------------------------------------------------------------------------------
const sep = (lines) => L.expandSections([{ n: 1, ch: 1, title: 'Book', lines }]);
test('separators: a recurring ornament paragraph is a scene break and a jump point named by the words after it', () => {
  const lines = ['The first scene opens here.', 'It goes on.', '= = = = = =', "“The wind rose over the long grey harbour,” she said.", 'More.', '= = = = = =', 'Third scene begins at once with a short line.'];
  const ex = sep(lines);
  assert.deepEqual(ex.map(s => s.title), ['Book', 'The wind rose over the long…', 'Third scene begins at once with…']);
  assert.equal(ex[1].lines[0], '= = = = = =', 'the separator stays, at the top of the part it opens');
  assert.equal(new Set(ex.map(s => s.n)).size, 3);
  // not a break: one occurrence only, long lines, lines with words, a lone dash, dots and a question mark
  assert.equal(sep(['a', '* * *', 'b']).length, 1, 'once is not recurring');
  assert.equal(sep(['a', '—', 'b', '—', 'c']).length, 1, 'a dialogue dash is not an ornament');
  assert.equal(sep(['a', '...', 'b', '...', 'c', '?', 'd', '?']).length, 1);
  assert.equal(sep(['a', '* * * and then', 'b', '* * * and then']).length, 1, 'words make it a sentence');
  assert.equal(sep(['a', '=' .repeat(21), 'b', '='.repeat(21)]).length, 1, 'over 20 characters is not short');
  for (const o of ['***', '* * *', '---', '❦', '#', '~ ~ ~']) assert.equal(sep(['a', o, 'b', o, 'c']).length, 3, o);
});

// ---- 2. size ------------------------------------------------------------------------------------------------------
test('a novel is saved whole: more than 5 MB of text, many files, nothing truncated, every part under the reader\'s limit', async () => {
  const para = (i) => `Paragraph ${i} of the long invented book: the harbour was quiet, the lamps burned low, and the tide went out across the flats ${'again '.repeat(25)}.`;
  const files = Array.from({ length: 8 }, (_, f) => ({ name: `f${f}.xhtml`, title: f < 5 ? 'The Long Part' : `Part ${f}`,
    body: Array.from({ length: 3200 }, (_, i) => `<p>${para(f * 3200 + i).replace(/ (?=\w+ again)/g, '\n')}</p>` + (i % 400 === 399 ? '<p>= = = = = =</p>' : '')).join('\n') }));
  const bytes = makeBook(files);
  const m = mount(bytes);
  const chs = A.bookChaptersFromDom(m.document, m.book);
  const textBytes = chs.reduce((n, c) => n + c.lines.reduce((k, l) => k + Buffer.byteLength(l), 0), 0);
  assert.ok(textBytes > 5 * 1024 * 1024, 'the synthetic text is over 5 MB: ' + textBytes);
  const html = A.bookSnapshotHtml(chs);
  assert.ok(Buffer.byteLength(html) > 5 * 1024 * 1024 && Buffer.byteLength(html) < A.BOOK_SNAPSHOT_MAX);
  assert.ok(!/Truncated/.test(html), 'saved whole');
  assert.ok(A.BOOK_SNAPSHOT_MAX < BOOK_SNAPSHOT_MAX, 'the sender stops under what the companion accepts');
  const r = sanitizeArticle(html, { max: BOOK_SNAPSHOT_MAX });
  assert.equal(r.tooBig, false, 'the companion accepts it');
  assert.equal(sanitizeArticle(html).tooBig, true, 'and an ARTICLE of that size would still be refused');
  // the companion keeps it, and the reader gets all of it, in parts it can show
  const URL_ = 'bfp-book://isbn/9780000000101';
  const page = store.upsertPage({ url: URL_, title: 'Long', kind: 'book' });
  store.saveSnapshot(page.url, r.html);
  const lib = L.createLibrary({ store });
  const key = store.pageKey(URL_);
  const d = lib.doc(key);
  assert.equal(d.notice, '');
  assert.ok(d.sections.length > 80, 'many parts: ' + d.sections.length);
  let got = 0, biggest = 0, cutAny = false;
  for (const s of d.sections) {
    const x = lib.section(key, s.n);
    cutAny = cutAny || x.cut;
    const b = x.lines.reduce((n, l) => n + Buffer.byteLength(l.t || ''), 0);
    biggest = Math.max(biggest, b); got += b;
  }
  assert.equal(cutAny, false, 'no part is cut');
  assert.ok(biggest <= L.LIBRARY_LIMITS.partBytes, 'the largest part is ' + biggest);
  assert.ok(got > 5 * 1024 * 1024 * 0.95, 'the reader serves the whole text: ' + got);
  assert.deepEqual(new Set(d.sections.map(s => s.title)).has('The Long Part, part 1'), true, 'five files with one title are numbered');
});

test('a book past the cap says plainly where the text stops, as its last section', () => {
  const line = 'x'.repeat(200);
  const html = A.bookSnapshotHtml([{ index: 0, title: 'Only', lines: Array(100).fill(line) }], 5000);
  assert.match(html, /<h2>Truncated<\/h2><p>The saved copy of this book stops here/);
  const URL_ = 'bfp-book://isbn/9780000000102';
  store.saveSnapshot(store.upsertPage({ url: URL_, title: 'Cut', kind: 'book' }).url, html);
  const lib = L.createLibrary({ store });
  const key = store.pageKey(URL_);
  const d = lib.doc(key);
  const last = d.sections[d.sections.length - 1];
  assert.equal(last.title, 'The saved copy stops here');
  assert.match(lib.section(key, last.n).lines[0].t, /NOT in this copy/);
  assert.equal(lib.bind(key, { section: last.n, quote: 'NOT in this copy' }).ok, false, 'the notice is not text of the book, nothing is anchored in it');
});

test('a very long single paragraph is cut into pieces for the reader, never cut short', () => {
  const words = Array.from({ length: 3000 }, (_, i) => 'word' + i).join(' ');
  const ex = L.expandSections([{ n: 1, ch: 1, title: 'T', lines: [words] }]);
  const back = ex.flatMap(s => s.lines).join(' ');
  assert.equal(back, words);
  assert.ok(ex.flatMap(s => s.lines).every(l => l.length <= L.LIBRARY_LIMITS.lineChars));
});

// ---- 5. an old saved book is saved again, and its comments stay on their words ------------------------------------
test('the receipt names the new shape, so a book saved before is saved again on its next opening', () => {
  assert.notEqual(A.BOOK_SNAPSHOT_VERSION, 'b2');
  assert.match(A.BOOK_SNAPSHOT_VERSION, /^b\d+$/);
  const man = JSON.parse(fs.readFileSync(path.join(here, '..', 'extension', 'manifest.json'), 'utf8'));
  assert.equal(man.version, '1.3.10');
});

test('a thread made on the old one-<p>-with-<br> copy lands on its words after the book is saved again in the new shape', () => {
  const para1 = 'The lamp was lit at dusk and the moth came to it and stayed all evening, while nothing else moved in the house.';
  const para2 = 'A second paragraph, wrapped by the editor, tells how the wall held the morning light until noon.';
  const wrapAt = (s, n) => s.replace(new RegExp(`(.{1,${n}})(\\s+|$)`, 'g'), '$1\n').trim().split('\n');
  const srcLines = [...wrapAt(para1, 28), ...wrapAt(para2, 28)];
  // the OLD shape: one <p>, a <br> at every source line, headed "Section N: title"
  const old = '<section><h2>Section 1: The Harbour</h2><p>' + srcLines.join('<br>') + '</p></section>';
  const URL_ = 'bfp-book://isbn/9780000000103';
  const page = store.upsertPage({ url: URL_, title: 'Old', kind: 'book' });
  store.saveSnapshot(page.url, old, 'b2:abc');
  const key = store.pageKey(URL_);
  const oldRaw = srcLines.join('\n');
  const quote = 'the moth came to it and stayed all evening';
  // the thread as the extension cut it from the OLD text (a quote across two source lines)
  const at = Anchor.normalize(oldRaw).indexOf(Anchor.normalize(quote));
  assert.ok(at >= 0);
  const span = Anchor.findSpans(oldRaw, quote)[0];
  const a = Anchor.buildAnchor(oldRaw, span.start, span.end);
  store.addThread(page, { quote: a.quote, prefix: a.prefix, suffix: a.suffix, text: 'my note', author: 'owner', section: 'The Harbour', chapter_no: 1 });
  store.savePage(page);
  const lib = L.createLibrary({ store });
  const before = lib.section(key, 1);
  assert.equal(before.threads[0].anchored, true, 'placed on the old copy');
  assert.equal(before.lines.length, srcLines.length, 'the old copy shows a block per source line');
  // saved again, as the new extension writes it, from the same book
  const bytes = makeBook([{ name: 'a.xhtml', title: 'The Harbour', body: `<p>${srcLines.slice(0, wrapAt(para1, 28).length).join('\n')}</p>\n<p>${srcLines.slice(wrapAt(para1, 28).length).join('\n')}</p>` }]);
  const html = sanitizeArticle(saved(bytes), { max: BOOK_SNAPSHOT_MAX }).html;
  assert.notEqual(html, old);
  store.saveSnapshot(page.url, html, A.BOOK_SNAPSHOT_VERSION + ':new');
  const lib2 = L.createLibrary({ store });
  const after = lib2.section(key, 1);
  assert.equal(after.lines.length, 2, 'now a block per paragraph');
  const th = after.threads[0];
  assert.equal(th.anchored, true, 'the hub finds the thread by its quoted text');
  const text = after.lines.map(l => l.t).join('\n');
  assert.equal(Anchor.normalize(text.slice(th.start, th.end)), Anchor.normalize(quote));
  // …and so does the extension's own matching, over the text of the new copy
  const newRaw = L.rawOf(L.parseSections(store.readSnapshot(key)).sections[0]);
  const r = Anchor.locate(newRaw, { quote: a.quote, prefix: a.prefix, suffix: a.suffix });
  assert.equal(r.ok, true);
  assert.equal(Anchor.normalize(newRaw.slice(r.start, r.end)), Anchor.normalize(quote));
  // a thread made on the new copy by the hub is cut the way the extension cuts it
  const b = lib2.bind(key, { section: 1, quote: 'held the morning light', start: 0 });
  assert.equal(b.ok, true);
  assert.equal(b.anchor.chapter_no, 1);
});

test('a thread keeps its chapter when a long chapter is split into parts', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `Line ${i} ${'y'.repeat(80)} unique${i}`);
  const html = '<section data-bfp-n="3"><h2>Big</h2>' + lines.map(l => `<p>${l}</p>`).join('') + '</section>';
  const URL_ = 'bfp-book://isbn/9780000000104';
  const page = store.upsertPage({ url: URL_, title: 'Parts', kind: 'book' });
  store.saveSnapshot(page.url, html);
  const key = store.pageKey(URL_);
  const q = 'unique1900';
  const span = Anchor.findSpans(lines.join('\n'), q)[0];
  const a = Anchor.buildAnchor(lines.join('\n'), span.start, span.end);
  store.addThread(page, { quote: a.quote, prefix: a.prefix, suffix: a.suffix, text: 'n', author: 'owner', section: 'Big', chapter_no: 3 });
  store.savePage(page);
  const lib = L.createLibrary({ store });
  const d = lib.doc(key);
  assert.ok(d.sections.length >= 3);
  assert.equal(d.sections[0].n, 3, 'the first part keeps the chapter number');
  const holder = d.sections.find(s => s.open);
  assert.ok(holder && holder.n !== 3, 'the comment is counted on the part that holds its words');
  const s = lib.section(key, holder.n);
  assert.equal(s.threads[0].anchored, true);
});

// ---- the companion's door: POST /snapshot takes a whole novel, and an article still has its small limit ------------
import { createHarness, GET, POST } from './harness.mjs';
const h = createHarness({ server: path.join(here, '..', 'server.mjs'), tag: 'epubtext', waitMs: 8000 });
test('POST /snapshot: a book of 8 MB of text is stored whole; an article of that size is still refused', async t => {
  const root = h.tmp('root');
  fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
  const srv = await h.startServer({ root, args: ['--no-agents'] });
  t.after(() => h.cleanup());
  const base = srv.base;
  const URL_ = 'bfp-book://isbn/9780306406157';
  assert.equal((await POST(base, '/page', { url: URL_, title: 'Long', site: 'book', kind: 'book' })).status, 200);
  const para = '<p>' + 'The harbour was quiet and the lamps burned low. '.repeat(20) + '</p>';
  const html = '<section data-bfp-n="1"><h2>Everything</h2>' + para.repeat(8800) + '</section>';
  assert.ok(html.length > 8 * 1024 * 1024);
  const r = await POST(base, '/snapshot', { url: URL_, html, sig: A.BOOK_SNAPSHOT_VERSION + ':x' });
  assert.equal(r.status, 200);
  assert.equal(r.json.stored, true);
  const key = store.pageKey(URL_);
  const onDisk = fs.readFileSync(path.join(root, '.botference', 'plugin', 'snapshots', key + '.html'), 'utf8');
  assert.ok(onDisk.length >= html.length, 'whole');
  assert.ok(onDisk.includes('data-bfp-n="1"'), 'the chapter number is kept');
  const A2 = 'https://example.test/long';
  await POST(base, '/page', { url: A2, title: 'An article', site: 'example.test' });
  const art = await POST(base, '/snapshot', { url: A2, html });
  assert.equal(art.json.stored, false, 'an article keeps its 2 MiB limit');
});
