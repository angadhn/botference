// Cohere live dictation: VAD/segmenter on synthetic audio, the session and
// utterance state machines, the partial/final event sequence, force-commit
// carry-over, and how live and batch requests share the ONE worker.
// A fake model throughout (no Python, no torch).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIVE, Segmenter, LiveSession, IllegalMove, LIVE_MODES, UTTERANCE_MODES, decapitalize, joinWords, endsSentence, attachCohereLive, liveStatus } from '../../shared/cohere-live.mjs';
import { createCohereBroker, COHERE_JOBS } from '../../shared/cohere-transcribe.mjs';

const SR = LIVE.sampleRate;
const silence = s => new Float32Array(Math.round(s * SR));
const hum = (s, amp = 0.2, hz = 220) => { const a = new Float32Array(Math.round(s * SR)); for (let i = 0; i < a.length; i++) a[i] = amp * Math.sin(2 * Math.PI * hz * i / SR); return a; };
// speech-like: syllables of tone (180 ms) with short dips (70 ms), so the VAD's noise floor stays low
const tone = (s, amp = 0.2, hz = 220) => { const a = hum(s, amp, hz); const on = 0.18 * SR, per = 0.25 * SR; for (let i = 0; i < a.length; i++) if (i % per >= on) a[i] *= 0.005; return a; };
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
const noise = (s, amp = 0.002) => { const a = new Float32Array(Math.round(s * SR)); for (let i = 0; i < a.length; i++) a[i] = amp * rnd(); return a; };
const cat = (...parts) => { const n = parts.reduce((x, p) => x + p.length, 0); const o = new Float32Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
const tick = () => new Promise(r => setImmediate(r));
const settle = async s => { for (let i = 0; i < 50; i++) { await s.chain; await tick(); } };

// ---------- segmenter ----------
test('VAD: silence and faint noise never open an utterance', () => {
  const s = new Segmenter();
  assert.deepEqual(s.feed(silence(3)), []);
  assert.deepEqual(s.feed(noise(3, 0.003)), []);
  assert.equal(s.mode, 'between');
  assert.equal(s.preroll.length, LIVE.prerollFrames, 'preroll keeps ~510 ms');
});

test('VAD: a tone opens an utterance with preroll, 1 s of silence ends it', () => {
  const s = new Segmenter();
  s.feed(noise(1));
  assert.deepEqual(s.feed(tone(0.6)), []);
  assert.equal(s.mode, 'speaking');
  assert.equal(s.segStart, Math.round(1 * SR / LIVE.frame) * LIVE.frame - LIVE.prerollFrames * LIVE.frame, 'starts 17 frames before speech');
  assert.deepEqual(s.feed(silence(0.9)), [], 'a short pause does not end it');
  const ended = s.feed(silence(0.2));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].enough, true);
  assert.equal(ended[0].continuing, false);
  assert.ok(ended[0].audio.length > 0.6 * SR + 0.9 * SR);
  assert.equal(s.mode, 'between');
});

test('VAD: the noise floor adapts (a loud steady hum is not speech, speech over it is)', () => {
  const s = new Segmenter();
  s.feed(hum(4, 0.02, 60));
  assert.equal(s.mode, 'between', 'a steady hum well over the floor is the noise level, not speech');
  s.feed(cat(hum(0.2, 0.02, 60), tone(0.5, 0.3)));
  assert.equal(s.mode, 'speaking', 'louder speech over it is');
});

test('VAD: too little speech is marked not enough (no final)', () => {
  const s = new Segmenter();
  s.feed(silence(0.5)); s.feed(tone(0.1));
  const [u] = s.feed(silence(1.1));
  assert.equal(u.enough, false);
});

