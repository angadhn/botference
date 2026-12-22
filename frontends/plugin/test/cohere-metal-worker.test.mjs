// The opt-in metal worker: the one choice function, the one fallback move, and the broker driving a FAKE
// metal worker (a node script speaking the line protocol). No model, no Swift, no Python needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCohereBroker, cohereConfig, chooseCohereWorker, COHERE_WORKERS } from '../../shared/cohere-transcribe.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-cohere-metal-test-'));
const hf = path.join(dir, 'hf'); fs.mkdirSync(hf);
const model = path.join(dir, 'model'); fs.mkdirSync(model);
const control = path.join(dir, 'control');
const setCtl = v => fs.writeFileSync(control, v);

// One fake program speaks for both workers; its first argument line tells which one it is.
const fake = path.join(dir, 'fake.mjs');
fs.writeFileSync(fake, `
import readline from 'node:readline'; import fs from 'node:fs';
const ctl = () => { try { return fs.readFileSync(${JSON.stringify(control)}, 'utf8').trim(); } catch { return ''; } };
const who = process.argv[2];                       // 'metal' or 'torch'
if (who === 'metal' && (process.argv[3] !== '--model' || !fs.statSync(process.argv[4]).isDirectory())) process.exit(2);
if (who === 'metal' && ctl() === 'metal-dead-on-start') process.exit(1);
console.log(JSON.stringify({ ready: true }));
readline.createInterface({ input: process.stdin }).on('line', l => {
  const r = JSON.parse(l);
  if (who === 'metal' && ctl() === 'metal-crash') process.exit(3);
  const live = typeof r.pcm === 'string';
  const out = { ok: true, text: who + ' ' + (live ? 'live' : 'batch ' + r.wav) };
  if (live && r.timestamps) out.words = [{ text: who, start: 0.0, end: 0.24 }, { text: 'live', start: 0.24, end: 0.48 }];
  console.log(JSON.stringify(out));
});
`);
const wrap = (name, who) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${fake}" ${who} "$@"\n`, { mode: 0o755 });
  return p;
};
const metalBin = wrap('metal-bin', 'metal');
const python = wrap('python', 'torch');
const worker = path.join(dir, 'unused-worker.py'); fs.writeFileSync(worker, '');

const makeLog = () => { const lines = []; return { lines, log: m => lines.push(m) }; };
const make = (over = {}) => {
  const { lines, log } = makeLog();
  const b = createCohereBroker({ python, worker, hf, metal: { binary: metalBin, model }, workerKind: 'metal',
    startupMs: 5000, requestMs: 5000, idleMs: 0, log, ...over });
  return { b, lines };
};
const pcm = new Float32Array(1600);

test('worker list is named and the choice function covers every branch', () => {
  assert.deepEqual([...COHERE_WORKERS], ['torch', 'metal']);
  const ok = { metalReady: true }, no = { metalReady: false };
  for (const requested of [undefined, null, '']) for (const m of [ok, no]) assert.deepEqual(chooseCohereWorker({ requested, ...m }), { worker: 'torch', why: null });
  assert.deepEqual(chooseCohereWorker({ requested: 'torch', ...ok }), { worker: 'torch', why: null });
  assert.deepEqual(chooseCohereWorker({ requested: 'metal', ...ok }), { worker: 'metal', why: null });
  assert.deepEqual(chooseCohereWorker({ requested: ' Metal ', ...ok }), { worker: 'metal', why: null });
  const missing = chooseCohereWorker({ requested: 'metal', ...no });
  assert.equal(missing.worker, 'torch'); assert.match(missing.why, /missing; using torch/);
  const odd = chooseCohereWorker({ requested: 'gpu', ...ok });
  assert.equal(odd.worker, 'torch'); assert.match(odd.why, /not one of torch, metal/);
});

test('config: default is torch; metal only when helper and model folder both exist', () => {
  const env = { BOTFERENCE_COHERE_HOME: dir, BOTFERENCE_COHERE_METAL_BIN: metalBin, BOTFERENCE_COHERE_METAL_MODEL: model };
  assert.equal(cohereConfig({ ...env }).workerKind, 'torch');
  assert.equal(cohereConfig({ ...env, BOTFERENCE_COHERE_ENGINE: 'metal' }).workerKind, 'metal');
  const noBin = cohereConfig({ ...env, BOTFERENCE_COHERE_ENGINE: 'metal', BOTFERENCE_COHERE_METAL_BIN: path.join(dir, 'nope') });
  assert.equal(noBin.workerKind, 'torch'); assert.ok(noBin.workerNote);
  const noModel = cohereConfig({ ...env, BOTFERENCE_COHERE_ENGINE: 'metal', BOTFERENCE_COHERE_METAL_MODEL: path.join(dir, 'nope') });
  assert.equal(noModel.workerKind, 'torch'); assert.ok(noModel.workerNote);
  assert.equal(cohereConfig({ ...env, BOTFERENCE_COHERE_ENGINE: 'metal' }).workerNote, null);
  // a model folder that is a plain file is not a model folder
  assert.equal(cohereConfig({ ...env, BOTFERENCE_COHERE_ENGINE: 'metal', BOTFERENCE_COHERE_METAL_MODEL: metalBin }).workerKind, 'torch');
});

