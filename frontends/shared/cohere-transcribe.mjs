// Cohere Transcribe 2, the third local speech-to-text engine behind
// POST /transcribe ({"engine":"cohere"}). Fully local: a Python worker
// (cohere_worker.py) holds the model in memory and this broker owns that ONE
// process. Audio and transcripts are never logged or kept; temp files live in
// a private directory removed in `finally`; the worker runs with a minimal
// environment and HF_HUB_OFFLINE=1, so it never reaches the network.
//
// The broker has named states, one field, one function that moves it:
//
//   off ──▶ starting ──▶ ready ◀──▶ busy
//             │            │         │
//             └──▶ failed ◀┴─────────┘      (failed ──▶ starting | off)
//
// Concurrency: ONE request in the worker at a time, and ONE worker (one copy of
// the 2B model) shared by batch clips and live dictation (cohere-live.mjs).
// Each request is one of COHERE_JOBS, and the job decides what happens when
// the worker is not free:
//
//   batch    a whole clip (POST /transcribe). Refused at once with 503
//            `cohere_busy` if another batch clip is running or waiting, or the
//            worker is still starting (no queue of clips: a dictation that
//            waited behind another would arrive late and out of order). If
//            the worker is busy with LIVE work it waits at the FRONT of the
//            line for up to BATCH_WAIT_MS (a live request takes well under a
//            second), then goes next.
//   final    a live utterance being committed. Never dropped: it waits at the
//            back of the line (behind a batch clip) for up to requestMs.
//   partial  a live re-transcription of the open utterance. It runs only if
//            the worker is ready and nobody is waiting; otherwise it is
//            refused at once (`cohere_busy`) and the live session simply skips
//            it: the next partial covers the same words. So live partials
//            always yield to a batch clip and to a final.
//
// The line (`line`) is data, not a mode: a list of waiters, each granted the
// worker by dispatch(), which moves the state to busy for it in the same tick.
// Startup and each request have a timeout; on timeout, crash or a garbled
// reply the worker is killed whole, the state becomes `failed`, waiters are
// refused, and the next request starts a fresh one. A `ready` worker idle for
// IDLE_MS is stopped (state `off`) to give back ~9 GB of memory.
//
// Which program is the worker is a second, separate choice, one of COHERE_WORKERS,
// kept in one field and moved by one function (moveWorker):
//
//   torch   cohere_worker.py on PyTorch/MPS. The default.
//   metal   the opt-in Swift+Metal helper (cohere-metal-worker/), the same line
//           protocol, about five times faster. Chosen at start-up by
//           chooseCohereWorker() from BOTFERENCE_COHERE_ENGINE, and only when the
//           built helper and the exported model folder both exist.
//
//   metal ──▶ torch      (the only move: when the metal worker fails to start
//                         or dies AND torch is installed, the process falls
//                         back to torch for good; with no torch it stays
//                         metal and the ordinary failed -> starting applies)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_AUDIO_BYTES, convertToWav } from './transcribe.mjs';

export const COHERE_STATES = Object.freeze(['off', 'starting', 'ready', 'busy', 'failed']);
export const COHERE_MODES = Object.freeze(['clean', 'verbatim']);
export const COHERE_JOBS = Object.freeze(['batch', 'final', 'partial']);
/** How long a batch clip waits for live work to get out of the way. */
export const BATCH_WAIT_MS = 5000;
export const COHERE_WORKERS = Object.freeze(['torch', 'metal']);
const WORKER_MOVES = Object.freeze({ torch: [], metal: ['torch'] });
const MOVES = Object.freeze({
  off: ['starting'],
  starting: ['ready', 'failed', 'off'],
  ready: ['busy', 'off', 'failed'],
  busy: ['ready', 'failed', 'off'],
  failed: ['starting', 'off'],
});

const here = path.dirname(fileURLToPath(import.meta.url));

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Why the metal worker cannot run, or null. Live dictation needs word times, so a model folder
 *  exported without the timestamp heads (no alignment.json) is refused. */
function metalProblem(metal) {
  if (!isFile(metal.binary)) return 'the helper is not built';
  if (!isDir(metal.model)) return 'the exported model folder is missing';
  if (!isFile(path.join(metal.model, 'alignment.json'))) return 'the model folder has no word-timestamp heads (export with --encoder-quant q8 --decoder-quant q4)';
  return null;
}

/** The one choice of worker, from configuration. `requested` is BOTFERENCE_COHERE_ENGINE (default torch);
 *  `metalProblem` is null when the built helper and an exported model folder with word-timestamp heads
 *  exist, else a short reason. Returns {worker, why}: `why` is one plain sentence when a request for
 *  metal was not honoured, else null. */
