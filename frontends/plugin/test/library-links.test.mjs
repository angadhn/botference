// library-links.test.mjs — essays (saved web pages) on the owner's PUBLIC shelf, which the shelf calls links: the one mark and its refusing setter
// for an essay's 16-hex id, only a marked and still-listed essay with a usable web address is listed as marked, its address and its favicon
// picture (fetched here through the guarded fetch: raster only, public hosts only, capped) ride only in that list; books and papers are as before.
//
//   node --test test/library-links.test.mjs
// Invented data only (example.test); nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-links-'));
const store = await import('../store.mjs');
const L = await import('../hub-library.mjs');
const { createCovers, FAVICON_RETRY_MS } = await import('../library-cover.mjs');
const { faviconFor, declaredIcons, rasterOf, FAVICON_LIMITS } = await import('../library-favicon.mjs');
const { guardedGet } = await import('../netguard.mjs');
fs.mkdirSync(store.DIR, { recursive: true });

const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const t = Buffer.from(type), len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = []; for (let y = 0; y < h; y++) { rows.push(Buffer.from([0])); rows.push(Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const ico = (...pngs) => {   // an ICO holding PNG entries
  const head = Buffer.alloc(6 + 16 * pngs.length); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach((p, i) => { const at = 6 + i * 16; head[at] = p.side; head.writeUInt32LE(p.bytes.length, at + 8); head.writeUInt32LE(off, at + 12); off += p.bytes.length; });
  return Buffer.concat([head, ...pngs.map(p => p.bytes)]);
};

const E1 = 'aaaaaaaaaaaaaaaa', E2 = 'bbbbbbbbbbbbbbbb', E3 = 'cccccccccccccccc';
const BOOK = 'd'.repeat(40);
let listed = [
  { id: E1, title: 'A Harbour Essay', author: 'A. Writer', address: 'https://news.example.test/harbour' },
  { id: E2, title: 'A Lamp Essay', author: '', address: 'https://lamp.example.test/a' },
  { id: E3, title: 'A Page With No Address', author: '', address: '' }
];
const clips = { live: id => listed.some(e => e.id === id), all: () => listed.map(({ id, title, author }) => ({ id, title, author })), source: id => (listed.find(e => e.id === id) || {}).address || '',
  page: () => null, whole: () => 0, splitName: () => 'continuous', carry: () => null };
const ICON = png(16, 16, [10, 120, 60]);
let asked = [];
const favicon = async address => { asked.push(address); return address.includes('news.') ? { bytes: ICON } : null; };
let clock = 1_000_000;
const covers = createCovers({ store, addressOf: id => clips.source(id), favicon, now: () => clock });
const lib = L.createLibrary({ store, clips, covers });

test('an essay is private by default, the mark is the one field, the setter refuses what is not on the list, an unknown id and a page with no address', () => {
  assert.equal(lib.visibilityOf(E1), 'private');
  assert.ok(lib.list({}).books.every(b => b.visibility === 'private'));
  assert.equal(lib.setVisibility(E1, 'yes').code, 'bad-visibility');
  assert.equal(lib.setVisibility('ffffffffffffffff', 'public').code, 'unknown');
  assert.equal(lib.setVisibility(E3, 'public').code, 'no-address');
  assert.equal(lib.visibilityOf(E3), 'private');
  assert.deepEqual(lib.setVisibility(E1, 'public'), { ok: true, visibility: 'public' });
  assert.equal(lib.visibilityOf(E1), 'public');
  assert.equal(lib.setVisibility(E3, 'private').ok, true, 'taking off is always allowed');
});

test('a list of the marked holds only marked essays, with the address and (once made) the favicon name; an ordinary list carries neither', async () => {
  lib.setVisibility(E2, 'public');
  assert.deepEqual(lib.list({ visibility: 'public' }).books.map(b => b.key).sort(), [E1, E2]);
  const before = lib.list({ visibility: 'public' }).books.find(b => b.key === E1);
  assert.equal(before.cover, undefined, 'not made yet');
  await lib.prepareCovers();
  const rows = lib.list({ visibility: 'public' }).books;
  const one = rows.find(b => b.key === E1), two = rows.find(b => b.key === E2);
  assert.equal(one.kind, 'essay'); assert.equal(one.source, 'https://news.example.test/harbour'); assert.match(one.cover, /^[0-9a-f]{16}$/);
  assert.equal(two.source, 'https://lamp.example.test/a'); assert.equal(two.cover, undefined, 'no favicon: none named');
  const plain = JSON.stringify(lib.list({}));
  assert.ok(!plain.includes('example.test') && !plain.includes('"cover"'));
  assert.equal(lib.list({ visibility: 'private' }).books.some(b => b.key === E1), false);
});

test('the favicon is given only for a marked, listed essay with an address, as a raster; an unmarked or unknown one is refused', async () => {
  const c = await lib.cover(E1);
  assert.equal(c.type, 'image/png'); assert.deepEqual(Buffer.from(c.b64, 'base64'), ICON);
  assert.equal((await lib.cover(E2)).code, 'none');
  assert.equal((await lib.cover(E3)).code, 'unknown');
  assert.equal((await lib.cover('ffffffffffffffff')).code, 'unknown');
});

test('a made favicon, and a known-empty page, are not fetched again until the retry time', async () => {
  asked = [];
  await lib.prepareCovers(); await lib.prepareCovers();
  assert.deepEqual(asked, [], 'nothing new to ask');
  clock += FAVICON_RETRY_MS + 1;
  await lib.prepareCovers();
  assert.deepEqual(asked, ['https://lamp.example.test/a'], 'only the one that had none is asked again');
});

test('one list of the marked fetches at most LINK_FETCHES_PER_CALL new favicons; the rest follow on the next ask', async () => {
  listed = Array.from({ length: 5 }, (_, i) => ({ id: `0${i}`.padStart(16, '0'), title: 'N' + i, author: '', address: `https://site${i}.example.test/p` }));
  for (const e of listed) assert.equal(lib.setVisibility(e.id, 'public').ok, true);
  asked = [];
  await lib.prepareCovers();
  assert.equal(asked.length, L.LINK_FETCHES_PER_CALL);
  await lib.prepareCovers();
  assert.equal(asked.length, 5);
});

test('an essay no longer listed is private again at once, and its stale mark is dropped at the next change', () => {
  const gone = listed[0].id;
  listed = listed.slice(1);
  assert.equal(lib.visibilityOf(gone), 'private');
  assert.equal(lib.list({ visibility: 'public' }).books.some(b => b.key === gone), false);
  lib.setVisibility(listed[0].id, 'public');
  assert.ok(!Object.keys(JSON.parse(fs.readFileSync(path.join(store.DIR, 'library-visibility.json'), 'utf8'))).includes(gone));
});

test('an address with credentials, a plain http one or one with control characters is no address: the essay cannot be marked', () => {
  for (const bad of ['http://a.example.test/x', 'https://u:p@a.example.test/x', 'https://a.example.test/a b', 'https://a.example.test/\u0001']) {
    listed = [{ id: E1, title: 'T', author: '', address: bad }];
    assert.equal(lib.setVisibility(E1, 'public').code, 'no-address', bad);
  }
});

test('books and papers: a book key is still a book key (an unknown one is unknown), and no essay shows in a kind=book list', () => {
  assert.equal(lib.setVisibility(BOOK, 'public').code, 'unknown');
  assert.equal(lib.list({ kind: 'book' }).books.length, 0);
});

// ---- the favicon maker alone ----
const page = (links) => `<html><head>${links}</head><body>x</body></html>`;
const fakeGet = (routes) => async (url) => {
  const r = routes[url];
  if (!r) throw new Error('not reachable');
  return { status: r.status ?? 200, url: r.url ?? url, contentType: r.type ?? 'image/png', body: Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body), text: Buffer.isBuffer(r.body) ? r.body.toString('utf8') : r.body };
};

test('declaredIcons: an Apple touch icon first, then by size; SVG and data: ones are left out', () => {
  const got = declaredIcons(page(`<link rel="icon" href="/s.png" sizes="16x16"><link rel="shortcut icon" href="/m.png" sizes="48x48"><link rel="apple-touch-icon" href="/a.png"><link rel="icon" type="image/svg+xml" href="/v.svg"><link rel="icon" href="data:image/png;base64,AAAA"><link rel="stylesheet" href="/c.css">`));
  assert.deepEqual(got.map(g => g.href), ['/a.png', '/m.png', '/s.png']);
});

test('rasterOf: a raster as it is; the largest PNG inside an ICO; SVG, HTML, a bitmap ICO and a short file give nothing', () => {
  assert.equal(rasterOf(ICON), ICON);
  const big = png(32, 32, [1, 2, 3]);
  assert.deepEqual(rasterOf(ico({ side: 16, bytes: ICON }, { side: 32, bytes: big })), big);
  assert.equal(rasterOf(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(rasterOf(Buffer.from('<html><body>not a picture</body></html>')), null);
  assert.equal(rasterOf(ico({ side: 16, bytes: Buffer.from('BM'.padEnd(40, 'x')) })), null);
  assert.equal(rasterOf(Buffer.alloc(4)), null);
});

test('faviconFor: the declared icon is used, resolved against the page; /favicon.ico when none; an SVG or HTML answer is no icon', async () => {
  const A = 'https://news.example.test/p/one';
  const g1 = fakeGet({ [A]: { type: 'text/html', body: page('<link rel="icon" href="../img/f.png">') }, 'https://news.example.test/img/f.png': { body: ICON } });
  assert.deepEqual((await faviconFor(A, { get: g1 })).bytes, ICON);
  const g2 = fakeGet({ [A]: { type: 'text/html', body: page('') }, 'https://news.example.test/favicon.ico': { type: 'image/x-icon', body: ico({ side: 16, bytes: ICON }) } });
  assert.deepEqual((await faviconFor(A, { get: g2 })).bytes, ICON);
  const g3 = fakeGet({ [A]: { type: 'text/html', body: page('<link rel="icon" href="/f.png">') }, 'https://news.example.test/f.png': { body: '<svg/>'.padEnd(40, ' ') }, 'https://news.example.test/favicon.ico': { type: 'text/html', body: '<html>soft 404</html>' } });
  assert.equal(await faviconFor(A, { get: g3 }), null);
  assert.equal(await faviconFor('http://news.example.test/p', { get: g1 }), null, 'only https');
  assert.equal(await faviconFor('https://u:p@news.example.test/p', { get: g1 }), null, 'no credentials');
});

test('faviconFor: an icon that names a non-https address is not fetched; no more than FAVICON_LIMITS.icons are tried; a page that cannot be read still tries /favicon.ico', async () => {
  const A = 'https://news.example.test/p';
  const tried = [];
  const get = async (url) => { tried.push(url); if (url === A) return { status: 200, url: A, contentType: 'text/html', body: Buffer.from(''), text: page('<link rel="icon" href="http://news.example.test/plain.png"><link rel="icon" href="https://u:p@news.example.test/c.png"><link rel="icon" href="/1.png"><link rel="icon" href="/2.png"><link rel="icon" href="/3.png"><link rel="icon" href="/4.png">') }; throw new Error('no'); };
  assert.equal(await faviconFor(A, { get }), null);
  assert.equal(tried.length, 1 + FAVICON_LIMITS.icons);
  assert.ok(tried.every(u => u.startsWith('https://news.example.test/') && !u.includes('@')));
  const only = [];
  await faviconFor(A, { get: async (u) => { only.push(u); throw new Error('down'); } });
  assert.deepEqual(only, [A, 'https://news.example.test/favicon.ico']);
});

test('through the real guarded fetch: a site that resolves to a private address is never connected to, and the answer is no favicon', async () => {
  let connected = false;
  const get = (url, o) => guardedGet(url, { ...o, resolve: async () => [{ address: '10.1.2.3', family: 4 }], transport: { http: { request: () => { connected = true; throw new Error('no'); } }, https: { request: () => { connected = true; throw new Error('no'); } } } });
  assert.equal(await faviconFor('https://internal.example.test/p', { get }), null);
  assert.equal(connected, false);
});

test('an over-large icon is refused by the size cap it is fetched under', async () => {
  const seen = [];
  const get = async (url, o) => { seen.push(o.maxBytes); return { status: 200, url, contentType: 'image/png', body: ICON, text: '' }; };
  await faviconFor('https://news.example.test/p', { get });
  assert.ok(seen.includes(FAVICON_LIMITS.pageBytes) && seen.includes(FAVICON_LIMITS.iconBytes));
});

// ---- the signed routes: an essay's 16-hex id is accepted by library-visibility and library-cover, anything else of another shape is not ----
test('library-visibility and library-cover take an essay id; the marked list says its address; a page with no address is refused with a sentence', async () => {
  const http = await import('node:http');
  const H = await import('../hub-link.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-links-key-'));
  const key = H.newKey({ hub_origin: 'https://blog.example.test', publish: 'drafts-only' });
  H.writeLinkKey(dir, key);
  const clock2 = 5_000_000;
  const covers2 = createCovers({ store, addressOf: id => clips.source(id), favicon: async () => ({ bytes: ICON }), now: () => clock2 });
  listed = [{ id: E1, title: 'A Harbour Essay', author: '', address: 'https://news.example.test/harbour' }, { id: E3, title: 'No Address', author: '', address: '' }];
  const lib2 = L.createLibrary({ store, clips, covers: covers2 });
  const link = H.createHubLink({ keyDir: dir, repliesFile: path.join(dir, H.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000, library: lib2 });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...H.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    assert.equal((await send('library-visibility', { key: E1 })).json.visibility, 'private');
    assert.equal((await send('library-cover', { key: E1 })).status, 404, 'unmarked: refused');
    assert.equal((await send('library-visibility', { key: E1, visibility: 'public' })).json.visibility, 'public');
    const no = await send('library-visibility', { key: E3, visibility: 'public' });
    assert.equal(no.status, 400); assert.match(no.json.say, /web address/);
    assert.equal((await send('library-visibility', { key: 'abc', visibility: 'public' })).status, 400);
    const marked = (await send('library', { visibility: 'public' })).json.books;
    assert.deepEqual(marked.map(b => [b.key, b.kind, b.source]), [[E1, 'essay', 'https://news.example.test/harbour']]);
    const cv = await send('library-cover', { key: E1 });
    assert.equal(cv.status, 200); assert.deepEqual(Buffer.from(cv.json.b64, 'base64'), ICON);
  } finally { await new Promise(r => srv.close(r)); }
});