test('segmenter: partial due every 0.3 s of new audio once 0.25 s of speech, force due at 20 s', () => {
  const s = new Segmenter();
  s.feed(silence(0.5));
  s.feed(tone(0.2));
  assert.equal(s.partialDue(), false, 'not enough speech yet');
  s.feed(tone(0.2));
  assert.equal(s.partialDue(), true);
  s.markPartial();
  s.feed(tone(0.2));
  assert.equal(s.partialDue(), false, 'less than 0.3 s since the last partial');
  s.feed(tone(0.15));
  assert.equal(s.partialDue(), true);
  assert.equal(s.forceDue(), false);
  s.feed(tone(20));
  assert.equal(s.forceDue(), true);
});

test('utterance modes: named, and an illegal move is refused', () => {
  assert.deepEqual([...UTTERANCE_MODES], ['between', 'speaking', 'continuing']);
  const s = new Segmenter();
  assert.throws(() => s.moveUtterance('continuing'), IllegalMove);
  assert.throws(() => s.moveUtterance('nonsense'), IllegalMove);
  assert.equal(s.mode, 'between');
});

test('text helpers: decapitalize, joinWords, sentence ends', () => {
  assert.equal(decapitalize('Then it went'), 'then it went');
  assert.equal(decapitalize("I'm here"), "I'm here");
  assert.equal(decapitalize('I went'), 'I went');
  assert.equal(decapitalize('NASA said'), 'NASA said');
  assert.equal(joinWords([{ text: 'a' }, { text: 'b.' }]), 'a b.');
  assert.ok(endsSentence('done.')); assert.ok(endsSentence('really?"')); assert.ok(!endsSentence('and then'));
});

// ---------- session ----------
function fakeBroker({ text = (pcm, kind) => `${kind} ${(pcm.length / SR).toFixed(2)}`, words = null, state = 'ready', busyPartials = 0 } = {}) {
  const calls = [];
  return {
    calls,
    async warm() { return state; },
    async transcribeLive({ pcm, kind, timestamps }) {
      calls.push({ kind, seconds: pcm.length / SR, timestamps });
      if (kind === 'partial' && busyPartials > 0) { busyPartials--; const e = new Error('busy'); e.code = 'cohere_busy'; throw e; }
      return { ok: true, text: text(pcm, kind), ...(timestamps && words ? { words: words(pcm) } : {}) };
    },
  };
}
function mkSession(broker, constants = LIVE) {
  const events = []; let closed = 0;
  const s = new LiveSession({ broker, constants, send: e => events.push(e), close: () => closed++, setTimer: () => null, clearTimer: () => { } });
  return { s, events, closed: () => closed };
}
const feed = async (s, a, block = 2048) => { for (let i = 0; i < a.length; i += block) { if (!s.live) break; s.feedPcm(a.slice(i, i + block)); await settle(s); } };

test('session modes: named; illegal moves are refused and change nothing', async () => {
  assert.deepEqual([...LIVE_MODES], ['waiting', 'starting', 'listening', 'finishing', 'done', 'cancelled', 'failed']);
  const { s } = mkSession(fakeBroker());
  assert.throws(() => s.moveLive('listening'), IllegalMove);
  assert.throws(() => s.moveLive('done'), IllegalMove);
  assert.equal(s.mode, 'waiting');
  assert.throws(() => s.stop(), /Not listening/);
  assert.throws(() => s.audio('AAAAAA=='), /Not listening/);
  await s.start({ sampleRate: SR });
  assert.equal(s.mode, 'listening');
  s.cancel();
  assert.equal(s.mode, 'cancelled');
  assert.throws(() => s.moveLive('listening'), IllegalMove);
});

test('session: wrong sample rate or a worker that cannot start fails clearly', async () => {
  let m = mkSession(fakeBroker());
  await assert.rejects(m.s.start({ sampleRate: 48000 }), /16000 Hz/);
  m = mkSession(fakeBroker({ state: 'failed' }));
  await m.s.start({ sampleRate: SR });
  assert.equal(m.s.mode, 'failed');
  assert.equal(m.events.at(-1).type, 'error');
  assert.equal(m.closed(), 1);
});

