// epub.test.mjs — the EPUB reader, everything of it that runs without a browser.
//
//   node --test test/epub.test.mjs
//
// The book under test is built HERE, in memory, out of invented words: a tiny
// synthetic EPUB, zipped with the vendored fflate. No real book, and no text
// from one, is ever in this repository.
//
// Layers: parsing (container → OPF → spine, nav and NCX), the viewer's one list
// of modes, the sanitiser (what is never copied), identity (one record per
// BOOK), the chapter on a thread, the adapter (chapter, snapshot cap), the
// export's citation, and that a book can never be "answered" as a web page.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-epubtest-'));
const fflate = require(path.join(here, '..', 'extension', 'vendor', 'fflate', 'fflate.min.js'));
const E = require(path.join(here, '..', 'extension', 'epub', 'epub.js'));
const A = require(path.join(here, '..', 'extension', 'adapters.js'));
const { DOMParser, parseHTML } = require('linkedom');
const store = await import('../store.mjs');
const { renderNote } = await import('../export.mjs');
const N = await import('../blyg-note.mjs');
const { canRespond } = await import('../note-quotes.mjs');

const sha = s => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const enc = s => new TextEncoder().encode(s);

// ---- a tiny synthetic book -------------------------------------------------
const XH = (body, head = '') => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>x</title>${head}</head><body>${body}</body></html>`;
function makeBook({ identifier = '9780306406157', uniqueId = 'bid', title = 'The Quiet Orchard', creators = ['Rowan, Ada'], nav = true, extraSpine = '' } = {}) {
  const files = {
    'mimetype': enc('application/epub+zip'),
    'META-INF/container.xml': enc('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OPS/book.opf': enc(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="${uniqueId}" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>${title}</dc:title>${creators.map(c => `<dc:creator>${c}</dc:creator>`).join('')}
      <dc:identifier id="bid">${identifier}</dc:identifier><dc:language>en</dc:language><dc:date>2001</dc:date></metadata>
      <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
      <item id="c1" href="text/one.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/two.xhtml" media-type="application/xhtml+xml"/>
      <item id="c3" href="text/three%20b.xhtml" media-type="application/xhtml+xml"/><item id="img" href="img/pic.png" media-type="image/png"/>
      <item id="css" href="s.css" media-type="text/css"/></manifest>
      <spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/><itemref idref="css"/>${extraSpine}</spine></package>`),
    'OPS/nav.xhtml': enc(XH(`<nav epub:type="toc"><ol><li><a href="text/one.xhtml">Chapter One: Roots</a><ol><li><a href="text/one.xhtml#s1">A sub-heading</a></li></ol></li>
      <li><a href="text/two.xhtml#a">Part A</a></li><li><a href="text/two.xhtml#b">Part B</a></li></ol></nav>`)),
    'OPS/toc.ncx': enc('<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint><navLabel><text>NCX One</text></navLabel><content src="text/one.xhtml"/></navPoint></navMap></ncx>'),
    'OPS/text/one.xhtml': enc(XH(`<h1 id="top">Roots</h1><p>The orchard was quiet in the early morning.</p><h2 id="s1">Branches</h2>
      <p>A <em>fig</em> tree <a href="two.xhtml#a">leaned</a> over the <a href="http://example.test/x">wall</a>.<a epub:type="noteref" href="#n1">1</a></p>
      <p id="n1">A note.</p><img src="../img/pic.png" alt="a drawing"/><img src="http://evil.test/x.png" alt="remote"/><img src="../img/missing.png" alt="gone"/>`,
    '<link rel="stylesheet" href="../s.css"/><style>p{color:red}</style><script>alert(1)</script>')),
    'OPS/text/two.xhtml': enc(XH(`<h2 id="a">Part A</h2><p>The second chapter begins with Part A and its own words.</p><h2 id="b">Part B</h2><p>And Part B follows, still the same file.</p>`)),
    'OPS/text/three b.xhtml': enc(XH('<p>No heading here, only words about plums.</p>')),
    'OPS/img/pic.png': new Uint8Array([137, 80, 78, 71]),
    'OPS/s.css': enc('p{}'),
  };
  return fflate.zipSync(files);
}
const open = (bytes = makeBook()) => E.readBook(bytes, { fflate, DOMParser });

