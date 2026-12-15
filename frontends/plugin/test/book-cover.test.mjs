// book-cover.test.mjs — a book's own cover, sent by the EPUB reader when the book is opened and kept by the companion.
//
//   node test/book-cover.test.mjs
//
// Layers: the reader's extraction (epub.js coverOf: each way an OPF declares a cover, none, SVG refused, oversize refused); the companion's
// validation (POST /book-cover, library-cover.mjs put); the preference order (the reader's cover, then the file in the books folder);
// and that the public route still refuses a book the owner has not marked, whatever cover it holds. Invented books only, built here.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { createHarness, POST } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import { createCovers, sniff, COVER_LIMITS } from '../library-cover.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(TEST, '..', 'server.mjs');
const require = createRequire(import.meta.url);
const fflate = require(path.join(TEST, '..', 'extension', 'vendor', 'fflate', 'fflate.min.js'));
const E = require(path.join(TEST, '..', 'extension', 'epub', 'epub.js'));
const Adapters = require(path.join(TEST, '..', 'extension', 'adapters.js'));
const { DOMParser } = require('linkedom');
const { test, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: SERVER, tag: 'bookcover', waitMs: 20000 });

// ---- small things made here ----
const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const t = Buffer.from(type), len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = []; for (let y = 0; y < h; y++) { rows.push(Buffer.from([0])); rows.push(Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const enc = s => new TextEncoder().encode(s);
const RED = png(40, 60, [200, 40, 40]), BLUE = png(40, 60, [20, 40, 200]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"><rect width="9" height="9"/></svg>');
// an invented EPUB whose OPF declares its cover by `manifest` / `metadata`; the pictures are given by zip path
const OPF = ({ manifest, metadata = '' }) => `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>An Invented Book</dc:title><dc:creator>A. Writer</dc:creator><dc:identifier id="bid">9780000000011</dc:identifier>${metadata}</metadata><manifest><item id="c1" href="one.xhtml" media-type="application/xhtml+xml"/>${manifest}</manifest><spine><itemref idref="c1"/></spine></package>`;
function epubBytes(opf, pics = {}) {
  return fflate.zipSync({
    'mimetype': enc('application/epub+zip'),
    'META-INF/container.xml': enc('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OPS/book.opf': enc(opf),
    'OPS/one.xhtml': enc('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><p>Invented words only.</p></body></html>'),
    ...Object.fromEntries(Object.entries(pics).map(([n, b]) => [`OPS/${n}`, new Uint8Array(b)])),
  });
}
const coverOf = (bytes, o) => E.coverOf(E.readBook(bytes, { fflate, DOMParser }), o);

// ---- 1. the reader's extraction ----
await test('extraction: each declaration form gives the cover (EPUB 3 property, EPUB 2 meta, the id/name fallback)', () => {
  const three = coverOf(epubBytes(OPF({ manifest: '<item id="a" href="img/other.png" media-type="image/png"/><item id="z" href="img/front.png" media-type="image/png" properties="cover-image"/>' }), { 'img/other.png': BLUE, 'img/front.png': RED }));
  assert.deepEqual(Buffer.from(three.bytes), RED); assert.equal(three.mime, 'image/png');
  const two = coverOf(epubBytes(OPF({ metadata: '<meta name="cover" content="cv"/>', manifest: '<item id="a" href="img/other.png" media-type="image/png"/><item id="cv" href="img/front.png" media-type="image/png"/>' }), { 'img/other.png': BLUE, 'img/front.png': RED }));
  assert.deepEqual(Buffer.from(two.bytes), RED);
  const named = coverOf(epubBytes(OPF({ manifest: '<item id="a" href="img/other.png" media-type="image/png"/><item id="b" href="img/Cover.png" media-type="image/png"/>' }), { 'img/other.png': BLUE, 'img/Cover.png': RED }));
  assert.deepEqual(Buffer.from(named.bytes), RED);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]);
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="f.jpg" media-type="image/jpeg" properties="cover-image"/>' }), { 'f.jpg': jpg })).mime, 'image/jpeg');
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="f.webp" media-type="image/webp" properties="cover-image"/>' }), { 'f.webp': Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(20)]) })).mime, 'image/webp');
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="f.gif" media-type="image/gif" properties="cover-image"/>' }), { 'f.gif': Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]) })).mime, 'image/gif');
  // a declaration beats the name fallback
  const both = coverOf(epubBytes(OPF({ manifest: '<item id="cover" href="img/cover.png" media-type="image/png"/><item id="z" href="img/real.png" media-type="image/png" properties="cover-image"/>' }), { 'img/cover.png': BLUE, 'img/real.png': RED }));
  assert.deepEqual(Buffer.from(both.bytes), RED);
});

await test('extraction: a book with no cover, a missing file, or bytes that are not a picture gives none', () => {
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="a" href="img/pic.png" media-type="image/png"/>' }), { 'img/pic.png': RED })), null, 'nothing declares or names a cover');
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="img/gone.png" media-type="image/png" properties="cover-image"/>' }))), null, 'declared but not in the zip');
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="img/x.png" media-type="image/png" properties="cover-image"/>' }), { 'img/x.png': Buffer.from('this is plainly not a picture') })), null);
});

await test('extraction: an SVG is refused however it is declared or labelled', () => {
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="f.svg" media-type="image/svg+xml" properties="cover-image"/>' }), { 'f.svg': SVG })), null, 'declared svg');
  assert.equal(coverOf(epubBytes(OPF({ manifest: '<item id="z" href="f.png" media-type="image/png" properties="cover-image"/>' }), { 'f.png': SVG })), null, 'svg bytes under a png name');
  assert.equal(coverOf(epubBytes(OPF({ metadata: '<meta name="cover" content="cv"/>', manifest: '<item id="cv" href="f.svg" media-type="image/svg+xml"/><item id="o" href="cover.png" media-type="image/png"/>' }), { 'f.svg': SVG, 'cover.png': RED })), null, 'the first declaration decides: no second guess');
});

await test('extraction: a cover over the cap is refused; the cap is the adapter\'s and is under the companion\'s', () => {
  const big = Buffer.concat([RED, Buffer.alloc(300, 1)]);
  const bytes = epubBytes(OPF({ manifest: '<item id="z" href="f.png" media-type="image/png" properties="cover-image"/>' }), { 'f.png': big });
  assert.equal(coverOf(bytes, { max: 200 }), null);
  assert.ok(coverOf(bytes, { max: big.length }));
  assert.ok(Adapters.BOOK_COVER_MAX_BYTES > 0 && Adapters.BOOK_COVER_MAX_BYTES <= COVER_LIMITS.ownBytes);
});

// ---- 2. the companion's validation and the preference order, on the cover store alone ----
const dir = tmp('store'), booksDir = path.join(dir, 'b');
fs.mkdirSync(booksDir, { recursive: true });
const KEY = 'a'.repeat(40), PDFKEY = 'b'.repeat(40);
const pages = { [KEY]: { kind: 'book', file_name: 'x.epub' }, [PDFKEY]: { kind: 'pdf' } };
const fakeStore = { DIR: dir, readPageByKey: k => pages[k] || null, kindOf: p => p.kind, findPageImage: () => '' };
const mk = () => createCovers({ store: fakeStore, dir, booksDir: () => booksDir, shrink: async b => b });
const FILE_EPUB = epubBytes(OPF({ manifest: '<item id="z" href="f.png" media-type="image/png" properties="cover-image"/>' }), { 'f.png': BLUE });

await test('put: only a saved book, only a raster by its first bytes, only under the cap; the same bytes store nothing new', () => {
  const c = mk();
  assert.equal(c.put(PDFKEY, RED).ok, false, 'a paper is not a book');
  assert.equal(c.put('c'.repeat(40), RED).ok, false, 'an unknown record');
  assert.equal(c.put('../x', RED).ok, false, 'not a key');
  assert.equal(c.put(KEY, SVG).ok, false, 'svg');
  assert.equal(c.put(KEY, Buffer.from('plain text, long enough to look like a file')).ok, false);
  assert.equal(c.put(KEY, Buffer.alloc(0)).ok, false);
  assert.equal(c.put(KEY, Buffer.concat([RED, Buffer.alloc(COVER_LIMITS.ownBytes)])).ok, false, 'over the cap');
  assert.equal(c.hasOwn(KEY), false, 'every refusal stored nothing');
  assert.deepEqual(c.put(KEY, RED), { ok: true, stored: true });
  assert.equal(c.hasOwn(KEY), true);
  assert.deepEqual(c.put(KEY, RED), { ok: true, stored: false });
});

await test('preference: the reader\'s cover first; the books folder when there is none or it is unusable; nothing when neither', async () => {
  fs.rmSync(path.join(dir, 'library-covers'), { recursive: true, force: true });
  const c = mk();
  assert.equal(await c.cover(KEY), null, 'no stored cover and no file: none');
  fs.writeFileSync(path.join(booksDir, 'x.epub'), FILE_EPUB);
  assert.deepEqual((await mk().cover(KEY)).bytes, BLUE, 'only the file: the file\'s cover, as before');
  fs.rmSync(path.join(dir, 'library-covers'), { recursive: true, force: true });
  const d = mk();
  d.put(KEY, RED);
  assert.deepEqual((await d.cover(KEY)).bytes, RED, 'both: the reader\'s wins');
  assert.equal(d.hasOwn(KEY), true);
  // a stored cover that cannot be used falls back to the file
  const e = createCovers({ store: fakeStore, dir, booksDir: () => booksDir, shrink: async b => (sniff(b) === 'png' && b.equals(RED) ? null : b) });
  fs.rmSync(path.join(dir, 'library-covers', `${KEY}.json`), { force: true });
  assert.deepEqual((await e.cover(KEY)).bytes, BLUE, 'the stored one failed to shrink: the file is used');
  // a stored cover alone, no file
  fs.rmSync(path.join(booksDir, 'x.epub'));
  assert.deepEqual((await mk().cover(KEY)).bytes, RED, 'no file at all: the reader\'s cover still stands');
  // a different stored cover replaces the picture
  const f = mk(); f.put(KEY, png(40, 60, [1, 2, 3]));
  assert.notDeepEqual((await f.cover(KEY)).bytes, RED);
});

// ---- the reader's send, read from its source (content.js has no browser harness here) ----
await test('the reader sends the cover with the save, before the "already saved" exit, only when the companion holds none, never failing the save', () => {
  const src = fs.readFileSync(path.join(TEST, '..', 'extension', 'content.js'), 'utf8');
  const at = (re) => { const m = re.exec(src); assert.ok(m, String(re)); return m.index; };
  const sendAt = at(/api\('POST', '\/book-cover'/), exitAt = at(/held && held\.sig === sig\) return/);
  assert.ok(sendAt < exitAt, 'an already-saved book still gets its cover when it has none');
  assert.match(src, /site === 'book' && cover && cover\.bytes[^\n]*!\(PAGE && PAGE\.cover\)/);
  assert.match(src, /api\('POST', '\/book-cover'[^\n]*\.catch\(\(\) => null\)/, 'a failed send is not an error');
  assert.match(src, /function saveBook\(figs, cover\) \{ return saveOpened\(\{ site: 'book', figs, cover \}\)/);
  const viewer = fs.readFileSync(path.join(TEST, '..', 'extension', 'epub', 'viewer.js'), 'utf8');
  assert.match(viewer, /saveBook\(figs\.list, bookCover\(\)\)/);
});

// ---- 3. the companion over HTTP, and the public route ----
const PUBLIC = 'companion.example.com';
const root = tmp('shelf');
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', library_books_dir: path.join(root, 'none') }));
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000' };
const srv = await startServer({ root, args: ['--hosted'], env });
const S = srv.base;
{ const out = []; assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'drafts-only', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: s => out.push(s) }), 0, out.join('\n')); }
const key = () => L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`, text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key(), p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json }); });
    });
    rq.on('error', reject); rq.end(text);
  });
}
const BOOK_URL = 'bfp-book://isbn/9780000000011', PDF_URL = `bfp-pdf://text/${'cd'.repeat(32)}`;
const b64 = b => b.toString('base64');
let bookKey = '';
await test('POST /book-cover: stores for a saved book; refuses a paper, an unknown page, svg, non-images, and a guest', async () => {
  await POST(S, '/page', { url: BOOK_URL, title: 'An Invented Book', kind: 'book', file_name: 'invented.epub', article_meta: { author: 'A. Writer' } });
  await POST(S, '/snapshot', { url: BOOK_URL, html: Adapters.bookSnapshotHtml([{ index: 0, title: 'One', lines: ['Invented words.'] }]) });
  await POST(S, '/page', { url: PDF_URL, title: 'An Invented Paper', kind: 'pdf' });
  bookKey = (await send('library', {})).json.books.find(b => b.title === 'An Invented Book').key;
  const got = async () => (await fetchJson(`/page?url=${encodeURIComponent(BOOK_URL)}`));
  assert.equal((await got()).cover, false, 'the record says it holds no reader cover');
  assert.equal((await POST(S, '/book-cover', { url: PDF_URL, data: b64(RED) })).status, 400, 'a paper');
  assert.equal((await POST(S, '/book-cover', { url: 'bfp-book://isbn/9780000000099', data: b64(RED) })).status, 404);
  assert.equal((await POST(S, '/book-cover', { url: BOOK_URL, data: b64(SVG) })).json.stored, false, 'svg');
  assert.equal((await POST(S, '/book-cover', { url: BOOK_URL, data: b64(Buffer.from('not an image at all, but long enough')) })).json.stored, false);
  assert.equal((await POST(S, '/book-cover', { url: BOOK_URL, data: '' })).status, 400);
  assert.equal((await POST(S, '/book-cover', { url: BOOK_URL, data: b64(Buffer.concat([RED, Buffer.alloc(COVER_LIMITS.ownBytes)])) })).json.stored, false, 'over the cap');
  assert.equal((await got()).cover, false, 'nothing refused was kept');
  const guest = await POST(S, '/book-cover', { url: BOOK_URL, data: b64(RED) }, { host: PUBLIC });
  assert.ok([401, 403].includes(guest.status), 'a caller who is not the owner: ' + guest.status);
  assert.equal((await got()).cover, false);
  const r = await POST(S, '/book-cover', { url: BOOK_URL, data: b64(RED) });
  assert.equal(r.status, 200); assert.equal(r.json.stored, true);
  assert.equal((await got()).cover, true, 'now the record says it holds one');
  assert.equal((await POST(S, '/book-cover', { url: BOOK_URL, data: b64(RED) })).json.stored, false, 'the same cover again: nothing new');
});
async function fetchJson(p) { const r = await fetch(S + p); return r.json(); }

await test('the public route still refuses an UNMARKED book, whatever cover it holds; a marked one gives it; taken off, refused again', async () => {
  const row = (await send('library', {})).json.books.find(b => b.key === bookKey);
  assert.equal(row.visibility, 'private'); assert.equal(row.cover, undefined, 'an unmarked row never names a picture');
  assert.equal((await send('library-cover', { key: bookKey })).status, 404, 'unmarked: refused');
  assert.equal((await send('library-visibility', { key: bookKey, visibility: 'public' })).json.visibility, 'public');
  const r = await send('library-cover', { key: bookKey });
  assert.equal(r.status, 200);
  assert.ok(['png', 'jpg'].includes(sniff(Buffer.from(r.json.b64, 'base64'))));
  assert.equal((await send('library-visibility', { key: bookKey, visibility: 'private' })).json.visibility, 'private');
  assert.equal((await send('library-cover', { key: bookKey })).status, 404, 'taken off: refused again');
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
