// library-essays.test.mjs — one Library: essays (clippings) listed with the books and papers, a kind asked for, the two shelves for all three through
// the one identity function, and an essay taken off its list only from Not reading. Invented data, a throwaway root.
//
//   node --test test/library-essays.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-libess-'));
const store = await import('../store.mjs');
const L = await import('../hub-library.mjs');
fs.mkdirSync(store.DIR, { recursive: true });

const E1 = 'aaaaaaaaaaaaaaaa', E2 = 'bbbbbbbbbbbbbbbb';
let listed = [{ id: E1, title: 'A Harbour Essay', author: 'A. Writer' }, { id: E2, title: 'A Lamp Essay', author: '' }];
const clips = { live: id => listed.some(e => e.id === id), all: () => listed, page: () => null, whole: () => 0, splitName: () => 'continuous', carry: () => null };
const lib = L.createLibrary({ store, clips });

test('one named list of list kinds: essay, book, pdf', () => {
  assert.deepEqual([...L.LIST_KINDS], ['essay', 'book', 'pdf']);
});

test('essays are listed with a kind and a shelf; the default shelf is Currently reading; a kind narrows the list; a shelf narrows it', () => {
  const all = lib.list({});
  assert.deepEqual(all.books.map(b => [b.key, b.kind, b.shelf]), [[E1, 'essay', 'reading'], [E2, 'essay', 'reading']]);
  assert.equal(lib.list({ kind: 'book' }).books.length, 0);
  assert.equal(lib.list({ kind: 'essay', shelf: 'not-reading' }).books.length, 0);
  assert.equal(all.total, 2);
});

test('an essay goes to Not reading through the same shelf store; an unlisted one is refused; it is read back; stale entries drop at the next write', () => {
  assert.equal(lib.known(E1), true); assert.equal(lib.known('cccccccccccccccc'), false);
  assert.deepEqual(lib.setShelf(E1, 'not-reading'), { ok: true, shelf: 'not-reading' });
  assert.equal(lib.shelfOf(E1), 'not-reading');
  assert.deepEqual(lib.list({ kind: 'essay', shelf: 'not-reading' }).books.map(b => b.key), [E1]);
  assert.deepEqual(lib.list({ kind: 'essay', shelf: 'reading' }).books.map(b => b.key), [E2]);
  assert.equal(lib.setShelf('cccccccccccccccc', 'not-reading').code, 'unknown');
  assert.equal(lib.setShelf(E1, 'done').code, 'bad-shelf');
  listed = [listed[1]];
  lib.setShelf(E2, 'not-reading');
  const kept = JSON.parse(fs.readFileSync(path.join(store.DIR, 'library-shelves.json'), 'utf8'));
  assert.deepEqual(Object.keys(kept), [E2], 'an essay no longer listed has no shelf entry');
  assert.deepEqual(lib.setShelf(E2, 'reading'), { ok: true, shelf: 'reading' });
});

test('paging: books and papers first, then essays, one running offset', () => {
  listed = Array.from({ length: 35 }, (_, i) => ({ id: i.toString(16).padStart(16, '0'), title: 'Essay ' + i, author: '' }));
  const p1 = lib.list({ offset: 0, limit: 30 }), p2 = lib.list({ offset: p1.next, limit: 30 });
  assert.equal(p1.books.length, 30); assert.equal(p1.next, 30); assert.equal(p2.books.length, 5); assert.equal(p2.next, null);
  assert.equal(new Set([...p1.books, ...p2.books].map(b => b.key)).size, 35);
});