test('session: partial, partial…, final after the pause, then done on stop', async () => {
  const b = fakeBroker();
  const { s, events, closed } = mkSession(b);
  await s.start({ sampleRate: SR });
  assert.deepEqual(events.shift(), { type: 'listening' });
  await feed(s, cat(silence(0.5), tone(1.5)));
  const partials = events.filter(e => e.type === 'partial');
  assert.ok(partials.length >= 3, `partials while speaking (${partials.length})`);
  assert.ok(partials.every(p => /^partial /.test(p.text)));
  assert.ok(b.calls.every(c => c.kind === 'partial' && c.timestamps === false));
  // re-transcribes the WHOLE open utterance: the audio sent grows
  const secs = b.calls.map(c => c.seconds);
  assert.deepEqual(secs, [...secs].sort((x, y) => x - y));
  events.length = 0;
  await feed(s, silence(1.2));
  // partials go on through the pause (it is still the open utterance), then the commit
  assert.deepEqual(events.map(e => e.type).slice(-2), ['final', 'partial']);
  assert.match(events.at(-2).text, /^final /);
  assert.equal(events.at(-1).text, '', 'the live text is cleared after a final');
  events.length = 0;
  await feed(s, tone(0.8));
  await s.stop();
  assert.equal(events.at(-1).type, 'done');
  assert.ok(events.some(e => e.type === 'final'), 'the open utterance is committed on stop');
  assert.equal(s.mode, 'done');
  assert.equal(closed(), 1);
});

test('session: a partial refused busy (batch clip waiting) is skipped, not an error', async () => {
  const b = fakeBroker({ busyPartials: 100 });
  const { s, events } = mkSession(b);
  await s.start({ sampleRate: SR });
  await feed(s, tone(1.5));
  assert.equal(s.mode, 'listening');
  assert.equal(events.filter(e => e.type === 'partial').length, 0);
  assert.equal(events.filter(e => e.type === 'error').length, 0);
  await feed(s, silence(1.2));
  assert.equal(events.filter(e => e.type === 'final').length, 1, 'finals still arrive');
});

test('session: a failing final is retried once, then the session fails', async () => {
  let n = 0;
  const b = fakeBroker();
  b.transcribeLive = async ({ kind }) => { if (kind === 'final' && n++ < 1) throw new Error('crash'); return { ok: true, text: 'Hello.' }; };
  let m = mkSession(b);
  await m.s.start({ sampleRate: SR });
  await feed(m.s, cat(silence(0.3), tone(0.5), silence(1.2)));
  assert.equal(m.events.find(e => e.type === 'final').text, 'Hello.');
  b.transcribeLive = async () => { throw new Error('crash'); };
  m = mkSession(b);
  await m.s.start({ sampleRate: SR });
  await feed(m.s, cat(silence(0.3), tone(0.5), silence(1.2)));
  assert.equal(m.s.mode, 'failed');
  assert.equal(m.events.at(-1).type, 'error');
});

test('session: force-commit at 20 s keeps words ending before len-2 s, carries the rest, lowercases the continuation', async () => {
  // fake word timestamps: one word every 0.5 s across the audio sent, no full stop
  const words = pcm => { const out = []; const d = pcm.length / SR; for (let t = 0, i = 0; t + 0.5 <= d; t += 0.5, i++) out.push({ text: i === 0 ? 'Word' : `w${i}`, start: t, end: t + 0.5 }); return out; };
  const b = fakeBroker({ words, text: (pcm, kind) => kind === 'final' ? 'Then more' : 'Live text' });
  const { s, events } = mkSession(b);
  await s.start({ sampleRate: SR });
  await feed(s, tone(20.2));
  const forced = b.calls.filter(c => c.timestamps);
  assert.equal(forced.length, 1, 'one forced commit');
  assert.ok(forced[0].seconds >= 20);
  const final = events.find(e => e.type === 'final');
  assert.ok(final, 'a final for the kept words');
  const kept = final.text.split(' ');
  const cutoff = forced[0].seconds - LIVE.commitHoldbackS;
  assert.equal(kept.length, Math.floor(cutoff / 0.5), 'only words that end before len - 2 s');
  assert.equal(s.seg.mode, 'continuing', 'no full stop: the next text continues the sentence');
  assert.ok(s.seg.length >= LIVE.commitHoldbackS * SR - LIVE.frame && s.seg.length < 3 * SR, 'the holdback carries over');
  events.length = 0;
  await feed(s, cat(tone(0.5), silence(1.2)));
  const next = events.find(e => e.type === 'final');
  assert.equal(next.text, 'then more', 'lowercased: it continues a sentence');
  const partial = events.find(e => e.type === 'partial' && e.text);
  assert.equal(partial.text, 'live text');
});