test('parses container → OPF → spine, metadata, and the contents', () => {
  const b = open();
  assert.equal(b.meta.title, 'The Quiet Orchard');
  assert.deepEqual(b.meta.authors, ['Rowan, Ada']);
  assert.equal(b.meta.authorLine, 'Ada Rowan', 'a "Last, First" name is read as First Last');
  assert.deepEqual(b.meta.spine.map(s => s.href), ['OPS/text/one.xhtml', 'OPS/text/two.xhtml', 'OPS/text/three b.xhtml'],
    'the spine is in order, percent-decoded, and keeps only documents (the css item is dropped)');
  assert.equal(b.meta.navPath, 'OPS/nav.xhtml');
  assert.deepEqual(b.toc.map(t => [t.title, t.path, t.frag, t.level]), [
    ['Chapter One: Roots', 'OPS/text/one.xhtml', '', 0], ['A sub-heading', 'OPS/text/one.xhtml', 's1', 1],
    ['Part A', 'OPS/text/two.xhtml', 'a', 0], ['Part B', 'OPS/text/two.xhtml', 'b', 0]]);
});

test('falls back to toc.ncx when there is no nav document', () => {
  const zip = fflate.unzipSync(makeBook());
  const opf = new TextDecoder().decode(zip['OPS/book.opf']).replace(' properties="nav"', '');
  zip['OPS/book.opf'] = enc(opf);
  const b = open(fflate.zipSync(zip));
  assert.deepEqual(b.toc.map(t => t.title), ['NCX One']);
});

test('chapter titles: contents entry, else heading, else the previous chapter, else a number', () => {
  const b = open();
  const heads = { 0: 'Roots', 1: 'Part A', 2: '' };
  const ch = E.chapterList(b.meta.spine, b.toc, i => heads[i]);
  assert.deepEqual(ch.map(c => c.title), ['Chapter One: Roots', 'Part A', 'Part A'], 'the third has no entry and no heading: it continues the second');
  assert.equal(E.chapterList([{ href: 'a' }], [], () => '')[0].title, 'Section 1');
  assert.deepEqual(ch.map(c => c.href), b.meta.spine.map(s => s.href));
  // a file holding two top-level entries keeps both as marks
  assert.deepEqual([...b.marks.get('OPS/text/two.xhtml')].map(m => m.title), ['Part A', 'Part B']);
});

test('refuses a non-book and DRM, and a zip bomb by its declared size', () => {
  assert.throws(() => E.readBook(fflate.zipSync({ 'a.txt': enc('hi') }), { fflate, DOMParser }), /not an EPUB/);
  const zip = fflate.unzipSync(makeBook());
  zip['META-INF/encryption.xml'] = enc('<encryption><EncryptedData/></encryption>');
  zip['META-INF/rights.xml'] = enc('<rights xmlns="http://ns.adobe.com/adept"/>');
  assert.throws(() => E.readBook(fflate.zipSync(zip), { fflate, DOMParser }), e => e.drm === true);
});

test('paths: relative, parent, percent-encoded, absolute urls are not paths', () => {
  assert.deepEqual(E.resolvePath('OPS/text/one.xhtml', '../img/a%20b.png#x'), { path: 'OPS/img/a b.png', frag: 'x' });
  assert.deepEqual(E.resolvePath('OPS/x.opf', 'a/./b.xhtml'), { path: 'OPS/a/b.xhtml', frag: '' });
  assert.equal(E.resolvePath('a/b', 'http://x.test/y'), null);
  assert.equal(E.resolvePath('a/b', 'javascript:alert(1)'), null);
  assert.equal(E.resolvePath('a/b', '../../../../etc/passwd').path, 'etc/passwd', 'climbing past the root stays inside the zip');
});

