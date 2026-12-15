// library-public-shelf.test.mjs — what the companion does for the owner's PUBLIC shelf (hub-library.mjs setVisibility, library-cover.mjs,
// the signed routes `library-visibility` and `library-cover`): the mark is one field with one named list and a refusing setter; only a marked
// item is listed as marked and only a marked item's picture is given; a book's cover comes out of its EPUB (read with node:zlib alone) and a
// paper's from its saved first page; a picture is made smaller and let through only as a raster.
//
//   node test/library-public-shelf.test.mjs
//
// Invented records only (example names). No model is called; nothing leaves this machine.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHarness, POST } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import { epubCover, readZip, sniff, createCovers } from '../library-cover.mjs';
import { VISIBILITIES, DEFAULT_VISIBILITY, webAddress } from '../hub-library.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(TEST, '..', 'server.mjs');
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: SERVER, tag: 'hubshelf', waitMs: 20000 });
const Adapters = createRequire(import.meta.url)('../extension/adapters.js');

// ---- small things made here: a real PNG, and an EPUB (a zip) around it ----
const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const t = Buffer.from(type), len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = []; for (let y = 0; y < h; y++) { rows.push(Buffer.from([0])); rows.push(Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
function zip(files) {   // [name, Buffer, 'stored'|'deflate'][]
  const parts = [], cd = []; let off = 0;
  for (const [name, data, how] of files) {
    const comp = how === 'stored' ? data : zlib.deflateRawSync(data), n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(how === 'stored' ? 0 : 8, 8); lh.writeUInt32LE(crc(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(how === 'stored' ? 0 : 8, 10); ch.writeUInt32LE(crc(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, n, comp); cd.push(ch, n); off += 30 + n.length + comp.length;
  }
  const cdBuf = Buffer.concat(cd), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
const COVER = png(60, 90, [200, 40, 40]);
const epub = (opf, extra = []) => zip([['mimetype', Buffer.from('application/epub+zip'), 'stored'],
  ['META-INF/container.xml', Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'), 'deflate'],
  ['OEBPS/content.opf', Buffer.from(opf), 'deflate'], ['OEBPS/images/front.png', COVER, 'deflate'], ['OEBPS/images/other.png', png(8, 8, [1, 2, 3]), 'stored'], ...extra]);
const OPF3 = '<package><manifest><item id="a" href="images/other.png" media-type="image/png"/><item id="c" href="images/front.png" media-type="image/png" properties="cover-image"/></manifest></package>';
const OPF2 = '<package><metadata><meta name="cover" content="cv"/></metadata><manifest><item id="a" href="images/other.png" media-type="image/png"/><item id="cv" href="images/front.png" media-type="image/png"/></manifest></package>';

await test('an EPUB 3 and an EPUB 2 give their own cover; a zip with none, a damaged one and a non-image give nothing', () => {
  assert.deepEqual(epubCover(epub(OPF3)), COVER);
  assert.deepEqual(epubCover(epub(OPF2)), COVER);
  assert.equal(epubCover(epub('<package><manifest><item id="a" href="images/other.png" media-type="image/png"/></manifest></package>')), null);
  assert.equal(epubCover(Buffer.from('not a zip at all, but long enough to look like one')), null);
  assert.equal(epubCover(epub(OPF3).subarray(0, 120)), null);
  assert.equal(epubCover(zip([['META-INF/container.xml', Buffer.from('<rootfile full-path="p.opf"/>'), 'stored'], ['p.opf', Buffer.from('<package><manifest><item id="c" href="x.png" media-type="image/png" properties="cover-image"/></manifest></package>'), 'stored'], ['x.png', Buffer.from('<svg onload="x()"></svg> not a raster'), 'stored']])), null, 'only a raster is let through');
  assert.deepEqual(readZip(epub(OPF3)).names().sort().slice(0, 2), ['META-INF/container.xml', 'OEBPS/content.opf']);
  assert.equal(sniff(COVER), 'png');
  // a path that climbs out of the book is not followed
  assert.equal(epubCover(zip([['META-INF/container.xml', Buffer.from('<rootfile full-path="p.opf"/>'), 'stored'], ['p.opf', Buffer.from('<package><manifest><item id="c" href="../../etc/x.png" media-type="image/png" properties="cover-image"/></manifest></package>'), 'stored']])), null);
});

const PUBLIC = 'companion.example.com';
const root = tmp('shelf');
const books = path.join(root, 'books');
fs.mkdirSync(books, { recursive: true });
fs.writeFileSync(path.join(books, 'invented-book.epub'), epub(OPF3));
fs.writeFileSync(path.join(books, 'plain-book.epub'), epub('<package><manifest/></package>'));
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', library_books_dir: books }));
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000' };
const srv = await startServer({ root, args: ['--hosted'], env });
const S = srv.base;
{ const out = []; assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: s => out.push(s) }), 0, out.join('\n')); }
const key = () => L.readLinkKey(SECRETS).key;
function send(route, body, { sign = true } = {}) {
  const p = `/hub-link/${route}`;
  const text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...(sign ? L.signedHeaders(key(), p, text) : {}) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}
const BOOK_URL = 'bfp-book://isbn/9780000000011', PLAIN_URL = 'bfp-book://isbn/9780000000012', PDF_URL = `bfp-pdf://text/${'cd'.repeat(32)}`, PDF2_URL = 'https://papers.example.test/never-opened.pdf';
let keys = {};
await test('seed: two books (one with a cover in its EPUB, one without), two papers (one with its first page saved)', async () => {
  await POST(S, '/page', { url: BOOK_URL, title: 'An Invented Book', kind: 'book', file_name: 'invented-book.epub', article_meta: { author: 'A. Writer', published: '2011-03-04' } });
  await POST(S, '/snapshot', { url: BOOK_URL, html: Adapters.bookSnapshotHtml([{ index: 0, title: 'One', lines: ['Some invented words.'] }]) });
  await POST(S, '/page', { url: PLAIN_URL, title: 'A Plain Book', kind: 'book', file_name: 'plain-book.epub', article_meta: { author: 'B. Writer' } });
  await POST(S, '/snapshot', { url: PLAIN_URL, html: Adapters.bookSnapshotHtml([{ index: 0, title: 'One', lines: ['More invented words.'] }]) });
  await POST(S, '/page', { url: PDF_URL, title: 'An Invented Paper', kind: 'pdf' });
  await POST(S, '/snapshot', { url: PDF_URL, html: Adapters.pdfSnapshotHtml([{ page: 1, lines: ['Abstract. Invented.'] }]) });
  assert.equal((await POST(S, '/page-image', { url: PDF_URL, page: 1, data: png(120, 160, [20, 90, 160]).toString('base64') })).json.stored, true);
  await POST(S, '/page', { url: PDF2_URL, title: 'A Paper Never Opened', kind: 'pdf' });
  await POST(S, '/snapshot', { url: PDF2_URL, html: Adapters.pdfSnapshotHtml([{ page: 1, lines: ['Abstract. Also invented.'] }]) });
  const all = (await send('library', {})).json.books;
  keys = { book: all.find(b => b.title === 'An Invented Book').key, plain: all.find(b => b.title === 'A Plain Book').key, paper: all.find(b => b.title === 'An Invented Paper').key, paper2: all.find(b => b.title === 'A Paper Never Opened').key };
});

await test('the mark is one field with a named list; nothing is marked by default; the setter refuses anything not on the list', async () => {
  assert.deepEqual([...VISIBILITIES], ['private', 'public']);
  assert.equal(DEFAULT_VISIBILITY, 'private');
  const all = (await send('library', {})).json.books;
  assert.ok(all.every(b => b.visibility === 'private'));
  assert.equal((await send('library-visibility', { key: keys.book })).json.visibility, 'private', 'no value given: which it is now');
  for (const bad of ['yes', true, 1, null, 'Public', '', ['public']]) assert.equal((await send('library-visibility', { key: keys.book, visibility: bad })).status, 400, JSON.stringify(bad));
  assert.equal((await send('library-visibility', { key: keys.book })).json.visibility, 'private', 'a refused move changed nothing');
  assert.equal((await send('library-visibility', { key: '0'.repeat(40), visibility: 'public' })).status, 404);
  assert.equal((await send('library-visibility', { key: '../x', visibility: 'public' })).status, 400);
  assert.equal((await send('library-visibility', { visibility: 'public' })).status, 400);
  assert.equal((await send('library-visibility', { key: keys.book, visibility: 'public' }, { sign: false })).status, 401, 'unsigned is refused');
});

await test('library-cover refuses an unmarked item, whatever its picture; the marked list names only marked items', async () => {
  for (const k of Object.values(keys)) assert.equal((await send('library-cover', { key: k })).status, 404, 'unmarked');
  assert.equal((await send('library', { visibility: 'public' })).json.books.length, 0);
  assert.equal((await send('library', { visibility: 'secret' })).status, 400);
  for (const k of [keys.book, keys.plain, keys.paper, keys.paper2]) assert.equal((await send('library-visibility', { key: k, visibility: 'public' })).json.visibility, 'public');
  assert.equal((await send('library-visibility', { key: keys.plain, visibility: 'private' })).json.visibility, 'private');
  assert.equal((await send('library-cover', { key: keys.plain })).status, 404, 'taken off again: refused again');
  assert.equal((await send('library-cover', { key: keys.plain, visibility: 'public' }, { sign: false })).status, 401, 'unsigned is refused');
});

await test('a marked book gives its EPUB\'s cover and a marked paper its first page, as small rasters; one with no picture says so', async () => {
  const list = (await send('library', { visibility: 'public' })).json.books;
  assert.deepEqual(list.map(b => b.title).sort(), ['A Paper Never Opened', 'An Invented Book', 'An Invented Paper']);
  assert.ok(list.every(b => b.visibility === 'public'));
  const book = list.find(b => b.title === 'An Invented Book'), paper = list.find(b => b.title === 'An Invented Paper'), none = list.find(b => b.title === 'A Paper Never Opened');
  assert.equal(book.year, 2011);
  assert.match(book.cover, /^[0-9a-f]{16}$/); assert.match(paper.cover, /^[0-9a-f]{16}$/);
  assert.equal(none.cover, undefined, 'no picture: no cover named');
  for (const [k, row] of [[keys.book, book], [keys.paper, paper]]) {
    const r = await send('library-cover', { key: k });
    assert.equal(r.status, 200, r.body);
    const bytes = Buffer.from(r.json.b64, 'base64');
    assert.ok(['png', 'jpg'].includes(sniff(bytes)), 'a raster');
    assert.ok(bytes.length < 700 * 1024);
    assert.equal(r.json.id, row.cover);
  }
  assert.equal((await send('library-cover', { key: keys.paper2 })).status, 404);
});

await test('a list asked without a mark filter carries each row\'s mark and never a picture; the same source gives the same picture name', async () => {
  const again = (await send('library', { visibility: 'public' })).json.books.find(b => b.title === 'An Invented Book').cover;
  const first = (await send('library-cover', { key: keys.book })).json.id;
  assert.equal(again, first);
  const plain = (await send('library', {})).json;
  assert.ok(plain.books.every(b => ['private', 'public'].includes(b.visibility)));
  assert.ok(!JSON.stringify(plain).includes('"b64"'));
});

await test('a marked paper with a real web address names it (for the owner\'s Read); a local upload, a book, and an unmarked list never do', async () => {
  const marked = (await send('library', { visibility: 'public' })).json.books;
  assert.equal(marked.find(b => b.title === 'A Paper Never Opened').source, PDF2_URL);
  for (const t of ['An Invented Paper', 'An Invented Book']) assert.equal(marked.find(b => b.title === t).source, undefined, t);
  assert.ok(!JSON.stringify((await send('library', {})).json).includes('papers.example.test'), 'an ordinary list never carries it');
  assert.ok(!JSON.stringify((await send('library', { kind: 'pdf' })).json).includes('papers.example.test'));
});

await test('webAddress: only a bare https address; credentials, other schemes, spaces, control characters and over-long ones give none', async () => {
  const w = webAddress;
  assert.equal(w('https://papers.example.test/a.pdf?x=1#p=2'), 'https://papers.example.test/a.pdf?x=1#p=2');
  for (const bad of ['http://a.example.test/a.pdf', 'https://u:p@a.example.test/a.pdf', 'bfp-pdf://text/' + 'a'.repeat(64), 'https://a.example.test/a b', 'https://a.example.test/a\u0001', `https://a.example.test/${'x'.repeat(2000)}`, '', null]) assert.equal(w(bad), '');
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });

// ---- the cover maker alone: changing the source remakes it; a source with no picture is remembered; an oversize original is dropped when it cannot be made small ----
await test('createCovers: remade when its source changes, same bytes same name, a failing shrink falls back only to a small original', async () => {
  const dir = tmp('covers'), booksDir = path.join(dir, 'b'); fs.mkdirSync(booksDir, { recursive: true });
  const rec = { kind: 'book', file_name: 'x.epub' };
  const store = { DIR: dir, readPageByKey: () => rec, kindOf: p => p.kind, findPageImage: () => '' };
  fs.writeFileSync(path.join(booksDir, 'x.epub'), epub(OPF3));
  let made = 0;
  const covers = createCovers({ store, dir, booksDir: () => booksDir, shrink: async b => { made += 1; return b; } });
  const key = 'a'.repeat(40);
  assert.equal(covers.knownId(key), null);
  const one = await covers.cover(key);
  assert.deepEqual(one.bytes, COVER); assert.equal(one.type, 'image/png');
  assert.equal(covers.knownId(key), one.id);
  await covers.cover(key); assert.equal(made, 1, 'the same source is not made again');
  await new Promise(r => setTimeout(r, 20));
  fs.writeFileSync(path.join(booksDir, 'x.epub'), epub(OPF3.replace('front.png', 'other.png')));
  const two = await covers.cover(key);
  assert.notEqual(two.id, one.id); assert.equal(made, 2);
  assert.equal(await createCovers({ store: { ...store, readPageByKey: () => ({ kind: 'book', file_name: '../x.epub' }) }, dir, booksDir: () => booksDir }).cover(key), null, 'a file name that is a path is refused');
  assert.equal(await createCovers({ store: { ...store, readPageByKey: () => ({ kind: 'article' }) }, dir, booksDir: () => booksDir }).cover(key), null);
  assert.equal(await createCovers({ store, dir: tmp('c2'), booksDir: () => booksDir, shrink: async () => null }).cover(key), null, 'a shrink that gives nothing gives no cover');
});

console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
