// paper-source.test.mjs — a saved paper: text or scan, which arXiv paper it is, and the author's LaTeX.
//
//   node --test test/paper-source.test.mjs
//
// A  the classifier (text | scanned | mixed) and the page character counts
// B  the arXiv id: file name, address, page-1 stamp; when they disagree; the DOI
// C  the unpacker: what it keeps and every refusal, on tiny tar.gz files built here
// D  the source state list and its moves (store), the page-picture bookkeeping
// E  the fetch: URL shape, headers, answers → states, a gap between papers, never a retry — with a FAKE fetcher (no network)
// F  the shelf block's new lines
//
// Every paper, title and formula here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-papersrc-')));
process.env.BOTFERENCE_PROJECT_ROOT = ROOT;
const store = await import('../store.mjs');
const P = await import('../paper.mjs');
const S = await import('../paper-source.mjs');
const chat = await import('../chat.mjs');

// ---- a tar writer, just enough for the cases ---------------------------------
function tarEntry({ name, data = '', type = '0', link = '', prefix = '' }) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const h = Buffer.alloc(512);
  h.write(name, 0, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(link, 157);
  h.write('ustar\0' + '00', 257);
  if (prefix) h.write(prefix, 345);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([h, body, pad]);
}
const tar = entries => Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024)]);
const tgz = entries => zlib.gzipSync(tar(entries));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const MAIN = '\\documentclass{article}\n\\begin{document}\n$a_1 = b^2$\n\\end{document}\n';

// ---- A ------------------------------------------------------------------------
test('A: the classifier names text, scanned and mixed from the share of pages with words', () => {
  const t = P.TEXT_PAGE_MIN_CHARS;
  assert.equal(P.classifyTextLayer([]), '', 'nothing to judge');
  assert.equal(P.classifyTextLayer(Array(10).fill(t + 500)), 'text');
  assert.equal(P.classifyTextLayer([...Array(9).fill(t + 1), 0]), 'text', 'one blank page in ten is still a text paper');
  assert.equal(P.classifyTextLayer(Array(10).fill(0)), 'scanned');
  assert.equal(P.classifyTextLayer(Array(10).fill(t - 1)), 'scanned', 'a page number is not a text layer');
  assert.equal(P.classifyTextLayer([...Array(5).fill(t + 100), ...Array(5).fill(0)]), 'mixed');
  assert.equal(P.classifyTextLayer([200]), 'text');
  assert.ok(P.TEXT_SHARE_SCANNED < P.TEXT_SHARE_TEXT);
});
test('A: page characters come from the snapshot, padded to the page count (a page with no words is not in it)', () => {
  const html = '<section><h2>Page 1</h2><p>abc def<br>ghi</p></section>\n<section><h2>Page 3</h2><p>xy</p></section>';
  assert.deepEqual(P.pageCharsOfSnapshot(html, 5), [9, 0, 2, 0, 0]);
  assert.deepEqual(P.pageCharsOfSnapshot(html), [9, 0, 2], 'no count: the highest page named');
  assert.deepEqual(P.pageCharsOfSnapshot('', 3), [0, 0, 0]);
  assert.equal(P.classifyTextLayer(P.pageCharsOfSnapshot('', 3)), 'scanned', 'an opened PDF with no words at all');
});