test('worker move: metal -> torch only; everything else is refused and changes nothing', () => {
  const { b } = make();
  assert.equal(b.worker, 'metal');
  assert.throws(() => b._moveWorker('metal'), /illegal worker move metal -> metal/);
  assert.throws(() => b._moveWorker('nonsense'), /unknown worker/);
  assert.equal(b.worker, 'metal');
  b._moveWorker('torch'); assert.equal(b.worker, 'torch');
  assert.throws(() => b._moveWorker('metal'), /illegal worker move torch -> metal/);
  assert.throws(() => b._moveWorker('torch'), /illegal worker move/);
  assert.equal(b.worker, 'torch');
  assert.throws(() => createCohereBroker({ workerKind: 'gpu' }), /unknown worker/);
});

test('broker with the fake metal worker: batch clip, live request with words, status names it', async () => {
  const { b, lines } = make(); setCtl('');
  assert.deepEqual(b.status(), { state: 'off', installed: true, modes: ['clean', 'verbatim'], worker: 'metal' });
  const r = await b.transcribe({ wav: 'a.wav', mode: 'clean' });
  assert.deepEqual(r, { ok: true, text: 'metal batch a.wav' });
  const l = await b.transcribeLive({ pcm, kind: 'final', timestamps: true });
  assert.equal(l.text, 'metal live'); assert.equal(l.words.length, 2); assert.equal(l.words[1].end, 0.48);
  assert.equal(b.state, 'ready'); assert.equal(b.worker, 'metal'); assert.equal(b.status().worker, 'metal');
  b.stop();
  assert.deepEqual(lines, ['using the metal worker']);
});

test('default broker (no workerKind) is torch and says nothing', async () => {
  const { lines, log } = makeLog(); setCtl('');
  const b = createCohereBroker({ python, worker, hf, startupMs: 5000, requestMs: 5000, idleMs: 0, log });
  assert.equal(b.worker, 'torch'); assert.equal(b.status().worker, 'torch');
  assert.equal((await b.transcribe({ wav: 'a.wav', mode: 'clean' })).text, 'torch batch a.wav');
  b.stop(); assert.deepEqual(lines, []);
});

test('metal worker dies mid-request: failed, then torch for the rest of the process, said once', async () => {
  const { b, lines } = make(); setCtl('');
  await b.transcribe({ wav: 'a.wav', mode: 'clean' });
  setCtl('metal-crash');
  await assert.rejects(b.transcribe({ wav: 'a.wav', mode: 'clean' }));
  assert.equal(b.state, 'failed'); assert.equal(b.worker, 'torch');
  const r = await b.transcribe({ wav: 'b.wav', mode: 'clean' });
  assert.equal(r.text, 'torch batch b.wav'); assert.equal(b.state, 'ready');
  const l = await b.transcribeLive({ pcm, kind: 'final', timestamps: true });
  assert.equal(l.text, 'torch live');
  b.stop();
  assert.equal(lines.filter(x => /falling back to torch/.test(x)).length, 1);
  setCtl('');
});

test('metal worker that cannot start: failed, fallback to torch on the next start', async () => {
  const { b, lines } = make(); setCtl('metal-dead-on-start');
  await assert.rejects(b.transcribe({ wav: 'a.wav', mode: 'clean' }));
  assert.equal(b.state, 'failed'); assert.equal(b.worker, 'torch');
  setCtl('');
  assert.equal((await b.transcribe({ wav: 'a.wav', mode: 'clean' })).text, 'torch batch a.wav');
  b.stop();
  assert.equal(lines.filter(x => /falling back/.test(x)).length, 1);
});

test('metal worker with a missing helper is not installed; a torch failure never moves the worker', async () => {
  const { b } = make({ metal: { binary: path.join(dir, 'gone'), model } });
  assert.equal(b.status().installed, false);
  await assert.rejects(b.transcribe({ wav: 'a.wav', mode: 'clean' }), { code: 'cohere_not_installed' });
  const t = createCohereBroker({ python, worker, hf, startupMs: 300, requestMs: 300, idleMs: 0, log: () => { } });
  assert.equal(t.worker, 'torch');
});