test('session: force-commit that ends a sentence starts the next one capitalised', async () => {
  const words = pcm => { const d = pcm.length / SR; return [{ text: 'All', start: 0, end: d - 3 }, { text: 'done.', start: d - 3, end: d - 2.5 }, { text: 'Next', start: d - 1, end: d }]; };
  const b = fakeBroker({ words, text: (pcm, kind) => kind === 'final' ? 'Fresh start' : 'x' });
  const { s, events } = mkSession(b);
  await s.start({ sampleRate: SR });
  await feed(s, tone(20.2));
  assert.equal(events.find(e => e.type === 'final').text, 'All done.');
  assert.equal(s.seg.mode, 'speaking');
  events.length = 0;
  await feed(s, cat(tone(0.3), silence(1.2)));
  assert.equal(events.find(e => e.type === 'final').text, 'Fresh start');
});

test('session: bad audio packets fail the session', async () => {
  const { s, events } = mkSession(fakeBroker());
  await s.start({ sampleRate: SR });
  assert.throws(() => s.audio('not base64!'), /Invalid audio packet/);
  assert.throws(() => s.audio('AAA='), /Invalid PCM/);
  assert.throws(() => s.audio('A'.repeat(200000)), /Invalid audio packet/);
  assert.equal(events.filter(e => e.type === 'error').length, 0, 'throwing is the caller’s cue (attach fails the session)');
});

// ---------- websocket wiring ----------
function fakeWs() {
  const ws = { sent: [], closed: 0, onmessage: null, onclose: null, send(t) { this.sent.push(JSON.parse(t)); }, close() { this.closed++; this.onclose?.(); this.onclose = null; } };
  return ws;
}
test('attach: start → listening; audio; stop → final + done; one session at a time', async () => {
  const b = fakeBroker();
  const ws = fakeWs();
  attachCohereLive(ws, { broker: b });
  ws.onmessage(JSON.stringify({ op: 'start', sampleRate: SR }));
  await tick(); await tick();
  assert.deepEqual(ws.sent[0], { type: 'listening' });
  assert.equal(liveStatus().mode, 'listening');
  const other = fakeWs();
  attachCohereLive(other, { broker: b });
  other.onmessage(JSON.stringify({ op: 'start', sampleRate: SR }));
  assert.match(other.sent[0].error, /already in use/);
  const a = cat(tone(0.6), silence(0.3));
  for (let i = 0; i < a.length; i += 2048) ws.onmessage(JSON.stringify({ op: 'audio', pcm: Buffer.from(a.slice(i, i + 2048).buffer).toString('base64') }));
  ws.onmessage('{"op":"stop"}');
  for (let i = 0; i < 30; i++) await tick();
  assert.deepEqual(ws.sent.slice(-3).map(e => e.type), ['final', 'partial', 'done']);
  assert.equal(ws.closed, 1);
  assert.equal(liveStatus().mode, 'idle', 'the slot is free again');
});

test('attach: garbage, an unknown op, and a bad mode are refused and close', async () => {
  for (const msg of ['nope', '{"op":"dance"}', '{"op":"start","sampleRate":16000,"mode":"loud"}']) {
    const ws = fakeWs();
    attachCohereLive(ws, { broker: fakeBroker() });
    ws.onmessage(msg);
    assert.equal(ws.sent[0].type, 'error', msg);
    assert.equal(ws.closed, 1);
  }
  assert.equal(liveStatus().mode, 'idle');
});

