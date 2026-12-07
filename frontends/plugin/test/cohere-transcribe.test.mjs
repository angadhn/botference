// Cohere engine: routing, broker states, crash recovery and cleanup, with a
// fake worker (no model, no Python deps) and an ffmpeg-made WAV.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveEngine, TRANSCRIBE_ENGINES } from '../../shared/transcribe.mjs';
import { createCohereBroker, cohereTranscribeRequest, COHERE_STATES } from '../../shared/cohere-transcribe.mjs';
import { formatDictation } from '../../shared/dictation-cleanup.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-cohere-test-'));
const hf = path.join(dir, 'hf'); fs.mkdirSync(hf);
const control = path.join(dir, 'control');   // file contents steer the fake worker
const worker = path.join(dir, 'worker.mjs');
const python = path.join(dir, 'python');     // "python" = node running the fake worker
fs.writeFileSync(python, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(worker, `
import readline from 'node:readline'; import fs from 'node:fs';
const ctl = () => { try { return fs.readFileSync(${JSON.stringify(control)}, 'utf8').trim(); } catch { return ''; } };
if (ctl() === 'noready') setInterval(() => {}, 1000); else console.log(JSON.stringify({ ready: true }));
readline.createInterface({ input: process.stdin }).on('line', l => {
  const r = JSON.parse(l); const c = ctl();
  if (c === 'crash') process.exit(3);
  if (c === 'hang') return;
  if (c === 'garble') return console.log('not json');
  if (c === 'error') return console.log(JSON.stringify({ ok: false, code: 'transcribe_failed' }));
  if (c === 'empty') return console.log(JSON.stringify({ ok: true, text: '  ' }));
  console.log(JSON.stringify({ ok: true, text: 'um ' + r.mode + ' ' + fs.existsSync(r.wav) + ' hello there' }));
});
`);
const make = (over = {}) => createCohereBroker({ python, worker, hf, startupMs: 5000, requestMs: 5000, idleMs: 0, ...over });
const setCtl = v => fs.writeFileSync(control, v);
const job = { wav: 'a.wav', mode: 'clean' };

let wavB64 = '';
try {
  const w = path.join(dir, 'in.wav');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.5', w]);
  wavB64 = fs.readFileSync(w).toString('base64');
} catch { }
const needFfmpeg = { skip: wavB64 ? false : 'ffmpeg not installed' };
const body = (extra = {}) => ({ audio_b64: wavB64, mime: 'audio/wav', engine: 'cohere', ...extra });
const leftovers = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bf-cohere-') && !n.startsWith('bf-cohere-test-')).length;

test('engine routing: absent is whisper, known engines pass, unknown is an error', () => {
  assert.deepEqual([...TRANSCRIBE_ENGINES], ['whisper', 'claude-code', 'cohere']);
  for (const d of [{}, { engine: undefined }, { engine: null }, { engine: '' }, null]) assert.equal(resolveEngine(d).engine, 'whisper');
  for (const e of TRANSCRIBE_ENGINES) assert.equal(resolveEngine({ engine: e }).engine, e);
  for (const e of ['Cohere', 'whisper.cpp', 'x', 5, {}]) assert.ok(resolveEngine({ engine: e }).error, String(e));
});

test('broker: named states, starts off, lazy start, stop returns to off', async () => {
  assert.deepEqual([...COHERE_STATES], ['off', 'starting', 'ready', 'busy', 'failed']);
  const b = make(); setCtl('');
  assert.equal(b.state, 'off');
  assert.equal(b.status().installed, true);
  const r = await b.transcribe(job);
  assert.equal(r.ok, true); assert.equal(b.state, 'ready');
  assert.equal(b.stop(), true); assert.equal(b.state, 'off');
});

test('broker: one at a time; a concurrent request is refused busy and state is unharmed', async () => {
  const b = make(); setCtl('');
  const first = b.transcribe(job);
  await assert.rejects(b.transcribe(job), { code: 'cohere_busy' });
  assert.ok(['starting', 'busy'].includes(b.state));
  assert.equal(b.stop(), false);              // cannot stop mid-work
  await first; assert.equal(b.state, 'ready'); b.stop();
});

test('broker: illegal move is refused (off -> busy, via the one mover)', async () => {
  const b = make();
  assert.equal(typeof b._move, 'function');
  assert.throws(() => b._move('busy'), /illegal move off -> busy/);
  assert.throws(() => b._move('nonsense'), /unknown state/);
  assert.equal(b.state, 'off');
});

test('broker: crash mid-request -> failed, next request restarts', async () => {
  const b = make(); setCtl('');
  await b.transcribe(job);
  setCtl('crash');
  await assert.rejects(b.transcribe(job));
  assert.equal(b.state, 'failed');
  setCtl('');
  const r = await b.transcribe(job);
  assert.equal(r.ok, true); assert.equal(b.state, 'ready'); b.stop();
});

test('broker: request timeout, startup timeout and a garbled reply each end in failed', async () => {
  let b = make({ requestMs: 300 }); setCtl('hang');
  await assert.rejects(b.transcribe(job), { code: 'cohere_timeout' });
  assert.equal(b.state, 'failed');
  b = make({ startupMs: 300 }); setCtl('noready');
  await assert.rejects(b.transcribe(job), { code: 'cohere_timeout' });
  assert.equal(b.state, 'failed');
  b = make(); setCtl('garble');
  await assert.rejects(b.transcribe(job));
  assert.equal(b.state, 'failed');
  setCtl('');
});

test('broker: a worker-reported error keeps the worker ready', async () => {
  const b = make(); setCtl('error');
  const r = await b.transcribe(job);
  assert.equal(r.ok, false); assert.equal(b.state, 'ready'); b.stop(); setCtl('');
});

test('broker: an idle worker is stopped (off)', async () => {
  const b = make({ idleMs: 150 }); setCtl('');
  await b.transcribe(job);
  assert.equal(b.state, 'ready');
  await new Promise(r => setTimeout(r, 400));
  assert.equal(b.state, 'off');
});

test('request: not installed is a clear 503, never a crash', needFfmpeg, async () => {
  const b = make({ python: path.join(dir, 'missing-python') });
  const r = await cohereTranscribeRequest(body(), { broker: b });
  assert.equal(r.status, 503); assert.equal(r.body.code, 'cohere_not_installed'); assert.equal(r.body.ok, false);
  assert.equal(b.status().installed, false); assert.equal(b.state, 'off');
});

test('request: 200 whisper-shaped body; clean by default, verbatim on request, bad mode 400', needFfmpeg, async () => {
  const b = make(); setCtl('');
  let r = await cohereTranscribeRequest(body(), { broker: b });
  assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.engine, 'cohere');
  assert.equal(r.body.text, 'um clean true hello there'); assert.equal(typeof r.body.took_ms, 'number');
  r = await cohereTranscribeRequest(body({ cohere_mode: 'verbatim' }), { broker: b });
  assert.match(r.body.text, /verbatim/);
  r = await cohereTranscribeRequest(body({ cohere_mode: 'loud' }), { broker: b });
  assert.equal(r.status, 400);
  r = await cohereTranscribeRequest({ engine: 'cohere' }, { broker: b });
  assert.equal(r.status, 400);
  b.stop();
});

test('request: empty transcript is 422; temp dirs are removed', needFfmpeg, async () => {
  const before = leftovers();
  const b = make(); setCtl('empty');
  const r = await cohereTranscribeRequest(body(), { broker: b });
  assert.equal(r.status, 422); assert.equal(r.body.code, 'empty_transcript');
  assert.equal(leftovers(), before); b.stop(); setCtl('');
});

test('request: email cleanup applies to a cohere result exactly as to whisper', needFfmpeg, async () => {
  const b = make(); setCtl('');
  const data = body({ origin_app: 'Mail' });
  const r = await cohereTranscribeRequest(data, { broker: b });
  const out = await formatDictation(data, r, { run: async () => ({ text: 'Hello,\n\nThanks.', model: 'codex-luna' }) });
  assert.equal(out.body.cleanup, 'codex-luna'); assert.match(out.body.text, /Thanks\./); assert.equal(out.body.engine, 'cohere');
  b.stop();
});