// ---- B ------------------------------------------------------------------------
test('B: a file name that is an arXiv id — new style, old style, with and without a version', () => {
  assert.deepEqual(P.arxivIdFromName('2401.01234v2.pdf'), { id: '2401.01234', version: 2 });
  assert.deepEqual(P.arxivIdFromName('2401.01234'), { id: '2401.01234', version: 0 });
  assert.deepEqual(P.arxivIdFromName('0801.1234v3'), { id: '0801.1234', version: 3 }, 'four digits before 2015');
  assert.deepEqual(P.arxivIdFromName('hep-th/9901001v1'), { id: 'hep-th/9901001', version: 1 });
  assert.deepEqual(P.arxivIdFromName('math.GT/0309136'), { id: 'math.GT/0309136', version: 0 });
  for (const no of ['2413.01234', '2401.0123', '1501.1234', '0601.12345', '0703.0001', 'paper.pdf', 'report-2401.01234-final.pdf', '2401.01234v2x', 'hep-th/9913001', '']) {
    assert.equal(P.arxivIdFromName(no), null, no);
  }
});
test('B: an arxiv.org address, or any address ending in an id', () => {
  assert.deepEqual(P.arxivIdFromUrl('https://arxiv.org/pdf/2401.01234v2'), { id: '2401.01234', version: 2 });
  assert.deepEqual(P.arxivIdFromUrl('https://arxiv.org/abs/hep-th/9901001'), { id: 'hep-th/9901001', version: 0 });
  assert.deepEqual(P.arxivIdFromUrl('https://example.test/files/2401.01234v1.pdf'), { id: '2401.01234', version: 1 });
  assert.equal(P.arxivIdFromUrl('https://example.test/files/other.pdf'), null);
  assert.equal(P.arxivIdFromUrl('https://arxiv.org/list/cs.LG/recent'), null);
  assert.equal(P.arxivIdFromUrl('not a url'), null);
});
test('B: the stamp on page 1, and what happens when the evidence disagrees', () => {
  assert.deepEqual(P.arxivIdFromStamp('x arXiv:2401.01234v3 [cs.LG] 5 Jan 2024 y'), { id: '2401.01234', version: 3 });
  assert.deepEqual(P.arxivIdFromStamp('arXiv:hep-th/9901001v2  3 Jan 1999'), { id: 'hep-th/9901001', version: 2 });
  assert.equal(P.arxivIdFromStamp('see arXiv 2401.01234'), null, 'a citation is not the stamp');
  assert.equal(P.arxivIdFromStamp('arXiv:2413.99999v1'), null, 'no month 13');
  // by name only, by stamp only, both
  assert.deepEqual(P.arxivIdOf({ fileName: '2401.01234.pdf' }), { id: '2401.01234', version: 0, how: 'name' });
  assert.deepEqual(P.arxivIdOf({ fileName: 'my copy.pdf', firstPage: 'arXiv:2401.01234v2 [cs.LG]' }), { id: '2401.01234', version: 2, how: 'stamp' });
  assert.deepEqual(P.arxivIdOf({ fileName: '2401.01234.pdf', firstPage: 'arXiv:2401.01234v2 [cs.LG]' }), { id: '2401.01234', version: 2, how: 'both' }, 'the version comes from the stamp when the name has none');
  assert.deepEqual(P.arxivIdOf({ url: 'bfp-pdf://text/' + 'a'.repeat(64), meta: 'x | arXiv:2401.01234v1' }), { id: '2401.01234', version: 1, how: 'stamp' }, 'the PDF metadata counts');
  assert.equal(P.arxivIdOf({ fileName: '2401.01234v1.pdf', firstPage: 'arXiv:2402.99999v1 [cs.LG]' }), null, 'a name and a stamp that name different papers: neither is trusted');
  assert.equal(P.arxivIdOf({ fileName: 'notes.pdf', firstPage: 'no stamp here' }), null);
});
test('B: a DOI only where the document says it is one', () => {
  assert.equal(P.doiOf('Published in J. Foo. DOI: 10.1234/abc.2024.056.'), '10.1234/abc.2024.056');
  assert.equal(P.doiOf('https://doi.org/10.5555/xyz-9(2)7a)'), '10.5555/xyz-9(2)7a');
  assert.equal(P.doiOf('table 3: values 10.1234/5 in range'), '', 'a number that looks like one, with no label');
  assert.equal(P.doiOf('doi: 10.12/short'), '');
  assert.equal(P.doiOf('doi:10.1234/'), '');
  assert.equal(P.doiOf(''), '');
});

