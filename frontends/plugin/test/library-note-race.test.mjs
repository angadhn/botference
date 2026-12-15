// library-note-race.test.mjs — the companion is the only writer of a note: what a companion-side thread wrote while a passage was being placed survives, a note is kept
// once, add is one synchronous run, store.mjs holds no lock; and the command line's --from byte-order mark and --json usage errors.
//
//   node --test test/library-note-race.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-race-'));
const store = await import('../store.mjs');
const { createLibrary } = await import('../hub-library.mjs');
const { createLibraryNote } = await import('../library-note.mjs');
const { main } = await import('../library-note-cli.mjs');
const Adapters = createRequire(import.meta.url)('../extension/adapters.js');

const URL_A = 'bfp-book://isbn/9780000000002';
store.upsertPage({ url: URL_A, title: 'Invented', kind: 'book', article_meta: { title: 'Invented' } });
store.saveSnapshot(URL_A, Adapters.bookSnapshotHtml([{ index: 0, title: 'Chapter 1', lines: ['The keeper climbed the stair and counted the steps one by one before he lit the lamp.'] }]));
const keyA = store.pageKey(URL_A);
const real = createLibrary({ store });
const texts = url => (store.readPage(url).threads || []).map(t => t.msgs[0].text);

test('a thread the companion adds while a passage is being placed survives, and the note is kept once', () => {
  const library = new Proxy(real, { get(t, k) {
    if (k !== 'placeQuote') return t[k];
    return (...a) => { const r = t.placeQuote(...a); const p = store.readPage(URL_A); store.addThread(p, { quote: 'the lamp', text: 'COMPANION REPLY', author: 'owner' }); store.savePage(p); return r; };
  } });
  const r = createLibraryNote({ store, library }).add({ book: keyA, quote: 'counted the steps one by one', note: 'cli note' });
  assert.equal(r.ok, true);
  const got = texts(URL_A);
  assert.equal(got.filter(x => x === 'COMPANION REPLY').length, 1, 'the companion\'s thread is still there');
  assert.equal(got.filter(x => x === 'cli note').length, 1, 'the note is there once');
});

test('add is one synchronous run (no await between the fresh read and the save), so no other handler of the single-threaded companion can come between them', () => {
  const r = createLibraryNote({ store, library: real }).add({ book: keyA, quote: 'one by one before he lit the lamp', note: 'sync note' });
  assert.equal(typeof (r && r.then), 'undefined', 'add answers at once, not with a promise');
  assert.equal(r.ok, true);
  const dup = createLibraryNote({ store, library: real }).add({ book: keyA, quote: 'one by one before he lit the lamp', note: 'sync note' });
  assert.equal(dup.duplicate, true, 'the same note again is found on the fresh read');
  assert.equal(texts(URL_A).filter(x => x === 'sync note').length, 1);
});

test('store.mjs has no lock: no withStoreLock, no .store.lock', () => {
  assert.equal(store.withStoreLock, undefined);
  const src = fs.readFileSync(new URL('../store.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /withStoreLock|\.store\.lock|Atomics\.wait/);
});

// ---- the command line ----
test('--from takes a JSON file that starts with a byte-order mark', async () => {
  const f = path.join(process.env.BOTFERENCE_PROJECT_ROOT, 'bom.json');
  fs.writeFileSync(f, '﻿' + JSON.stringify({ title: 'Bom Invented Book' }));
  const out = []; const code = await main(['add-book', '--from', f, '--json'], { note: createLibraryNote({ store, library: real }), say: s => out.push(s) });
  assert.equal(code, 0, out.join('\n'));
  assert.equal(JSON.parse(out[0]).ok, true);
});

test('a usage error is JSON when --json is given', async () => {
  const out = []; const code = await main(['add-book', '--json'], { note: createLibraryNote({ store, library: real }), say: s => out.push(s) });
  assert.equal(code, 2);
  const j = JSON.parse(out.join('\n'));
  assert.equal(j.ok, false); assert.equal(j.code, 'usage'); assert.match(j.say, /--title/);
  const out2 = []; await main(['--json'], { note: null, say: s => out2.push(s) });
  assert.equal(JSON.parse(out2.join('\n')).code, 'usage');
});