export function chooseCohereWorker({ requested, metalProblem }) {
  const want = requested === undefined || requested === null || requested === '' ? 'torch' : String(requested).trim().toLowerCase();
  if (!COHERE_WORKERS.includes(want)) return { worker: 'torch', why: `BOTFERENCE_COHERE_ENGINE=${want.slice(0, 20)} is not one of ${COHERE_WORKERS.join(', ')}; using torch` };
  if (want === 'metal' && metalProblem) return { worker: 'torch', why: `the metal worker was asked for but ${metalProblem}; using torch` };
  return { worker: want, why: null };
}

/** The install location and worker, overridable for tests and odd installs. */
export function cohereConfig(env = process.env) {
  const home = env.BOTFERENCE_COHERE_HOME || path.join(os.homedir(), '.botference', 'cohere');
  const metal = {
    binary: env.BOTFERENCE_COHERE_METAL_BIN || path.join(here, 'cohere-metal-worker', '.build', 'release', 'cohere-metal-worker'),
    model: env.BOTFERENCE_COHERE_METAL_MODEL || path.join(os.homedir(), '.cache', 'cohere-metal', 'full-q8q4'),
  };
  const { worker: workerKind, why: workerNote } = chooseCohereWorker({
    requested: env.BOTFERENCE_COHERE_ENGINE, metalProblem: metalProblem(metal) });
  return {
    workerKind, workerNote, metal,
    python: env.BOTFERENCE_COHERE_PYTHON || path.join(home, '.venv', 'bin', 'python'),
    worker: env.BOTFERENCE_COHERE_WORKER || path.join(here, 'cohere_worker.py'),
    hf: path.join(home, 'hf'),
    startupMs: Number(env.BOTFERENCE_COHERE_STARTUP_MS) || 180_000,
    requestMs: Number(env.BOTFERENCE_COHERE_REQUEST_MS) || 120_000,
    idleMs: env.BOTFERENCE_COHERE_IDLE_MS === undefined ? 30 * 60_000 : Number(env.BOTFERENCE_COHERE_IDLE_MS),
  };
}

class CohereError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function createCohereBroker(config = cohereConfig()) {
  let state = 'off';        // the one mode field; changed only by move()
  let job = null;           // which COHERE_JOBS kind holds the worker: set by move('busy', kind), cleared by every other move
  let child = null;         // the worker process, present in starting/ready/busy
  let pending = null;       // {resolve, reject} for the line being awaited
  let starting = null;      // the start() promise, present only in `starting`
  let idleTimer = null;
  let carry = '';
  const line = [];          // waiters: {kind, go, no, timer}; batch at the front, finals at the back
  const batchWaitMs = config.batchWaitMs ?? BATCH_WAIT_MS;
  const log = config.log ?? (m => console.log(`[cohere] ${m}`));
  let worker = config.workerKind ?? 'torch';   // the one worker-choice field (COHERE_WORKERS); changed only by moveWorker()
  if (!COHERE_WORKERS.includes(worker)) throw new Error(`cohere: unknown worker ${worker}`);
  if (config.workerNote) log(config.workerNote);
  if (worker === 'metal') log('using the metal worker');

  function moveWorker(next) {
    if (!COHERE_WORKERS.includes(next)) throw new Error(`cohere: unknown worker ${next}`);
    if (!WORKER_MOVES[worker].includes(next)) throw new Error(`cohere: illegal worker move ${worker} -> ${next}`);
    worker = next;
  }

  function move(next, kind = null) {
    if (!COHERE_STATES.includes(next)) throw new Error(`cohere: unknown state ${next}`);
    if (!MOVES[state].includes(next)) throw new Error(`cohere: illegal move ${state} -> ${next}`);
    if (next === 'busy' && !COHERE_JOBS.includes(kind)) throw new Error('cohere: busy needs a job kind');
    state = next;
    job = next === 'busy' ? kind : null;
    if (next !== 'starting') starting = null;
    clearTimeout(idleTimer); idleTimer = null;
    if (state === 'ready' && config.idleMs > 0 && !line.length) {
      idleTimer = setTimeout(() => stop(), config.idleMs);
      idleTimer.unref?.();
    }
    dispatch();
  }

  /** Hand the worker to the head of the line (ready), or refuse the line (failed/off). */
  function dispatch() {
    if (!line.length) return;
    if (state === 'ready') {
      const w = line.shift(); clearTimeout(w.timer);
      move('busy', w.kind);
      w.go();
    } else if (state === 'failed' || state === 'off') {
      for (const w of line.splice(0)) { clearTimeout(w.timer); w.no(new CohereError('cohere_failed', 'Cohere worker stopped')); }
    }
  }