// ---- C ------------------------------------------------------------------------
test('C: what is kept — text-like files and figures, with the main .tex named; the rest counted, never written', () => {
  const r = S.unpackEprint(tgz([
    { name: 'paper/main.tex', data: MAIN }, { name: 'paper/refs.bib', data: '@book{a}' }, { name: 'paper/fig.png', data: PNG },
    { name: 'paper/run.sh', data: 'rm -rf /' }, { name: 'paper/data.csv', data: '1,2' }, { name: 'paper/', type: '5' },
    { name: 'paper/.hidden.tex', data: MAIN }, { name: 'paper/fake.png', data: 'not a png at all' }, { name: 'paper/bin.tex', data: Buffer.from([65, 0, 66]) },
    { name: 'paper/sec.tex', data: '\\section{x}' },
  ]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.files.map(f => f.name).sort(), ['paper/fig.png', 'paper/main.tex', 'paper/refs.bib', 'paper/sec.tex']);
  assert.equal(r.main, 'paper/main.tex');
  assert.deepEqual(r.skipped, { kind: 2, name: 1, content: 2 });
});
test('C: the main file is the one with \\documentclass and \\begin{document}; a top-level one wins; the biggest breaks a tie', () => {
  const f = (name, text) => ({ name, data: Buffer.from(text) });
  assert.equal(S.mainTexOf([f('a/m.tex', MAIN), f('top.tex', MAIN), f('x.tex', '\\section{a}')]), 'top.tex');
  assert.equal(S.mainTexOf([f('a.tex', MAIN), f('b.tex', MAIN + '% more')]), 'b.tex');
  assert.equal(S.mainTexOf([f('only.tex', '\\documentclass{a}'), f('x.tex', 'x')]), 'only.tex');
  assert.equal(S.mainTexOf([f('x.tex', 'x')]), '');
});
test('C: a single gzipped .tex (an old submission) is one file; a PDF-only answer is said so', () => {
  const one = S.unpackEprint(zlib.gzipSync(Buffer.from(MAIN)));
  assert.equal(one.ok, true);
  assert.deepEqual(one.files.map(f => f.name), ['source.tex']);
  assert.equal(one.main, 'source.tex');
  assert.equal(S.unpackEprint(Buffer.from('%PDF-1.5 …')).kind, 'pdf-only');
  assert.equal(S.unpackEprint(zlib.gzipSync(Buffer.from('just some words'))).kind, 'unreadable');
  assert.equal(S.unpackEprint(Buffer.alloc(0)).kind, 'unreadable');
});
test('C: the refusals — an absolute path, .., a link, a device, a pipe, a backslash, control characters: the whole archive', () => {
  const bad = {
    absolute: { name: '/etc/passwd', data: 'x' },
    climbing: { name: 'a/../../evil.tex', data: 'x' },
    climbing2: { name: '../evil.tex', data: 'x' },
    symlink: { name: 'l.tex', type: '2', link: '/etc/passwd' },
    hardlink: { name: 'h.tex', type: '1', link: 'main.tex' },
    chardev: { name: 'c.tex', type: '3' }, blockdev: { name: 'b.tex', type: '4' }, fifo: { name: 'f.tex', type: '6' },
    backslash: { name: 'a\\b.tex', data: 'x' },
    control: { name: 'a\u0007b.tex', data: 'x' },
    driveletter: { name: 'C:/x.tex', data: 'x' },
    baddir: { name: '../dir/', type: '5' },
  };
  for (const [why, entry] of Object.entries(bad)) {
    const r = S.unpackEprint(tgz([{ name: 'main.tex', data: MAIN }, entry]));
    assert.equal(r.ok, false, why);
    assert.equal(r.kind, 'unsafe', why);
  }
  assert.throws(() => S.safeRelPath('a/../../b'), /climbs/);
  assert.equal(S.safeRelPath('./a//b/./c.tex'), 'a/b/c.tex');
});
test('C: the limits — entries, files, per-file and total bytes, and a bomb', () => {
  const many = Array.from({ length: S.SOURCE_ENTRIES_MAX + 1 }, (_, i) => ({ name: `f${i}.tex`, data: 'x' }));
  assert.equal(S.unpackEprint(tgz(many)).kind, 'unsafe', 'too many entries is refused');
  const files = Array.from({ length: S.SOURCE_FILES_MAX + 5 }, (_, i) => ({ name: `f${i}.tex`, data: 'x' }));
  const r = S.unpackEprint(tgz(files));
  assert.equal(r.files.length, S.SOURCE_FILES_MAX);
  assert.equal(r.skipped.count, 5);
  const big = S.unpackEprint(tgz([{ name: 'main.tex', data: MAIN }, { name: 'big.tex', data: 'y'.repeat(S.SOURCE_TEXT_FILE_MAX + 1) }, { name: 'bigfig.png', data: Buffer.concat([PNG, Buffer.alloc(S.SOURCE_FIGURE_FILE_MAX)]) }]));
  assert.deepEqual(big.files.map(f => f.name), ['main.tex']);
  assert.equal(big.skipped.size, 2);
  const bomb = zlib.gzipSync(Buffer.alloc(S.SOURCE_UNPACKED_MAX + 1024 * 1024));
  assert.ok(bomb.length < 1024 * 1024, 'a small file that unpacks huge');
  assert.equal(S.unpackEprint(bomb).kind, 'unsafe');
  const cut = tar([{ name: 'main.tex', data: MAIN }]).subarray(0, 530);
  assert.equal(S.unpackEprint(zlib.gzipSync(cut)).kind, 'unsafe', 'a truncated archive');
});
test('C: writing puts the files and manifest in the folder, replaces what was there, and refuses a path outside it', () => {
  const dir = path.join(ROOT, 'out-src');
  S.writeSource(dir, [{ name: 'a/main.tex', data: Buffer.from(MAIN) }], { id: 'x', main: 'a/main.tex' });
  assert.equal(fs.readFileSync(path.join(dir, 'a', 'main.tex'), 'utf8'), MAIN);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).main, 'a/main.tex');
  S.writeSource(dir, [{ name: 'b.tex', data: Buffer.from('x') }], { id: 'y' });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['b.tex', 'manifest.json'], 'the old file is gone');
  assert.throws(() => S.writeSource(dir, [{ name: '../escape.tex', data: Buffer.from('x') }], {}), /outside/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'escape.tex')));
});