// ---- the viewer's modes ----------------------------------------------------
test('modes: one list, one field, one move, and an illegal move is refused', () => {
  const seen = [];
  const m = E.createModes((to, from) => seen.push(from + '>' + to));
  assert.equal(m.mode, 'choose');
  assert.throws(() => m.move('ready'), /illegal move choose → ready/);
  assert.throws(() => m.move('nonsense'), /unknown mode/);
  for (const to of ['opening', 'parsing', 'rendering', 'ready']) m.move(to);
  assert.equal(m.mode, 'ready');
  assert.throws(() => m.move('choose'), /illegal/, 'a book on screen is never swapped for another in place');
  assert.deepEqual(seen, ['choose>opening', 'opening>parsing', 'parsing>rendering', 'rendering>ready']);
  const f = E.createModes();
  f.move('opening'); f.move('failed'); f.move('choose');
  assert.equal(f.mode, 'choose', 'failed has exactly one way out');
  for (const from of E.MODES) for (const to of E.MODES) {
    const x = E.createModes();
    // walk to `from` by the legal path, then try `to`
    const path = { choose: [], opening: ['opening'], parsing: ['opening', 'parsing'], rendering: ['opening', 'parsing', 'rendering'], ready: ['opening', 'parsing', 'rendering', 'ready'], failed: ['opening', 'failed'] }[from];
    path.forEach(p => x.move(p));
    const legal = E.MOVES[from].includes(to);
    if (legal) x.move(to); else assert.throws(() => x.move(to));
  }
});

