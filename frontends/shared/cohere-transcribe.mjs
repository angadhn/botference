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
// Concurrency: ONE request at a time. A request that arrives while another is
// starting or running is refused at once with 503 `cohere_busy` (no queue: a
// dictation that waited behind another would arrive late and out of order).
// Startup and each request have a timeout; on timeout, crash or a garbled
// reply the worker is killed whole and the state becomes `failed`, so the next
// request starts a fresh one. A `ready` worker idle for IDLE_MS is stopped
// (state `off`) to give back ~9 GB of memory.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_AUDIO_BYTES, convertToWav } from './transcribe.mjs';

export const COHERE_STATES = Object.freeze(['off', 'starting', 'ready', 'busy', 'failed']);
export const COHERE_MODES = Object.freeze(['clean', 'verbatim']);
const MOVES = Object.freeze({
  off: ['starting'],
  starting: ['ready', 'failed', 'off'],
  ready: ['busy', 'off', 'failed'],
  busy: ['ready', 'failed', 'off'],
  failed: ['starting', 'off'],
});

const here = path.dirname(fileURLToPath(import.meta.url));

/** The install location and worker, overridable for tests and odd installs. */
export function cohereConfig(env = process.env) {
  const home = env.BOTFERENCE_COHERE_HOME || path.join(os.homedir(), '.botference', 'cohere');
  return {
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
  let child = null;         // the worker process, present in starting/ready/busy
  let pending = null;       // {resolve, reject} for the line being awaited
  let idleTimer = null;
  let carry = '';

  function move(next) {
    if (!COHERE_STATES.includes(next)) throw new Error(`cohere: unknown state ${next}`);
    if (!MOVES[state].includes(next)) throw new Error(`cohere: illegal move ${state} -> ${next}`);
    state = next;
    clearTimeout(idleTimer); idleTimer = null;
    if (state === 'ready' && config.idleMs > 0) {
      idleTimer = setTimeout(() => stop(), config.idleMs);
      idleTimer.unref?.();
    }
  }

  const installed = () => {
    try { return fs.statSync(config.python).isFile() && fs.statSync(config.worker).isFile() && fs.statSync(config.hf).isDirectory(); }
    catch { return false; }
  };

  /** Kill the worker whole and settle whoever is waiting on it. */
  function killWorker(reason) {
    const c = child; child = null; carry = '';
    if (c) { c.removeAllListeners('exit'); c.removeAllListeners('error'); try { c.kill('SIGKILL'); } catch { } }
    const p = pending; pending = null;
    p?.reject(new CohereError(reason.code, reason.message));
  }
  function fail(code, message) {
    killWorker({ code, message });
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
      const line = carry.slice(0, i); carry = carry.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { fail('cohere_failed', 'Cohere worker sent an unreadable reply'); return; }
      const p = pending; pending = null;
      p?.resolve(msg);
    }
  }

  async function start() {
    move('starting');
    const env = { HOME: os.homedir(), PATH: process.env.PATH || '', HF_HOME: config.hf, HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false', PYTORCH_ENABLE_MPS_FALLBACK: '1', PYTHONUNBUFFERED: '1' };
    let c;
    try { c = spawn(config.python, [config.worker], { env, stdio: ['pipe', 'pipe', 'ignore'] }); }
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
  }

  /** One transcription of a ready-made 16 kHz mono WAV. Resolves the worker's
   *  reply {ok, text} / {ok:false, code}; rejects CohereError. */
  async function transcribe({ wav, mode = 'clean', language = 'en' }) {
    if (!COHERE_MODES.includes(mode)) throw new CohereError('cohere_bad_mode', `cohere_mode must be one of ${COHERE_MODES.join(', ')}`);
    if (!installed()) throw new CohereError('cohere_not_installed', 'Cohere Transcribe is not installed on this Mac (run scripts/setup-cohere-transcribe.sh)');
    if (state === 'starting' || state === 'busy') throw new CohereError('cohere_busy', 'Cohere is busy with another clip; try again in a moment');
    if (state === 'off' || state === 'failed') await start();
    move('busy');
    try {
      child.stdin.write(JSON.stringify({ wav, mode, language: language || 'en' }) + '\n');
      const reply = await nextLine(config.requestMs);
      move('ready');
      return reply;
    } catch (e) {
      if (state === 'busy') fail('cohere_failed', 'Cohere worker failed');
      throw e;
    }
  }

  /** Load the model now (used to prewarm); a no-op unless off/failed. */
  async function warm() {
    if (!installed() || (state !== 'off' && state !== 'failed')) return state;
    try { await start(); } catch { }
    return state;
  }

  return { transcribe, warm, stop, installed, _move: move, get state() { return state; },
    status: () => ({ state, installed: installed(), modes: COHERE_MODES }) };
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
