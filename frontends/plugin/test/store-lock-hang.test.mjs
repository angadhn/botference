// store-lock-hang.test.mjs — the store lock can never hang a save. Each state that once made withStoreLock loop for ever at full CPU runs in a CHILD process under a hard
// timeout, so a hang fails the test instead of hanging the suite; and two real processes writing the same store lose no index row and leave no lock file.
//
//   node --test test/store-lock-hang.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE = path.join(HERE, '..', 'store.mjs');
const CLI = path.join(HERE, '..', 'library-note-cli.mjs');
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString());

// state: what is made at the lock's place before the save. Prints { ms, code } as JSON.
const CHILD = `
import fs from 'node:fs'; import path from 'node:path';
const store = await import(process.env.STORE);
const LOCK = path.join(store.DIR, '.store.lock');
store.upsertPage({ url: 'https://a.example.test/x', title: 'x' });
const state = process.env.STATE;
if (state === 'unreadable') { fs.writeFileSync(LOCK, process.pid + ' tok'); fs.chmodSync(LOCK, 0); }
if (state === 'folder') fs.mkdirSync(LOCK);
if (state === 'readonly') { fs.writeFileSync(LOCK, process.env.DEAD + ' tok'); fs.chmodSync(store.DIR, 0o500); }
const p = store.readPage('https://a.example.test/x');
const t = Date.now(); let code = '';
try { store.savePage(p); } catch (e) { code = e.code || String(e); }
const ms = Date.now() - t;
fs.chmodSync(store.DIR, 0o700);
if (state === 'unreadable') fs.chmodSync(LOCK, 0o600);
process.stdout.write(JSON.stringify({ ms, code }));
`;
const run = state => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-lockhang-'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], { env: { ...process.env, BOTFERENCE_PROJECT_ROOT: root, STORE, STATE: state, DEAD: String(deadPid()) }, timeout: 5000, encoding: 'utf8' });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(r.error, undefined, `${state}: the child hung or failed (${r.error && r.error.code})`);
  return JSON.parse(r.stdout);
};

test('a lock file that cannot be read: the save goes on unlocked after the short wait', () => {
  const r = run('unreadable');
  assert.ok(r.ms < 1000, `${r.ms} ms`); assert.equal(r.code, '');
});
test('a read-only folder holding a dead process\'s lock: the save fails as it did before the lock existed, in the short wait', () => {
  const r = run('readonly');
  assert.ok(r.ms < 1000, `${r.ms} ms`); assert.equal(r.code, 'EACCES');
});
test('a folder named .store.lock: the save goes on unlocked after the short wait', () => {
  const r = run('folder');
  assert.ok(r.ms < 1000, `${r.ms} ms`); assert.equal(r.code, '');
});

test('two processes, one saving a record in a loop and one adding notes through the command line: no index row is lost and no lock file is left', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-two-'));
  const env = { ...process.env, BOTFERENCE_PROJECT_ROOT: root };
  const seed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const s = await import(process.env.STORE);
    s.upsertPage({ url: 'https://saver.example.test/p', title: 'saver' });
    s.upsertPage({ url: 'bfp-book://physical/seedbook', title: 'Paper', kind: 'book' }); s.setHolding(s.pageKey('bfp-book://physical/seedbook'), 'physical');
    process.stdout.write(s.pageKey('bfp-book://physical/seedbook'));`], { env: { ...env, STORE }, encoding: 'utf8', timeout: 10000 });
  assert.equal(seed.status, 0, seed.stderr);
  const key = seed.stdout.trim();
  const saver = spawn(process.execPath, ['--input-type=module', '-e', `
    const s = await import(process.env.STORE);
    for (let i = 0; i < 150; i++) { const p = s.readPage('https://saver.example.test/p'); s.savePage(p); }`], { env: { ...env, STORE }, stdio: 'ignore' });
  const saverDone = new Promise(r => saver.on('exit', r));
  let ok = 0;
  for (let i = 0; i < 12; i++) {
    const r = spawnSync(process.execPath, [CLI, 'add', '--book', key, '--note', `note ${i}`, '--page', String(i + 1), '--json'], { env, encoding: 'utf8', timeout: 10000 });
    if (r.status === 0 && JSON.parse(r.stdout).ok) ok++;
  }
  assert.equal(await saverDone, 0);
  assert.equal(ok, 12, 'every command-line add succeeded');
  const check = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const s = await import(process.env.STORE); const fs = await import('node:fs'); const path = await import('node:path');
    const idx = s.readIndex();
    process.stdout.write(JSON.stringify({ rows: Object.keys(idx).length, saver: !!idx[s.pageKey('https://saver.example.test/p')], book: !!idx['${key}'],
      notes: (s.readPage(idx['${key}'].url).threads || []).length, lock: fs.readdirSync(s.DIR).filter(f => f.includes('.store.lock')) }));`], { env: { ...env, STORE }, encoding: 'utf8', timeout: 10000 });
  const c = JSON.parse(check.stdout);
  assert.deepEqual({ rows: c.rows, saver: c.saver, book: c.book, notes: c.notes, lock: c.lock }, { rows: 2, saver: true, book: true, notes: 12, lock: [] });
  fs.rmSync(root, { recursive: true, force: true });
});