// ---- the sanitiser ---------------------------------------------------------
function sanitized(bytes = makeBook(), i = 0) {
  const b = open(bytes);
  const { document } = parseHTML('<html><body></body></html>');
  const urls = [];
  const r = E.sanitizeChapter(b.doc(i), { document, index: i, path: b.meta.spine[i].href,
    assetUrl: p => { urls.push(p); return b.files.get(p) ? 'blob:fake/' + p : ''; }, spineIndex: b.spineIndex });
  return { r, urls, html: r.root.outerHTML };
}
test('sanitiser: scripts, styles, links to css, remote and missing images never come through', () => {
  const { html, urls, r } = sanitized();
  assert.ok(!/<script|<style|<link|alert\(1\)|color:red|evil\.test|missing/i.test(html), html);
  assert.ok(/<img[^>]+src="blob:fake\/OPS\/img\/pic\.png"/.test(html), 'a picture inside the zip is kept, as a blob url');
  assert.deepEqual(urls, ['OPS/img/pic.png', 'OPS/img/missing.png'].filter(u => urls.includes(u)).sort().reverse().sort((a, b) => urls.indexOf(a) - urls.indexOf(b)));
  assert.ok(!/ style=| class="(?!bfp-chapter)|onclick|epub:type/.test(html));
  assert.equal(r.heading, 'Roots');
  assert.match(r.text, /The orchard was quiet/);
});
test('sanitiser: links — external ones open in a new tab, in-book ones become in-page, nothing else stays a link', () => {
  const { html } = sanitized();
  assert.match(html, /<a [^>]*href="http:\/\/example\.test\/x"[^>]*>wall<\/a>/);
  assert.match(html, /<a [^>]*target="_blank"[^>]*>wall/);
  assert.match(html, /<a [^>]*rel="noopener noreferrer"[^>]*>wall/);
  assert.match(html, /<a href="#bk1-a">leaned<\/a>/, 'a link to another chapter is a link to its section and id');
  assert.match(html, /<a href="#bk0-n1">1<\/a>/, 'a footnote link stays in this chapter');
  assert.match(html, /id="bk0-n1"/, 'ids are prefixed with the chapter so two chapters cannot collide');
});
test('sanitiser: hostile markup is flattened, whatever the attribute or scheme', () => {
  const evil = fflate.unzipSync(makeBook());
  evil['OPS/text/one.xhtml'] = enc(XH(`<p onclick="x()" style="x" id="p">hi <a href="javascript:alert(1)">js</a> <a href="data:text/html,x">d</a>
    <a href="file:///etc/passwd">f</a> <iframe src="http://x.test"></iframe><object data="x"></object><form action="x"><input value="v"/></form>
    <svg onload="x()"><script>1</script><circle/></svg><svg><image xlink:href="../img/pic.png"/></svg><math><mi>x</mi></math>
    <img src="data:text/html;base64,AAAA"/><img src="data:image/png;base64,AAAA" alt="ok" onerror="x"/><marquee>words stay</marquee><button>b</button></p>`));
  const { html } = sanitized(fflate.zipSync(evil));
  assert.ok(!/javascript|data:text|file:|iframe|object|<form|<input|onload|onerror|onclick|<svg|<math|<circle|<button|marquee|style=/i.test(html), html);
  assert.match(html, /words stay/);
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
  assert.match(html, /src="blob:fake\/OPS\/img\/pic\.png"/, 'a cover drawn as an svg <image> becomes a plain <img>');
});
test('sanitiser: <article>/<main> become divs (there is one <main> on the page, and no <article>)', () => {
  const z = fflate.unzipSync(makeBook());
  z['OPS/text/one.xhtml'] = enc(XH('<article><main><p>x</p></main></article>'));
  const { html } = sanitized(fflate.zipSync(z));
  assert.ok(!/<article|<main/.test(html));
});

// ---- identity --------------------------------------------------------------
test('identity: the ISBN, wherever the file lives and whatever it is called', async () => {
  const h = async s => sha(s);
  const a = await E.bookIdentity(open(makeBook({ identifier: 'urn:isbn:978-0-306-40615-7' })).meta, { sha256Hex: h });
  const b = await E.bookIdentity(open(makeBook()).meta, { sha256Hex: h });
  assert.equal(a.ident, 'bfp-book://isbn/9780306406157');
  assert.equal(b.ident, a.ident, 'the same book from another copy is the same record');
  assert.ok(A.isBookIdentUrl(a.ident) && E.isBookIdentUrl(a.ident));
  assert.equal(store.normUrl(a.ident), a.ident, 'normUrl leaves it alone');
  assert.equal(store.pageKey(a.ident), store.pageKey(b.ident));
  assert.equal(store.kindOf({ url: a.ident }), 'book');
});
test('identity: an invalid ISBN checksum is not an ISBN; a DOI or UUID is hashed; a placeholder falls through to the text', async () => {
  const h = async s => sha(s);
  const idOf = async (identifier, text) => E.bookIdentity(open(makeBook({ identifier })).meta, { sha256Hex: h, textOf: () => text });
  assert.equal((await idOf('9780306406158')).how, 'id', 'a bad checksum is not an ISBN: it is hashed as an ordinary identifier');
  assert.equal((await idOf('9780306406158')).ident, 'bfp-book://id/' + sha('id:9780306406158'));
  const u = await idOf('urn:uuid:123e4567-e89b-12d3-a456-426614174000');
  assert.equal(u.how, 'id');
  assert.equal(u.ident, 'bfp-book://id/' + sha('uuid:123e4567-e89b-12d3-a456-426614174000'));
  assert.equal((await idOf('doi:10.1234/abc.5')).ident, 'bfp-book://id/' + sha('doi:10.1234/abc.5'));
  const t = await idOf('1', ' some   words\nof the book ');
  assert.equal(t.how, 'text', 'a short identifier would be shared by different books');
  assert.equal(t.ident, 'bfp-book://text/' + sha('some words of the book'));
  assert.equal((await idOf('calibre')).ident, '', 'no identifier and no text: no identity, nothing filed');
  const zero = await idOf('urn:uuid:00000000-0000-0000-0000-000000000000', 'words here');
  assert.equal(zero.how, 'text', 'a nil uuid is a placeholder');
  assert.equal(A.isBookIdentUrl('bfp-book://isbn/9780306406157'), true);
  assert.equal(A.isBookIdentUrl('file:///Users/x/book.epub'), false, 'a path is never an identity');
});
test('identity: an ISBN is preferred over a uuid, so a re-converted copy is still the same book', async () => {
  const meta = { uniqueId: 'u', identifiers: [{ id: 'u', value: 'urn:uuid:123e4567-e89b-12d3-a456-426614174000' }, { id: '', value: '9780306406157' }] };
  assert.equal(E.identifierKey(meta).kind, 'isbn');
});
test('the shared place: the newer write wins, a place only one side has is that one, a place outside the book is none', () => {
  const L = (chapter, frac, at) => ({ chapter, frac, at });
  const S = (section, frac, iso) => ({ section, frac, at: iso });
  assert.deepEqual(E.placeWins(L(3, 0.4, Date.parse('2026-12-08T10:00:00Z')), S(5, 0.1, '2026-12-08T11:00:00Z'), 10), { chapter: 4, frac: 0.1, at: Date.parse('2026-12-08T11:00:00Z'), from: 'shared' });
  assert.equal(E.placeWins(L(3, 0.4, Date.parse('2026-12-08T12:00:00Z')), S(5, 0.1, '2026-12-08T11:00:00Z'), 10).from, 'local');
  assert.equal(E.placeWins(null, S(1, 0, '2026-12-08T11:00:00Z'), 10).chapter, 0);
  assert.equal(E.placeWins(L(2, 0.5, 5), null, 10).from, 'local');
  assert.equal(E.placeWins(L(12, 0.5, 5), S(11, 0, '2026-12-08T11:00:00Z'), 10), null);
  assert.equal(E.placeWins(L(2, 0.5, 5), S(0, 0, '2026-12-08T11:00:00Z'), 10).from, 'local', 'section is 1-based: 0 is no place');
  assert.equal(E.placeWins(null, S(2, 0.5, 'not a date'), 10), null);
  assert.equal(E.placeWins(null, null, 10), null);
});
test('reading position: remembered per book, bounded, and ignored when the book has changed shape', () => {
  let m = {};
  m = E.rememberPosition(m, 'bfp-book://isbn/1', { chapter: 3, frac: 0.4 }, 10);
  assert.deepEqual(E.savedPosition(m, 'bfp-book://isbn/1', 10), { chapter: 3, frac: 0.4 });
  assert.equal(E.savedPosition(m, 'bfp-book://isbn/1', 3), null, 'a chapter that no longer exists is not restored');
  assert.equal(E.savedPosition(m, 'bfp-book://isbn/2', 10), null);
  for (let i = 0; i < 6; i++) m = E.rememberPosition(m, 'k' + i, { chapter: 0, frac: 2 }, 100 + i, 4);
  assert.equal(Object.keys(m).length, 4);
  assert.equal(m.k5.frac, 1);
});

// ---- the viewer address, the adapter ---------------------------------------
test('adapter: the viewer address, with and without a source; the record is the book, never the viewer', () => {
  const base = 'chrome-extension://abc/epub/viewer.html';
  assert.deepEqual(A.bookViewerSrc(base), { src: '' });
  assert.deepEqual(A.bookViewerSrc(base + '?src=' + encodeURIComponent('file:///x/b.epub')), { src: 'file:///x/b.epub' });
  assert.deepEqual(A.bookViewerSrc(base + '#raw=https://h.test/b.epub?a=1&b=2'), { src: 'https://h.test/b.epub?a=1&b=2' });
  assert.equal(A.bookViewerSrc('chrome-extension://abc/pdf/viewer.html'), null);
  const ad = A.pick(base, { identity: 'bfp-book://isbn/9780306406157', book: { title: 'T', authorLine: 'A B', authors: ['B, A'], identifier: '9780306406157' } });
  assert.equal(ad.name, 'book'); assert.equal(ad.kind, 'book');
  assert.equal(ad.identityHref, 'bfp-book://isbn/9780306406157');
  assert.equal(ad.site, 'book');
  assert.deepEqual(ad.articleMeta(), { title: 'T', author: 'A B', published: '' });
  assert.equal(A.pick(base, { identity: 'file:///x/b.epub' }).identityHref, '', 'only a book identity is accepted; a path is refused');
  assert.equal(ad.capabilities.strike, false);
});

function mount(bytes = makeBook()) {
  const b = open(bytes);
  const { document } = parseHTML('<html><body><main id="doc"></main></body></html>');
  const host = document.getElementById('doc');
  const done = b.meta.spine.map((s, i) => E.sanitizeChapter(b.doc(i), { document, index: i, path: s.href, assetUrl: () => '', spineIndex: b.spineIndex }));
  const chapters = E.chapterList(b.meta.spine, b.toc, i => done[i].heading);
  done.forEach(d => host.appendChild(d.root));
  const marks = {};
  chapters.forEach(c => { const l = b.marks.get(c.href); if (l) marks[c.index] = l.map(e => ({ id: 'bk' + c.index + '-' + e.frag, title: e.title })); });
  return { b, document, chapters, book: { title: 'T', chapters: chapters.map(c => ({ index: c.index, href: c.href, title: c.title })), marks } };
}
test('adapter: a passage knows its chapter (title, number, spine href), and a file with several entries says which', () => {
  const { document, book } = mount();
  const p1 = [...document.getElementsByTagName('p')].find(p => /orchard/.test(p.textContent));
  assert.deepEqual(A.pick('chrome-extension://a/epub/viewer.html', { identity: 'bfp-book://isbn/9780306406157', book }).whereOf(p1.firstChild),
    { section: 'Chapter One: Roots', chapter_no: 1, chapter_href: 'OPS/text/one.xhtml' });
  const ad = A.pick('chrome-extension://a/epub/viewer.html', { identity: 'bfp-book://isbn/9780306406157', book });
  const pa = [...document.getElementsByTagName('p')].find(p => /Part A and/.test(p.textContent));
  const pb = [...document.getElementsByTagName('p')].find(p => /Part B follows/.test(p.textContent));
  assert.equal(ad.whereOf(pa.firstChild).section, 'Part A');
  assert.equal(ad.whereOf(pb.firstChild).section, 'Part B');
  assert.equal(ad.whereOf(pb.firstChild).chapter_no, 2);
  assert.equal(ad.whereOf(document.body), null, 'outside any chapter: nothing to say');
});
test('adapter: the snapshot is per chapter, and a long book is capped under what the companion accepts', async () => {
  const { document, book } = mount();
  const chs = A.bookChaptersFromDom(document, book);
  const snap = A.bookSnapshotHtml(chs);
  assert.match(snap, /<section data-bfp-n="1"><h2>Chapter One: Roots<\/h2><p>/, 'a heading carries the contents title (no "Section N:" where there is one), its chapter number beside');
  assert.match(snap, /The orchard was quiet in the early morning\./);
  assert.ok(!/Truncated/.test(snap));
  const { sanitizeArticle, SNAPSHOT_MAX } = await import('../sanitize.mjs');
  assert.equal(sanitizeArticle(snap).tooBig, false);
  // a book far past the limit
  const line = 'x'.repeat(200) + ' é & <b>';
  const huge = Array.from({ length: 60 }, (_, i) => ({ index: i, title: 'Chapter ' + i, lines: Array(300).fill(line) }));
  assert.ok(!/Truncated/.test(A.bookSnapshotHtml(huge)), 'a book of 4 MB is saved whole (the cap used to be 1.2 MB)');
  const capped = A.bookSnapshotHtml(huge, 1200000);
  assert.ok(capped.length <= 1200000 + 200, 'under the cap: ' + capped.length);
  assert.match(capped, /<h2>Truncated<\/h2>/);
  assert.match(capped, /stops here[^<]*NOT in this copy/, 'and says plainly that the copy stops there');
  const r = sanitizeArticle(capped);
  assert.equal(r.tooBig, false, 'and the companion\'s own sanitiser keeps all of it');
  assert.ok(Buffer.byteLength(r.html) < SNAPSHOT_MAX);
  assert.ok(!/<b>/.test(capped), 'text is escaped');
  const ad = A.pick('chrome-extension://a/epub/viewer.html', { identity: 'bfp-book://isbn/9780306406157', book, doc: document });
  globalThis.window = { __BFP_BOOK_CURRENT: 1 };
  try {
    const text = await ad.articleText();
    assert.match(text, /^\[chapter: Part A\]/, 'the inline context is the chapter in view');
    assert.ok(text.length <= A.TEXT_LIMIT);
  } finally { delete globalThis.window; }
});

// ---- the record ------------------------------------------------------------
const IDENT = 'bfp-book://isbn/9780306406157';
function bookPage() {
  const p = store.upsertPage({ url: IDENT, title: 'The Quiet Orchard', site: 'book', kind: 'book', file_name: 'orchard.epub',
    article_meta: { title: 'The Quiet Orchard', author: 'Ada Rowan' },
    book: { authors: ['Rowan, Ada'], identifier: '9780306406157', junk: 'x' } });
  return p;
}
test('record: one page per book, with its title, authors and identifier; kind book', () => {
  const p = bookPage();
  assert.equal(p.kind, 'book');
  assert.equal(p.url, IDENT);
  assert.deepEqual(p.book, { authors: ['Rowan, Ada'], identifier: '9780306406157' });
  assert.equal(p.article_meta.author, 'Ada Rowan');
  assert.equal(p.file_name, 'orchard.epub');
  const again = store.upsertPage({ url: IDENT, title: 'The Quiet Orchard', kind: 'book', file_name: 'copy-of-orchard (2).epub' });
  assert.equal(again.threads.length, 0);
  assert.equal(store.pageKey(again.url), store.pageKey(IDENT), 'a second copy of the file is the same record');
  assert.deepEqual(again.book, p.book);
});
test('record: a thread carries its chapter — title as the § line, number, spine href', () => {
  const page = store.readPage(IDENT) || bookPage();
  const t = store.addThread(page, { quote: 'The orchard was quiet', prefix: '', suffix: ' in the early', text: 'nice', author: 'owner',
    section: 'Chapter One: Roots', chapter_no: 1, chapter_href: 'OPS/text/one.xhtml' });
  assert.equal(t.section, 'Chapter One: Roots');
  assert.equal(t.chapter_no, 1);
  assert.equal(t.chapter_href, 'OPS/text/one.xhtml');
  const plain = store.addThread(page, { quote: 'x y z', text: 'c', author: 'owner' });
  assert.ok(!('chapter_no' in plain) && !('chapter_href' in plain), 'a thread without a chapter is what it always was');
  const junk = store.addThread(page, { quote: 'a b', text: 'c', author: 'owner', chapter_no: -4, chapter_href: 12 });
  assert.ok(!('chapter_no' in junk) && !('chapter_href' in junk));
  assert.deepEqual(store.whereParts(t), ['§ Chapter One: Roots'], 'the drawer\'s § line shows the chapter');
  store.savePage(page);
});

// ---- exports ---------------------------------------------------------------
test('export: a book is cited by title, author and chapter, and names itself in the front matter', () => {
  const page = store.readPage(IDENT) || bookPage();
  if (!page.threads.length) store.addThread(page, { quote: 'The orchard was quiet', text: 'nice', author: 'owner', section: 'Chapter One: Roots' });
  const note = renderNote(page, { author: 'owner' }, new Date('2026-12-08T00:00:00Z'));
  assert.match(note, /\nbook: "The Quiet Orchard"\n/);
  assert.match(note, /\nauthor: "Ada Rowan"\n/);
  assert.match(note, /\nfile: .*\.epub\n/);
  assert.match(note, /> The orchard was quiet\n> — The Quiet Orchard, Ada Rowan, Chapter One: Roots/);
  assert.ok(!/ \(§ /.test(note), 'not the web-page "(§ heading)" shape');
  assert.ok(!/blyg_stub_of/.test(note), 'no response stub for a book');
  assert.ok(!/file:\/\/\/|\/Users\//.test(note), 'no path anywhere');
});
test('export: a web page is exactly what it was', () => {
  const page = { url: 'https://news.example.test/a', title: 'T', site: 'news.example.test', kind: 'article',
    threads: [{ id: 't1', quote: 'Some words', section: 'Heading', msgs: [{ author: 'owner', ts: '2026-12-01T00:00:00Z', text: 'hm' }] }], page_chat: [] };
  const note = renderNote(page, { author: 'owner' }, new Date('2026-12-08T00:00:00Z'));
  assert.match(note, /> Some words\n> \(§ Heading\)/);
  assert.ok(!/^book:/m.test(note));
});

// ---- a book is not answerable ----------------------------------------------
const mine = (text) => ({ author: 'owner', ts: '2026-11-22T10:00:00Z', text, provenance: 'owner-typed' });
test('a book (or a file: address) is never answerable: no web "In response to" stub', () => {
  const page = store.readPage(IDENT) || bookPage();
  assert.equal(canRespond(page), false);
  assert.equal(canRespond({ url: 'file:///x/book.epub' }), false);
  assert.equal(N.stubOfPage({ ...page, export_response: 'response' }), null, 'even when the reader asks for one');
  assert.equal(N.stubOfPage(page), null);
  assert.equal(N.stubOfPage({ url: 'file:///x/book.epub', export_response: 'response', threads: [{ quote: 'q' }] }), null);
});
test('a short post quoting a book cites it and links no address', () => {
  const page = { ...(store.readPage(IDENT) || bookPage()), export_response: 'response' };
  const t = { id: 't9', quote: 'The orchard was quiet', section: 'Chapter One: Roots', msgs: [mine('A thought about the orchard.')] };
  const r = N.renderShortNote({ page, threads: [t], home: {}, now: new Date('2026-12-08T00:00:00Z'), slug: 'orchard-thought' });
  assert.ok(r.ok !== false, JSON.stringify(r).slice(0, 300));
  const text = r.text || r.note || '';
  assert.match(text, /The orchard was quiet/);
  assert.match(text, /— The Quiet Orchard, Ada Rowan, Chapter One: Roots/);
  assert.ok(!/bfp-book|file:\/\/|blyg_stub_of|In response to/i.test(text), text);
});

test('a book on this disk opens by webNavigation, with no new warning and no options-page link', () => {
  const ext = path.join(here, '..', 'extension');
  const man = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  assert.ok(man.permissions.includes('webNavigation'));
  assert.ok(!man.permissions.includes('downloads'));
  assert.equal(man.version, '1.3.10');
  const bg = fs.readFileSync(path.join(ext, 'background.js'), 'utf8');
  assert.match(bg, /webNavigation\.onBeforeNavigate\.addListener/);
  assert.match(bg, /looksLocalEpubUrl\(url\)\) \{\s*chrome\.tabs\.update\(tab\.id, \{ url: bookViewerUrlFor/);   // the toolbar button
  assert.ok(!/id="openbook"/.test(fs.readFileSync(path.join(ext, 'options.html'), 'utf8')));
  assert.ok(A.bookViewerSrc('chrome-extension://x/epub/viewer.html?src=' + encodeURIComponent('file:///a/b.epub')).src === 'file:///a/b.epub');
});