  const torchInstalled = () => isFile(config.python) && isFile(config.worker) && isDir(config.hf);
  const installed = () => worker === 'metal' ? metalProblem(config.metal) === null : torchInstalled();

  /** Kill the worker whole and settle whoever is waiting on it. */
  function killWorker(reason) {
    const c = child; child = null; carry = '';
    if (c) { c.removeAllListeners('exit'); c.removeAllListeners('error'); try { c.kill('SIGKILL'); } catch { } }
    const p = pending; pending = null;
    p?.reject(new CohereError(reason.code, reason.message));
  }
  function fail(code, message) {
    killWorker({ code, message });
    if (worker === 'metal' && torchInstalled()) { moveWorker('torch'); log('the metal worker failed; falling back to torch for the rest of this process'); }
    if (state !== 'failed') move('failed');
  }
  function stop() {
    if (state === 'busy' || state === 'starting') return false;
    killWorker({ code: 'cohere_stopped', message: 'worker stopped' });
    if (state !== 'off') move('off');
    return true;
  }

  /** Wait for the next JSON line from the worker, or time out (worker killed). */
  function nextLine(timeoutMs) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => fail('cohere_timeout', 'Cohere worker took too long'), timeoutMs);
      pending = { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } };
    });
  }
  function onData(chunk) {
    carry += chunk;
    let i;
    while ((i = carry.indexOf('\n')) >= 0) {
      const one = carry.slice(0, i); carry = carry.slice(i + 1);
      if (!one.trim()) continue;
      let msg;
      try { msg = JSON.parse(one); } catch { fail('cohere_failed', 'Cohere worker sent an unreadable reply'); return; }
      const p = pending; pending = null;
      p?.resolve(msg);
    }
  }

  function start() {
    move('starting');
    starting = (async () => {
      const env = { HOME: os.homedir(), PATH: process.env.PATH || '', HF_HOME: config.hf, HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false', PYTORCH_ENABLE_MPS_FALLBACK: '1', PYTHONUNBUFFERED: '1' };
      const [cmd, args] = worker === 'metal' ? [config.metal.binary, ['--model', config.metal.model]] : [config.python, [config.worker]];
      let c;
      try { c = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'ignore'] }); }
      catch { fail('cohere_failed', 'Cohere worker could not start'); throw new CohereError('cohere_failed', 'Cohere worker could not start'); }
      child = c;
      c.stdout.setEncoding('utf8');
      c.stdout.on('data', onData);
      c.stdin.on('error', () => { });
      c.on('error', () => { if (child === c) fail('cohere_failed', 'Cohere worker could not start'); });
      c.on('exit', () => { if (child === c) fail('cohere_failed', 'Cohere worker stopped unexpectedly'); });
      const first = await nextLine(config.startupMs);
      if (!first || first.ready !== true) { fail('cohere_failed', 'Cohere worker did not become ready'); throw new CohereError('cohere_failed', 'Cohere worker did not become ready'); }
      move('ready');
    })();
    return starting;
  }

  /** Take the worker for one request of `kind` (COHERE_JOBS), by the rules at the top of this file.
   *  Resolves once the state is busy for this caller; rejects CohereError. */
  async function acquire(kind) {
    if (state === 'ready' && !line.length) return move('busy', kind);
    if (kind === 'partial') throw new CohereError('cohere_busy', 'Cohere is busy; this live update is skipped');
    if (kind === 'batch' && (state === 'starting' || job === 'batch' || line.some(w => w.kind === 'batch')))
      throw new CohereError('cohere_busy', 'Cohere is busy with another clip; try again in a moment');
    if ((state === 'off' || state === 'failed') && !line.length) {
      await start();
      if (state === 'ready' && !line.length) return move('busy', kind);
    }
    await new Promise((go, no) => {
      const w = { kind, go, no };
      const waitMs = kind === 'batch' ? batchWaitMs : config.requestMs;
      w.timer = setTimeout(() => {
        const i = line.indexOf(w); if (i >= 0) line.splice(i, 1);
        no(new CohereError('cohere_busy', 'Cohere is busy with live dictation; try again in a moment'));
      }, waitMs);
      if (kind === 'batch') line.unshift(w); else line.push(w);
    });
  }

  /** One request through the worker; the worker's reply {ok, text, words?} / {ok:false, code}. */
  async function run(kind, request) {
    if (!installed()) throw new CohereError('cohere_not_installed', 'Cohere Transcribe is not installed on this Mac (run scripts/setup-cohere-transcribe.sh)');
    await acquire(kind);
    try {
      child.stdin.write(JSON.stringify(request) + '\n');
      const reply = await nextLine(config.requestMs);
      move('ready');
      return reply;
    } catch (e) {
      if (state === 'busy') fail('cohere_failed', 'Cohere worker failed');
      throw e;
    }
  }

  /** One transcription of a ready-made 16 kHz mono WAV (a batch clip). */
  async function transcribe({ wav, mode = 'clean', language = 'en' }) {
    if (!COHERE_MODES.includes(mode)) throw new CohereError('cohere_bad_mode', `cohere_mode must be one of ${COHERE_MODES.join(', ')}`);
    return run('batch', { wav, mode, language: language || 'en' });
  }

  /** One live request: `pcm` is Float32Array (16 kHz mono); kind 'partial' or 'final'. */
  async function transcribeLive({ pcm, kind, mode = 'clean', language = 'en', timestamps = false }) {
    if (kind !== 'partial' && kind !== 'final') throw new Error('cohere: live kind is partial or final');
    if (!COHERE_MODES.includes(mode)) throw new CohereError('cohere_bad_mode', `cohere_mode must be one of ${COHERE_MODES.join(', ')}`);
    const b64 = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
    return run(kind, { pcm: b64, mode, language: language || 'en', timestamps: !!timestamps });
  }

  /** Load the model now (prewarm, or a live session about to start). Resolves the state once
   *  it is no longer `starting`: a start already under way is waited for, not repeated. */
  async function warm() {
    if (!installed()) return state;
    try {
      if (state === 'starting') await starting;
      else if (state === 'off' || state === 'failed') await start();
    } catch { }
    return state;
  }

  return { transcribe, transcribeLive, warm, stop, installed, _move: move, _moveWorker: moveWorker, get worker() { return worker; }, get state() { return state; }, get job() { return job; },
    get waiting() { return line.map(w => w.kind); },
    status: () => ({ state, installed: installed(), modes: COHERE_MODES, worker }) };
}