// ---- D ------------------------------------------------------------------------
const mkPaper = (n, extra = {}) => {
  const url = `https://example.test/papers/${n}.pdf`;
  store.upsertPage({ url, title: 'Paper ' + n, site: 'example.test', kind: 'pdf', file_name: extra.file_name });
  return url;
};
test('D: the source state list moves only along its moves; held and unavailable are final', () => {
  const url = mkPaper('d1');
  const move = to => store.setSourceState(url, to, 'why');
  assert.equal(store.sourceStateOf(store.readPage(url)), 'none');
  assert.equal(move('fetching').ok, false, 'none does not become fetching');
  assert.equal(move('held').ok, false);
  assert.equal(move('nonsense').ok, false);
  assert.equal(move('wanted').ok, true);
  assert.equal(move('held').ok, false, 'wanted does not become held without fetching');
  assert.equal(move('fetching').ok, true);
  assert.equal(move('unavailable').ok, true);
  assert.equal(store.readPage(url).source_note, 'why');
  for (const to of store.SOURCE_STATES) assert.equal(move(to).ok, false, 'unavailable → ' + to);
  assert.equal(store.setSourceState('https://example.test/none.pdf', 'wanted').ok, false);
  const u2 = mkPaper('d2');
  store.setSourceState(u2, 'wanted'); store.setSourceState(u2, 'fetching'); store.setSourceState(u2, 'failed', 'x');
  assert.equal(store.setSourceState(u2, 'held').ok, false);
  assert.equal(store.setSourceState(u2, 'wanted').ok, true, 'failed → wanted: only when the owner asks');
  assert.deepEqual(Object.keys(store.SOURCE_MOVES).sort(), [...store.SOURCE_STATES].sort());
});
test('D: the index row carries the text layer, the ids and the source state; omitted when there are none', () => {
  const url = mkPaper('d3');
  const key = store.pageKey(url);
  assert.equal(store.readIndex()[key].text_layer, undefined);
  store.setTextLayer(url, 'scanned', 12);
  store.setPaperIds(url, { arxiv_id: '2401.01234', arxiv_version: 2, doi: '10.1234/abc' });
  store.setSourceState(url, 'wanted');
  assert.deepEqual(
    (({ text_layer, pages, arxiv_id, arxiv_version, doi, source }) => ({ text_layer, pages, arxiv_id, arxiv_version, doi, source }))(store.readIndex()[key]),
    { text_layer: 'scanned', pages: 12, arxiv_id: '2401.01234', arxiv_version: 2, doi: '10.1234/abc', source: 'wanted' });
  assert.equal(store.setTextLayer(url, 'blurry'), false);
  const art = 'https://example.test/article';
  store.upsertPage({ url: art, title: 'A', kind: 'article' });
  assert.equal(store.setTextLayer(art, 'text'), false, 'only a PDF has a text layer');
});
test('D: page pictures — every page kept, a page already held is found, the count and total are bounded, deleting the page deletes them and the source', () => {
  const url = mkPaper('d4');
  const key = store.pageKey(url);
  const img = n => Buffer.concat([PNG, Buffer.from(String(n))]);
  for (const n of [1, 2, 3, 5]) assert.equal(store.savePageImage(url, n, img(n), 'png').stored, true);
  assert.deepEqual(store.pageImagesOf(key), [1, 2, 3, 5], 'the companion answers which pages it holds');
  assert.equal(store.savePageImage(url, 2, img(2), 'png').unchanged, true, 'the same page again writes nothing');
  const over = store.savePageImage(url, store.PAGE_IMAGES_MAX_PAGES + 1, img(9), 'png');
  assert.equal(over.stored, false);
  assert.match(over.reason, /beyond the limit/);
  assert.deepEqual(store.pageImagesOf(key), [1, 2, 3, 5]);
  assert.ok(store.PAGE_IMAGES_MAX_PAGES >= 200 && store.PAGE_IMAGES_MAX_TOTAL >= 100 * 1024 * 1024);
  fs.mkdirSync(store.sourceDir(key), { recursive: true });
  fs.writeFileSync(path.join(store.sourceDir(key), 'manifest.json'), '{}');
  store.deletePage(url);
  assert.deepEqual(store.pageImagesOf(key), []);
  assert.ok(!fs.existsSync(store.sourceDir(key)), 'the source folder goes with the page');
});