// ---------- one worker shared by live and batch ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-cohere-live-test-'));
const hf = path.join(dir, 'hf'); fs.mkdirSync(hf);
const worker = path.join(dir, 'worker.mjs');
const python = path.join(dir, 'python');
fs.writeFileSync(python, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(worker, `
import readline from 'node:readline';
console.log(JSON.stringify({ ready: true }));
readline.createInterface({ input: process.stdin }).on('line', l => {
  const r = JSON.parse(l);
  const kind = r.wav ? 'batch' : 'live';
  setTimeout(() => console.log(JSON.stringify({ ok: true, text: kind + ' ' + (r.pcm ? Buffer.from(r.pcm, 'base64').length / 4 : 0), ...(r.timestamps ? { words: [] } : {}) })), 60);
});
`);
const brokers = [];
const mkBroker = (over = {}) => { const b = createCohereBroker({ python, worker, hf, startupMs: 5000, requestMs: 5000, idleMs: 0, ...over }); brokers.push(b); return b; };
test.after(() => { for (const b of brokers) b.stop(); });
const pcm = new Float32Array(1600);

test('broker: jobs are named; live pcm reaches the worker as float32', async () => {
  assert.deepEqual([...COHERE_JOBS], ['batch', 'final', 'partial']);
  const b = mkBroker();
  await b.warm();
  const r = await b.transcribeLive({ pcm, kind: 'final' });
  assert.equal(r.text, 'live 1600');
  b.stop();
});

test('broker: a partial yields (busy at once) while the worker is in use or anyone waits', async () => {
  const b = mkBroker();
  await b.warm();
  const first = b.transcribeLive({ pcm, kind: 'final' });
  assert.equal(b.state, 'busy'); assert.equal(b.job, 'final');
  await assert.rejects(b.transcribeLive({ pcm, kind: 'partial' }), { code: 'cohere_busy' });
  await first;
  assert.equal(b.state, 'ready');
  b.stop();
});

test('broker: a batch clip waits for live work, goes before a waiting live final, and partials yield to it', async () => {
  const b = mkBroker();
  await b.warm();
  const order = [];
  const live1 = b.transcribeLive({ pcm, kind: 'final' }).then(() => order.push('final1'));
  const fin2 = b.transcribeLive({ pcm, kind: 'final' }).then(() => order.push('final2'));
  const clip = b.transcribe({ wav: 'x.wav' }).then(r => { order.push('batch'); return r; });
  assert.deepEqual(b.waiting, ['batch', 'final'], 'batch at the front of the line');
  await assert.rejects(b.transcribeLive({ pcm, kind: 'partial' }), { code: 'cohere_busy' });
  await assert.rejects(b.transcribe({ wav: 'y.wav' }), { code: 'cohere_busy' }, 'a second clip is still refused');
  const r = await clip;
  assert.equal(r.text, 'batch 0');
  await Promise.all([live1, fin2]);
  assert.deepEqual(order, ['final1', 'batch', 'final2']);
  assert.equal(b.state, 'ready');
  b.stop();
});

test('broker: a batch clip that waits too long behind live work is refused busy', async () => {
  const b = mkBroker({ batchWaitMs: 20 });
  await b.warm();
  const live = b.transcribeLive({ pcm, kind: 'final' });
  await assert.rejects(b.transcribe({ wav: 'x.wav' }), { code: 'cohere_busy' });
  assert.deepEqual(b.waiting, []);
  await live; b.stop();
});

test('broker: a final asked while the worker starts waits for ready; busy needs a job kind', async () => {
  const b = mkBroker();
  const warming = b.warm();
  assert.equal(b.state, 'starting');
  const r = await b.transcribeLive({ pcm, kind: 'final' });
  assert.equal(r.ok, true);
  assert.ok(['ready', 'busy'].includes(await warming), 'warm resolves once the start is over');
  assert.equal(b.state, 'ready');
  assert.throws(() => b._move('busy'), /job kind/);
  b.stop();
});
