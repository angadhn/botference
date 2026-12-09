// clip-bookmarks.test.mjs — bookmarks for a CLIPPING (the owner's web essays in the Hub's Reading view), kept beside the Library's: the one identity
// function, a clipping's page as the section, the snippet cut here from the page text, the existing library bookmarks untouched, and the clipping's
// bookmarks leaving with it. Invented text, a throwaway root.
//
//   node --test test/clip-bookmarks.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-clipbm-'));
const store = await import('../store.mjs');
const L = await import('../hub-library.mjs');
const { splitOf, wholeOf, carryPlace } = await import('../clippings.mjs');

const CLIP = 'aaaaaaaaaaaaaaaa';
// (headings every 150 paragraphs, so the essay is several sections; the old size split is what the bookmarks of an earlier day were made under)
const withHeads = Array.from({ length: 1200 }, (_, i) => (i % 150 === 0 ? `## Section ${i / 150 + 1}\n\n` : '') + `Paragraph ${i + 1} of an invented essay about harbours and the slow tide.`).join('\n\n');
const C0 = { body: withHeads, splitInfo: splitOf(withHeads) };
const pages = C0.splitInfo.parts;
let listed = true;
const clips = { live: id => listed && id === CLIP, page: (id, n) => (listed && id === CLIP && n >= 1 && n <= pages.length ? pages[n - 1].text : null),
  whole: (id, n, off) => wholeOf(C0.splitInfo, n, off), splitName: () => C0.splitInfo.split, carry: (id, b) => carryPlace(C0, b) };
const lib = L.createLibrary({ store, clips });
const file = path.join(store.DIR, 'library-bookmarks.json');

test('one named list of identity kinds and one function that says which', () => {
  assert.deepEqual([...L.IDENTITY_KINDS], ['library', 'clipping']);
  assert.equal(L.identityKind('a'.repeat(40)), 'library'); assert.equal(L.identityKind(CLIP), 'clipping');
  for (const bad of ['', 'x', 'a'.repeat(39), 'a'.repeat(17), 'G'.repeat(16), null, undefined]) assert.equal(L.identityKind(bad), null, String(bad));
  assert.equal(lib.bookmark('G'.repeat(16), { op: 'list' }).code, 'unknown');
});

test('a clipping: the page is the section; the snippet is cut from the saved page text, never from the request; reading order; list; rename; remove; own file 0600', () => {
  assert.ok(pages.length >= 2, 'a long clipping is several pages');
  const t2 = pages[1].text;
  const at = t2.indexOf('Paragraph', 200);
  const a = lib.bookmark(CLIP, { op: 'add', id: 'bmclip01', section: 2, offset: at, label: ' the tide ', snippet: 'FORGED' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.bookmarks[0].snippet, t2.slice(at, at + 400).replace(/\s+/g, ' ').trim().slice(0, 120));
  assert.ok(!JSON.stringify(a).includes('FORGED'));
  assert.equal(a.bookmarks[0].label, 'the tide');
  const b = lib.bookmark(CLIP, { op: 'add', id: 'bmclip02', section: 1, offset: 0 });
  assert.deepEqual(b.bookmarks.map(x => [x.id, x.section]), [['bmclip02', 1], ['bmclip01', 2]], 'page order, then offset');
  assert.deepEqual(lib.bookmark(CLIP, { op: 'list' }).bookmarks.map(x => x.id), ['bmclip02', 'bmclip01']);
  assert.equal(lib.bookmark(CLIP, { op: 'rename', id: 'bmclip02', label: 'start' }).bookmarks[0].label, 'start');
  assert.equal(lib.bookmark(CLIP, { op: 'remove', id: 'bmclip02' }).bookmarks.length, 1);
  for (const bad of [{ section: 0, offset: 0 }, { section: pages.length + 1, offset: 0 }, { section: 1, offset: -1 }, { section: 1.5, offset: 0 }]) assert.ok(lib.bookmark(CLIP, { op: 'add', ...bad }).code, JSON.stringify(bad));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('library bookmarks are unaffected: a record key still works beside it, and a clipping entry is not pruned by a library write', () => {
  const url = 'bfp-book://isbn/9780000000099', key = store.pageKey(url);
  store.upsertPage({ url, title: 'An Invented Book', kind: 'book', article_meta: { title: 'An Invented Book' } });
  store.saveSnapshot(url, '<section><h2>Section 1: One</h2><p>The only words here.</p></section>');
  const r = lib.bookmark(key, { op: 'add', id: 'bmbook01', section: 1, offset: 4 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(all).sort(), [CLIP, key].sort());
});

test('a clipping taken off the list: its bookmarks go (dropBookmarks, and lazily at the next write); the library entry stays; bad identity refuses', () => {
  assert.equal(lib.dropBookmarks('b'.repeat(40)), false, 'only a clipping id');
  assert.equal(lib.dropBookmarks(CLIP), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[CLIP], undefined);
  lib.bookmark(CLIP, { op: 'add', id: 'bmclip03', section: 1, offset: 0 });
  listed = false;
  assert.equal(lib.bookmark(CLIP, { op: 'list' }).code, 'unknown');
  const url = 'bfp-book://isbn/9780000000099', key = store.pageKey(url);
  lib.bookmark(key, { op: 'rename', id: 'bmbook01', label: 'x' });   // any write prunes what is no longer live
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), [key]);
  listed = true;
});

test('a long clipping stays cheap: 100 bookmarks on a 7-page, 1200-paragraph essay, each add and list well inside a moment', () => {
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) assert.equal(lib.bookmark(CLIP, { op: 'add', id: `bmlong${String(i).padStart(2, '0')}`, section: 1 + (i % pages.length), offset: i * 7 }).ok, true);
  assert.equal(lib.bookmark(CLIP, { op: 'add', id: 'bmover001', section: 1, offset: 0 }).code, 'too-many');
  assert.ok(performance.now() - t0 < 4000, `${Math.round(performance.now() - t0)} ms`);
});