// ---- E ------------------------------------------------------------------------
const okTar = tgz([{ name: 'main.tex', data: MAIN }, { name: 'f.png', data: PNG }]);
const fakeGet = (answers, log = []) => async (url, opts) => {
  log.push({ url, opts });
  const a = typeof answers === 'function' ? answers(url) : answers;
  if (a instanceof Error) throw a;
  return { status: 200, contentType: 'application/x-eprint-tar', body: Buffer.alloc(0), ...a };
};
test('E: the request — the exact URL, the allow-list, size and time limits, a generic User-Agent', async () => {
  assert.equal(S.eprintUrl({ id: '2401.01234', version: 2 }), 'https://arxiv.org/e-print/2401.01234v2');
  assert.equal(S.eprintUrl({ id: '2401.01234' }), 'https://arxiv.org/e-print/2401.01234');
  assert.equal(S.eprintUrl({ id: 'hep-th/9901001', version: 1 }), 'https://arxiv.org/e-print/hep-th/9901001v1');
  assert.throws(() => S.eprintUrl({ id: '../../etc' }), /not an arXiv id/);
  const log = [];
  const r = await S.fetchEprint({ id: '2401.01234', version: 2 }, { get: fakeGet({ body: okTar }, log) });
  assert.equal(r.kind, 'got');
  const o = log[0].opts;
  assert.deepEqual(o.allowHosts, ['arxiv.org', 'export.arxiv.org']);
  assert.equal(o.maxBytes, S.SOURCE_DOWNLOAD_MAX);
  assert.equal(o.timeoutMs, S.SOURCE_TIMEOUT_MS);
  assert.equal(o.tooBig, 'refuse');
  assert.match(o.ua, /^botference-companion\/1\.0 \(/);
  assert.ok(!/@|\/Users\//.test(o.ua), 'nothing personal in it');
  assert.ok(S.SOURCE_GAP_MS >= 15000, 'at least arXiv’s own crawl delay');
});
test('E: the real guard — an allow-listed host only, https only, no hop off it; nothing is sent to another host', async () => {
  const { guardedGet } = await import('../netguard.mjs');
  const seen = [];
  const transport = { https: { request: (opts, cb) => { seen.push(opts.hostname); throw new Error('should not connect'); } }, http: {} };
  const resolve = async () => [{ address: '151.101.0.1', family: 4 }];
  const opts = { maxBytes: 1000, timeoutMs: 2000, allowHosts: S.ARXIV_HOSTS, resolve, transport };
  await assert.rejects(guardedGet('https://example.test/e-print/2401.01234', opts), e => e.kind === 'refused');
  await assert.rejects(guardedGet('http://arxiv.org/e-print/2401.01234', opts), e => e.kind === 'refused', 'http is refused');
  await assert.rejects(guardedGet('https://arxiv.org.evil.test/e-print/2401.01234', opts), e => e.kind === 'refused');
  assert.deepEqual(seen, [], 'no connection was even tried');
});
test('E: answers become states — held with a manifest, 404 and PDF-only unavailable, the rest failed', async () => {
  const run = async (answer, id = '2401.01234') => {
    const url = mkPaper('e-' + Math.random().toString(36).slice(2), {});
    store.setPaperIds(url, { arxiv_id: id, arxiv_version: 2 });
    store.setSourceState(url, 'wanted');
    const q = S.createSourceQueue({ get: fakeGet(answer), gapMs: 0, now: () => new Date('2026-01-02T03:04:05Z') });
    await q.enqueue(url);
    return { url, page: store.readPage(url), q };
  };
  const held = await run({ body: okTar });
  assert.equal(held.page.source_state, 'held');
  const dir = store.sourceDir(store.pageKey(held.url));
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(man.id, '2401.01234'); assert.equal(man.version, 2); assert.equal(man.main, 'main.tex');
  assert.equal(man.fetched_at, '2026-01-02T03:04:05.000Z');
  assert.deepEqual(man.files.map(f => f.name).sort(), ['f.png', 'main.tex']);
  assert.ok(fs.existsSync(path.join(dir, 'main.tex')));
  assert.equal(held.q.mode, 'idle');
  assert.equal((await run({ status: 404 })).page.source_state, 'unavailable');
  assert.equal((await run({ body: Buffer.from('%PDF-1.4 x'), contentType: 'application/pdf' })).page.source_state, 'unavailable');
  assert.equal((await run({ body: Buffer.from('%PDF-1.4 x') })).page.source_state, 'unavailable', 'PDF bytes under a vague content type');
  assert.equal((await run({ status: 503 })).page.source_state, 'failed');
  assert.equal((await run({ status: 429 })).page.source_state, 'failed');
  const { FetchTrouble } = await import('../netguard.mjs');
  const down = await run(new FetchTrouble('timeout', 'slow'));
  assert.equal(down.page.source_state, 'failed');
  assert.match(down.page.source_note, /timeout/);
  const unsafe = await run({ body: tgz([{ name: '../x.tex', data: 'x' }]) });
  assert.equal(unsafe.page.source_state, 'failed');
  assert.match(unsafe.page.source_note, /refused/);
  assert.ok(!fs.existsSync(store.sourceDir(store.pageKey(unsafe.url))), 'an unsafe archive leaves nothing');
});
test('E: one request per paper — a failed or unavailable paper is not asked again, by a second enqueue or a restart', async () => {
  const url = mkPaper('e-once');
  store.setPaperIds(url, { arxiv_id: '2401.05555' });
  store.setSourceState(url, 'wanted');
  const log = [];
  const q = S.createSourceQueue({ get: fakeGet({ status: 404 }, log), gapMs: 0 });
  await q.enqueue(url); await q.enqueue(url); await q.enqueue(url);
  assert.equal(log.length, 1);
  assert.equal(store.readPage(url).source_state, 'unavailable');
  // a restart that cut a fetch off: `fetching` that no process is doing becomes failed, and stays failed
  const cut = mkPaper('e-cut');
  store.setPaperIds(cut, { arxiv_id: '2401.06666' });
  store.setSourceState(cut, 'wanted'); store.setSourceState(cut, 'fetching');
  const log2 = [];
  await S.createSourceQueue({ get: fakeGet({ body: okTar }, log2), gapMs: 0 }).enqueue(cut);
  assert.equal(log2.length, 0);
  assert.equal(store.readPage(cut).source_state, 'failed');
  assert.equal(store.readPage(cut).source_note, 'interrupted');
});
test('E: a gap between papers, one at a time, and a paper with no arXiv id is never asked for', async () => {
  const urls = ['e-g1', 'e-g2', 'e-g3'].map(n => { const u = mkPaper(n); store.setPaperIds(u, { arxiv_id: '2402.0000' + n.slice(-1) }); store.setSourceState(u, 'wanted'); return u; });
  const noId = mkPaper('e-noid'); store.setSourceState(noId, 'wanted');
  const sleeps = []; let clock = 1000; let overlap = 0, most = 0;
  const get = async () => { overlap++; most = Math.max(most, overlap); await new Promise(r => setTimeout(r, 5)); overlap--; return { status: 200, contentType: 'x', body: okTar }; };
  const q = S.createSourceQueue({ get, gapMs: 30000, clock: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; } });
  const done = [...urls, noId].map(u => q.enqueue(u));
  await Promise.all(done);
  assert.equal(most, 1, 'never two at once');
  assert.deepEqual(sleeps, [30000, 30000], 'nothing before the first, the gap before each next');
  assert.deepEqual(urls.map(u => store.readPage(u).source_state), ['held', 'held', 'held']);
  assert.equal(store.readPage(noId).source_state, 'wanted', 'no id, no request');
  assert.equal(q.pending, 0);
});
test('E: the policy is off unless the owner turns it on', () => {
  const was = process.env.BOTFERENCE_ARXIV_SOURCE;
  try {
    delete process.env.BOTFERENCE_ARXIV_SOURCE;
    assert.equal(S.sourcePolicy(), 'off');
    process.env.BOTFERENCE_ARXIV_SOURCE = 'yes';
    assert.equal(S.sourcePolicy(), 'off', 'only the word auto');
    process.env.BOTFERENCE_ARXIV_SOURCE = 'auto';
    assert.equal(S.sourcePolicy(), 'auto');
  } finally { if (was === undefined) delete process.env.BOTFERENCE_ARXIV_SOURCE; else process.env.BOTFERENCE_ARXIV_SOURCE = was; }
});
test('E: a paper saved — text layer, id, DOI and `wanted` set once, each by its own function; a scan is told by its empty text', () => {
  const url = mkPaper('e-note', { file_name: '2403.07777v1.pdf' });
  const html = '<section><h2>Page 1</h2><p>' + 'word '.repeat(60) + 'Preprint doi: 10.4321/xy.7</p></section>\n<section><h2>Page 2</h2><p>' + 'more '.repeat(60) + '</p></section>';
  store.saveSnapshot(url, html);
  store.upsertPage({ url, title: 'Paper', kind: 'pdf', file_name: '2403.07777v1.pdf' });
  const r = S.notePaperSaved(url, { html, pages: 2 });
  assert.deepEqual(r, { text_layer: 'text', arxiv_id: '2403.07777', doi: '10.4321/xy.7', source: 'wanted' });
  assert.equal(store.readPage(url).arxiv_version, 1);
  assert.equal(S.notePaperSaved(url, { html, pages: 2 }).source, 'wanted', 'again: nothing moves');
  const scan = mkPaper('e-scan');
  const s = S.notePaperSaved(scan, { html: '', pages: 8 });
  assert.deepEqual(s, { text_layer: 'scanned', arxiv_id: '', doi: '', source: 'none' });
  assert.equal(store.readPage(scan).page_count, 8);
  assert.equal(S.notePaperSaved(mkPaper('e-none')).text_layer, '', 'no pages and no text: nothing to judge');
  assert.equal(S.notePaperSaved('https://example.test/not-a-pdf', {}), null);
});

// ---- F ------------------------------------------------------------------------
test('F: the shelf block says where the pictures and the LaTeX are, the cheap order, and that a scan has pictures only — and stays short', () => {
  const b = chat.shelfBlock(store.DIR);
  assert.match(b, /snapshots\/<key>-p<N>\.png/);
  assert.match(b, /one for every page/);
  assert.match(b, /snapshots\/<key>-src\//);
  assert.match(b, /source "held"/);
  assert.match(b, /manifest\.json names the main \.tex/);
  assert.match(b, /Cheapest first: grep for the passage, read that one section or page, and open a page picture only when the text is not enough/);
  assert.match(b, /read the LaTeX if there is some, else look at the page picture/);
  assert.match(b, /text_layer "scanned" has pictures only/);
  assert.match(b, /text_layer \(text\|scanned\|mixed\), arxiv_id, doi, source/);
  assert.ok(b.split('\n').length <= 10 && b.length < 1700, `${b.split('\n').length} lines, ${b.length} chars`);
});

// ---- G ------------------------------------------------------------------------
test('G: the backfill sets the text layer from the saved snapshot and marks arXiv ids from file names `wanted`; it fetches nothing; retry puts failed back', async () => {
  const cli = await import('../paper-cli.mjs');
  const text = '<section><h2>Page 1</h2><p>' + 'word '.repeat(40) + '</p></section>';
  const a = mkPaper('g-a', { file_name: '2404.11111v1.pdf' }); store.saveSnapshot(a, text);
  const b = mkPaper('g-b'); store.saveSnapshot(b, '<section><h2>Page 1</h2><p>ab</p></section>');
  const c = mkPaper('g-c');                                  // no snapshot at all: nothing to judge
  store.upsertPage({ url: a, title: 'A', kind: 'pdf', file_name: '2404.11111v1.pdf' });
  const lines = [];
  assert.equal(await cli.main(['backfill', '--dry'], { say: s => lines.push(s) }), 0);
  assert.equal(store.readPage(a).text_layer, undefined, 'a dry run changes nothing');
  assert.equal(await cli.main(['backfill'], { say: s => lines.push(s) }), 0);
  assert.equal(store.readPage(a).text_layer, 'text');
  assert.equal(store.readPage(a).arxiv_id, '2404.11111');
  assert.equal(store.sourceStateOf(store.readPage(a)), 'wanted');
  assert.equal(store.readPage(b).text_layer, 'scanned', 'two letters on the only page is no text layer');
  assert.equal(store.readPage(c).text_layer, undefined);
  assert.ok(!fs.existsSync(store.sourceDir(store.pageKey(a))), 'backfill never fetches');
  // fetch goes through the queue it is given (here a fake): one paper, one request
  const log = [];
  const q = S.createSourceQueue({ get: fakeGet({ body: okTar }, log), gapMs: 0 });
  await cli.main(['fetch', store.pageKey(a)], { say: s => lines.push(s), queue: q, gapMs: 0 });
  assert.equal(log.length, 1);
  assert.match(log[0].url, /e-print\/2404\.11111v1$/);
  assert.equal(store.sourceStateOf(store.readPage(a)), 'held');
  const f = mkPaper('g-f'); store.setPaperIds(f, { arxiv_id: '2404.22222' });
  store.setSourceState(f, 'wanted'); store.setSourceState(f, 'fetching'); store.setSourceState(f, 'failed', 'x');
  await cli.main(['retry'], { say: s => lines.push(s) });
  assert.equal(store.sourceStateOf(store.readPage(f)), 'wanted');
  assert.equal(await cli.main(['nonsense'], { say: s => lines.push(s) }), 2);
});
