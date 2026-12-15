// library-note-race.test.mjs — the note command and the companion write the same record: nothing the companion wrote while a note was being placed is lost, a note is
// kept once, and the store lock never freezes a save for long, never outlives a dead holder, and is never deleted by one who does not hold it.
//
//   node --test test/library-note-race.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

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

test('a save that is overwritten by a copy read earlier is retried on a fresh read: the note once, the companion\'s reply kept', () => {
  const url = 'bfp-book://physical/abc';
  store.upsertPage({ url, title: 'Paper', kind: 'book' }); store.setHolding(store.pageKey(url), 'physical');
  let n = 0;
  const shim = { ...store, savePage: p => {
    n++;
    if (n === 1) { const old = store.readPage(url); store.addThread(old, { quote: '', text: 'COMPANION', author: 'owner' }); const r = store.savePage(p); store.savePage(old); return r; }
    return store.savePage(p);
  } };
  const r = createLibraryNote({ store: shim, library: createLibrary({ store }) }).add({ book: store.pageKey(url), note: 'cli note', page: 4 });
  assert.equal(r.ok, true);
  const got = texts(url);
  assert.equal(got.filter(x => x === 'cli note').length, 1, 'one copy of the note');
  assert.equal(got.filter(x => x === 'COMPANION').length, 1, 'the companion\'s reply is kept');
});

test('add-book and edit run inside the store lock', () => {
  let depth = 0, inside = [];
  const shim = { ...store, withStoreLock: fn => { depth++; try { return fn(); } finally { depth--; } }, upsertPage: (...a) => { inside.push(['upsert', depth]); return store.upsertPage(...a); },
    savePage: (...a) => { inside.push(['save', depth]); return store.savePage(...a); } };
  const N = createLibraryNote({ store: shim, library: real });
  const b = N.addBook({ title: 'Locked Invented Book' });
  assert.equal(b.ok, true);
  const a = N.add({ book: b.key, note: 'a note', page: 2 });
  const ts = store.readPage(store.readPageByKey(b.key).url).threads.find(t => t.id === a.id).msgs[0].ts;
  const e = N.edit({ key: b.key, thread_id: a.id, text: 'changed', ts });
  assert.equal(e.ok, true, JSON.stringify(e));
  assert.ok(inside.length >= 3 && inside.every(([, d]) => d > 0), JSON.stringify(inside));
});

// ---- the store lock ----
const LOCK = path.join(store.DIR, '.store.lock');
const deadPid = () => { const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']); return Number(r.stdout.toString()); };
const timeSave = () => { const p = store.readPage(URL_A); const t = process.hrtime.bigint(); store.savePage(p); return Number(process.hrtime.bigint() - t) / 1e6; };

test('a lock left by a dead holder is taken over at once', () => {
  fs.writeFileSync(LOCK, `${deadPid()} deadtoken`);
  const ms = timeSave();
  assert.ok(ms < 50, `${ms} ms`);
  assert.equal(fs.existsSync(LOCK), false, 'and released');
  assert.deepEqual(fs.readdirSync(store.DIR).filter(f => f.includes('.store.lock')), [], 'no stale file left behind');
});

test('a lock held by a live process costs at most the short wait, and is left to its holder', () => {
  const mine = `${process.pid} someone-elses-token`;
  fs.writeFileSync(LOCK, mine);
  const ms = timeSave();
  assert.ok(ms < 400, `${ms} ms`);
  assert.equal(fs.readFileSync(LOCK, 'utf8'), mine, 'a lock that is not ours is never deleted');
  fs.rmSync(LOCK);
});

test('the lock names its holder while held, and release removes only our own', () => {
  let seen = '';
  store.withStoreLock(() => { seen = fs.readFileSync(LOCK, 'utf8'); });
  assert.match(seen, new RegExp(`^${process.pid} [0-9a-f]{16}$`));
  assert.equal(fs.existsSync(LOCK), false);
  // another process took the lock over meanwhile (ours was judged stale): release leaves theirs
  store.withStoreLock(() => { fs.writeFileSync(LOCK, `${process.pid} theirs`); });
  assert.equal(fs.readFileSync(LOCK, 'utf8'), `${process.pid} theirs`);
  fs.rmSync(LOCK);
});

test('a lock older than ten seconds is taken over whoever holds it', () => {
  fs.writeFileSync(LOCK, `${process.pid} old`);
  const old = new Date(Date.now() - 11_000); fs.utimesSync(LOCK, old, old);
  assert.ok(timeSave() < 50);
  assert.equal(fs.existsSync(LOCK), false);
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
