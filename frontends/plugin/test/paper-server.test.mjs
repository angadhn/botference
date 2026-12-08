// paper-server.test.mjs — a paper through the companion: saved when opened, a picture per page, text or scan.
//
//   node --test test/paper-server.test.mjs
//
// The paper is invented; no network is used (the source fetch is off by default and stays off here).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const h = createHarness({ server: path.join(here, '..', 'server.mjs'), tag: 'paper', waitMs: 8000 });
const PNG = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('page' + n)]);
const pageHtml = (n, words) => `<section><h2>Page ${n}</h2><p>${'word '.repeat(words)}</p></section>`;

test('a paper: record and text on open, a receipt, text layer, arXiv id, pictures held, a scan, cleanup', async t => {
  const root = h.tmp('root');
  fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
  const srv = await h.startServer({ root, args: ['--no-agents'] });
  t.after(() => h.cleanup());
  const base = srv.base;
  const data = path.join(root, '.botference', 'plugin');
  const URL_ = 'bfp-pdf://text/' + 'ab'.repeat(32);
  const key = crypto.createHash('sha1').update(URL_).digest('hex');
  const pageOf = async () => (await GET(base, '/page?url=' + encodeURIComponent(URL_))).json;

  // opened, no comment
  assert.equal((await POST(base, '/page', { url: URL_, title: 'An Invented Paper', site: 'local pdf', kind: 'pdf', file_name: '2403.07777v2.pdf' })).status, 200);
  let p = await pageOf();
  assert.equal(p.snapshot, undefined, 'nothing held yet');
  assert.deepEqual(p.pictures, [], 'and no page pictures');

  const html = pageHtml(1, 80) + '\n' + pageHtml(2, 80) + '\n' + pageHtml(3, 80);
  const snap = await POST(base, '/snapshot', { url: URL_, html, sig: 'p1:abc', pages: 3, meta: 'An Invented Paper | arXiv:2403.07777v2' });
  assert.equal(snap.json.stored, true);
  assert.deepEqual(snap.json.paper, { text_layer: 'text', arxiv_id: '2403.07777', doi: '', source: 'wanted' });
  p = await pageOf();
  assert.equal(p.snapshot.sig, 'p1:abc', 'the receipt is reported, so an opened paper already held is not sent again');
  assert.equal(p.text_layer, 'text');
  assert.equal(p.arxiv_id, '2403.07777');
  assert.equal(p.arxiv_version, 2);
  assert.equal(p.source_state, 'wanted');
  assert.equal(p.page_count, 3);
  const row = (await GET(base, '/index')).json[key];
  assert.equal(row.text_layer, 'text');
  assert.equal(row.arxiv_id, '2403.07777');
  assert.equal(row.source, 'wanted');
  assert.equal(row.pages, 3);
  assert.equal(row.kind, 'pdf');

  // source fetching is off by default: nothing moved past wanted, and nothing went out
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await pageOf()).source_state, 'wanted');
  assert.ok(!fs.existsSync(path.join(data, 'snapshots', key + '-src')));

  // a picture of every page; the companion says which it holds
  for (const n of [1, 2]) {
    const r = await POST(base, '/page-image', { url: URL_, page: n, data: 'data:image/png;base64,' + PNG(n).toString('base64') });
    assert.equal(r.json.stored, true);
  }
  assert.deepEqual((await pageOf()).pictures, [1, 2]);
  assert.equal((await POST(base, '/page-image', { url: URL_, page: 2, data: PNG(2).toString('base64') })).json.unchanged, true);
  const far = await POST(base, '/page-image', { url: URL_, page: 5000, data: PNG(9).toString('base64') });
  assert.equal(far.json.stored, false);
  assert.match(far.json.reason, /limit/);
  assert.ok(fs.existsSync(path.join(data, 'snapshots', key + '-p1.png')));

  // delete: record, text, pictures
  assert.equal((await POST(base, '/delete-page', { url: URL_ })).status, 200);
  assert.deepEqual(fs.readdirSync(path.join(data, 'snapshots')).filter(f => f.startsWith(key)), []);

  // a scan: opened, no words at all
  const SCAN = 'bfp-pdf://sha256/' + 'cd'.repeat(32);
  await POST(base, '/page', { url: SCAN, title: 'Scanned', site: 'local pdf', kind: 'pdf', file_name: 'scan.pdf' });
  const s = await POST(base, '/snapshot', { url: SCAN, html: '', pages: 6 });
  assert.equal(s.json.stored, false);
  assert.deepEqual(s.json.paper, { text_layer: 'scanned', arxiv_id: '', doi: '', source: 'none' });
  const sp = (await GET(base, '/page?url=' + encodeURIComponent(SCAN))).json;
  assert.equal(sp.text_layer, 'scanned');
  assert.equal(sp.snapshot, undefined, 'no text is saved for a scan');
  const scanKey = crypto.createHash('sha1').update(SCAN).digest('hex');
  assert.equal((await GET(base, '/index')).json[scanKey].text_layer, 'scanned');
  // its pictures are still saved
  assert.equal((await POST(base, '/page-image', { url: SCAN, page: 1, data: PNG(1).toString('base64') })).json.stored, true);

  // an article is not a paper: no paper fields, the snapshot works as before
  const ART = 'https://example.test/a';
  await POST(base, '/page', { url: ART, title: 'A', kind: 'article' });
  const a = await POST(base, '/snapshot', { url: ART, html: '<p>hello</p>', pages: 4 });
  assert.equal(a.json.stored, true);
  assert.equal(a.json.paper, undefined);
});