let shared;
/** The one process-wide broker. */
export function cohereBroker() { return shared || (shared = createCohereBroker()); }
export function cohereStatus() { return cohereBroker().status(); }
/** Prewarm hook for Council startup: only when BOTFERENCE_COHERE_PREWARM=1. */
export function prewarmCohere() {
  if (process.env.BOTFERENCE_COHERE_PREWARM === '1') cohereBroker().warm();
}

const fail4 = (status, code, error) => ({ status, body: { ok: false, error, code, engine: 'cohere' } });
const HTTP = { cohere_not_installed: 503, cohere_busy: 503, cohere_timeout: 504, cohere_bad_mode: 400 };

/** The handler for {"engine":"cohere"}: same shape as transcribeRequest's. */
export async function cohereTranscribeRequest(data, { broker = cohereBroker() } = {}) {
  const b64 = String((data && data.audio_b64) || '').replace(/^data:[^,]*,/, '');
  if (!b64) return fail4(400, 'no_audio', 'no audio');
  const mode = data.cohere_mode === undefined || data.cohere_mode === null || data.cohere_mode === '' ? 'clean' : data.cohere_mode;
  if (!COHERE_MODES.includes(mode)) return fail4(400, 'cohere_bad_mode', `cohere_mode must be one of ${COHERE_MODES.join(', ')}`);
  if (!broker.installed()) return fail4(503, 'cohere_not_installed', 'Cohere Transcribe is not installed on this Mac (run scripts/setup-cohere-transcribe.sh)');
  let buffer;
  try { buffer = Buffer.from(b64, 'base64'); } catch { return fail4(400, 'bad_audio', 'bad audio'); }
  if (!buffer.length) return fail4(400, 'bad_audio', 'bad audio');
  if (buffer.length > MAX_AUDIO_BYTES) return fail4(413, 'clip_too_long', 'clip too long — keep it under about fifteen minutes');
  const started = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-cohere-'));
  try {
    let wav, seconds;
    try { ({ wav, seconds } = await convertToWav({ buffer, mime: String(data.mime || ''), dir })); }
    catch { return fail4(400, 'conversion_failed', 'Audio conversion failed'); }
    const r = await broker.transcribe({ wav, mode });
    if (!r || r.ok !== true) return fail4(500, String(r?.code || 'cohere_failed').slice(0, 40), 'Cohere could not transcribe this clip');
    const text = String(r.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return fail4(422, 'empty_transcript', 'Cohere returned an empty transcript. No speech was captured; try again or use Whisper.');
    return { status: 200, body: { ok: true, text, engine: 'cohere', mode, seconds: Math.round(seconds * 10) / 10, took_ms: Date.now() - started } };
  } catch (e) {
    const code = e?.code || 'cohere_failed';
    return fail4(HTTP[code] || 502, code, String(e?.message || 'Cohere failed'));
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  }
}
