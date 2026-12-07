// Cohere live dictation: text that grows and corrects itself while the owner
// speaks. Cohere Transcribe 2 is not a streaming model, but it is fast enough
// to fake one (the design of Simon Willison's cohere-transcribe-ui, Apache-2.0,
// ported to Node): the browser streams 16 kHz mono float32 audio; an energy
// voice-activity detector splits it into utterances; the open utterance is
// re-transcribed WHOLE every PARTIAL_EVERY_S of new audio ("partial"); after
// END_SILENCE_S of silence it is transcribed once more and committed
// ("final"); an utterance that reaches MAX_SEGMENT_S is committed up to a word
// boundary COMMIT_HOLDBACK_S before its end (word timestamps) and the rest
// carries over.
//
// WHY NODE, NOT PYTHON NEXT TO THE WORKER: the broker (cohere-transcribe.mjs)
// already owns the ONE worker and decides who uses it; keeping the session
// here keeps that decision in one place (live partials yield to batch clips,
// see COHERE_JOBS there). The worker stays stateless: it gets the whole open
// utterance each time. The VAD is a few lines of arithmetic, and the tests run
// under node --test with a fake model, no torch.
//
// Modes, each named in one list, held in one field, moved by one function that
// refuses an illegal move:
//   LIVE_MODES       the session (LiveSession.mode, moveLive)
//   UTTERANCE_MODES  the segmenter (Segmenter.mode, moveUtterance)
//
// Wire protocol (WebSocket text frames, JSON):
//   client → {"op":"start","sampleRate":16000,"mode":"clean"|"verbatim"}
//            {"op":"audio","pcm":"<base64 float32 LE, 16 kHz mono>"}   (at most 1 s each)
//            {"op":"stop"}   finish: the open utterance is committed, then "done"
//            {"op":"cancel"} throw it away
//   server → {"type":"listening"}
//            {"type":"partial","text","audio_s","took_ms"}   the open utterance so far ("" clears it)
//            {"type":"final","text","audio_s","took_ms"}     committed; append it, clear the partial
//            {"type":"done","audio_s"}                        after stop; the socket then closes
//            {"type":"error","error"}                         the socket then closes
// Audio and text are never logged or kept.

/** Every timing and threshold of live mode, in one place. */
export const LIVE = Object.freeze({
  sampleRate: 16000,
  frame: 480,               // 30 ms VAD frames
  prerollFrames: 17,        // ~510 ms kept from before speech starts
  vadFloor: 0.006,          // a frame is speech if rms > max(vadFloor, vadNoiseMult × noise)
  vadNoiseMult: 3,          // noise = 10th percentile of the last vadHistory frame RMS values
  vadHistory: 100,
  partialEveryS: 0.3,       // new audio between partial updates
  minSpeechS: 0.25,         // less speech than this in an utterance: no partial, no final
  endSilenceS: 1.0,         // the pause that ends an utterance
  maxSegmentS: 20,          // force a commit when an utterance gets this long
  commitHoldbackS: 2.0,     // a forced commit leaves the last N seconds open
  maxPacketS: 1,            // one audio message
  maxSessionS: 30 * 60,     // a session stops itself (gracefully) after this much audio
  startMs: 10_000,          // the socket must say start within this
  stallMs: 15_000,          // listening with no audio for this long: failed
  readyMs: 180_000,         // the worker must be ready within this
});

export const UTTERANCE_MODES = Object.freeze(['between', 'speaking', 'continuing']);
//   between     no utterance open; frames go to the preroll
//   speaking    an utterance is open and starts a sentence
//   continuing  an utterance is open and carries on a sentence a forced commit cut
//               (its text's first letter is lowercased)
const UTTERANCE_MOVES = Object.freeze({
  between: ['speaking'],
  speaking: ['between', 'speaking', 'continuing'],
  continuing: ['between', 'speaking', 'continuing'],
});

export const LIVE_MODES = Object.freeze(['waiting', 'starting', 'listening', 'finishing', 'done', 'cancelled', 'failed']);
//   waiting    socket open, no start yet
//   starting   the worker is being made ready
//   listening  audio is accepted
//   finishing  stop received: the rest is transcribed, then done
//   done / cancelled / failed   terminal
const LIVE_MOVES = Object.freeze({
  waiting: ['starting', 'cancelled', 'failed'],
  starting: ['listening', 'cancelled', 'failed'],
  listening: ['finishing', 'cancelled', 'failed'],
  finishing: ['done', 'cancelled', 'failed'],
  done: [], cancelled: [], failed: [],
});
export const LIVE_TERMINAL = Object.freeze(['done', 'cancelled', 'failed']);

export class IllegalMove extends Error {}

const rms = f => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i] * f[i]; return Math.sqrt(s / f.length); };
function percentile10(values) {
  const v = [...values].sort((a, b) => a - b);
  const pos = (v.length - 1) * 0.1, lo = Math.floor(pos), hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}
function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Float32Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** The text of a forced commit's kept words (CJK joins without spaces). */
const CJK = /[぀-ヿ㐀-鿿]/;
export function joinWords(words) {
  let out = '';
  for (const w of words) {
    if (out && !(CJK.test(w.text.slice(0, 1)) && CJK.test(out.slice(-1)))) out += ' ';
    out += w.text;
  }
  return out;
}
/** Lowercase the first letter of text that continues an unfinished sentence ("I", "I'm", acronyms kept). */
export function decapitalize(text) {
  const first = String(text).split(' ', 1)[0];
  if (first.length > 1 && /\p{Lu}/u.test(first[0]) && /\p{Ll}/u.test(first[1]) && !first.startsWith("I'")) return text[0].toLowerCase() + text.slice(1);
  return text;
}
export const endsSentence = text => /[.!?。？！]["'”’)]*$/.test(String(text).trim());

/** Energy VAD + utterance segmentation. Synchronous and pure: audio in, ended utterances out. */
export class Segmenter {
  constructor(c = LIVE) {
    this.c = c;
    this.mode = 'between';
    this.carry = new Float32Array(0);
    this.total = 0;                 // samples seen
    this.preroll = [];
    this.history = [];
    this.seg = [];                  // frames of the open utterance
    this.segStart = 0;
    this.silence = 0;               // consecutive silent frames in the open utterance
    this.speech = 0;                // speech frames in the open utterance
    this.lastPartial = 0;           // utterance length (samples) at the last partial
  }
  moveUtterance(next) {
    if (!UTTERANCE_MODES.includes(next)) throw new IllegalMove(`utterance: unknown mode ${next}`);
    if (!UTTERANCE_MOVES[this.mode].includes(next)) throw new IllegalMove(`utterance: illegal move ${this.mode} -> ${next}`);
    this.mode = next;
  }
  get open() { return this.mode !== 'between'; }
  get length() { let n = 0; for (const f of this.seg) n += f.length; return n; }
  audio() { return concat(this.seg); }
  isSpeech(frame) {
    const r = rms(frame);
    this.history.push(r); if (this.history.length > this.c.vadHistory) this.history.shift();
    return r > Math.max(this.c.vadFloor, percentile10(this.history) * this.c.vadNoiseMult);
  }
  enoughSpeech() { return this.speech * this.c.frame >= this.c.minSpeechS * this.c.sampleRate; }
  /** Close the open utterance: → {audio, start, continuing, enough} */
  end() {
    const u = { audio: this.audio(), start: this.segStart, continuing: this.mode === 'continuing', enough: this.enoughSpeech() };
    this.seg = []; this.speech = this.silence = this.lastPartial = 0;
    this.moveUtterance('between');
    return u;
  }
  /** Feed samples; → the utterances that ended on the way (each with its audio). */
  feed(samples) {
    const { frame: F, sampleRate: SR } = this.c;
    const data = this.carry.length ? concat([this.carry, samples]) : samples;
    const n = Math.floor(data.length / F);
    const ended = [];
    for (let i = 0; i < n; i++) {
      const f = data.slice(i * F, (i + 1) * F);
      const speech = this.isSpeech(f);
      const at = this.total; this.total += F;
      if (!this.open) {
        if (speech) {
          this.seg = [...this.preroll, f];
          this.segStart = at - F * this.preroll.length;
          this.preroll = [];
          this.speech = 1; this.silence = 0;
          this.moveUtterance('speaking');
        } else {
          this.preroll.push(f); if (this.preroll.length > this.c.prerollFrames) this.preroll.shift();
        }
        continue;
      }
      this.seg.push(f);
      if (speech) { this.speech++; this.silence = 0; }
      else if (++this.silence * F >= this.c.endSilenceS * SR) ended.push(this.end());
    }
    this.carry = data.slice(n * F);
    return ended;
  }
  partialDue() {
    return this.open && this.length - this.lastPartial >= this.c.partialEveryS * this.c.sampleRate && this.enoughSpeech();
  }
  forceDue() { return this.open && this.length >= this.c.maxSegmentS * this.c.sampleRate; }
  markPartial() { this.lastPartial = this.length; }
  /** After a forced commit: drop the first `cut` samples; the rest stays open. */
  cut(cut, next) {
    const rest = this.audio().slice(cut);
    this.seg = [];
    for (let i = 0; i < rest.length; i += this.c.frame) this.seg.push(rest.slice(i, i + this.c.frame));
    this.segStart += cut;
    this.lastPartial = 0;
    this.moveUtterance(next);
  }
}

/**
 * One live session. deps: { broker (transcribeLive, warm, state), send(event), close(), constants, now }
 * The session never touches the socket directly: send/close are given.
 */
export class LiveSession {
  constructor({ broker, send, close, constants = LIVE, cohereMode = 'clean', language = 'en', setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { broker, sendRaw: send, closeRaw: close, c: constants, cohereMode, language, setTimer, clearTimer });
    this.mode = 'waiting';
    this.seg = new Segmenter(constants);
    this.pending = [];
    this.received = 0;
    this.chain = Promise.resolve();
    this.watchdog = null;
  }
  moveLive(next) {
    if (!LIVE_MODES.includes(next)) throw new IllegalMove(`live: unknown mode ${next}`);
    if (!LIVE_MOVES[this.mode].includes(next)) throw new IllegalMove(`live: illegal move ${this.mode} -> ${next}`);
    this.mode = next;
    this.clearTimer(this.watchdog); this.watchdog = null;
    // one watchdog per waiting mode: what it guards is named by the mode it was set in
    const guard = { waiting: [this.c.startMs, 'Dictation did not start'], starting: [this.c.readyMs, 'Cohere did not become ready'],
      listening: [this.c.stallMs, 'Audio connection stalled'] }[next];
    if (guard) this.arm(guard);
    if (LIVE_TERMINAL.includes(next)) this.closeRaw();
  }
  arm([ms, why]) {
    this.watchdog = this.setTimer(() => this.fail(why), ms);
    this.watchdog?.unref?.();
  }
  get live() { return this.mode === 'listening' || this.mode === 'finishing'; }
  send(e) { if (!LIVE_TERMINAL.includes(this.mode)) this.sendRaw(e); }
  audioS() { return Math.round(this.seg.total / this.c.sampleRate * 100) / 100; }

  async start({ sampleRate } = {}) {
    if (sampleRate !== this.c.sampleRate) throw new Error(`Live audio must be ${this.c.sampleRate} Hz mono`);
    this.moveLive('starting');
    const state = await this.broker.warm();
    if (this.mode !== 'starting') return;
    if (!['ready', 'busy'].includes(state)) return this.fail('Cohere is not available on this Mac');
    this.moveLive('listening');
    this.send({ type: 'listening' });
  }
  audio(b64) {
    if (this.mode !== 'listening') throw new Error('Not listening');
    if (typeof b64 !== 'string' || b64.length > Math.ceil(this.c.maxPacketS * this.c.sampleRate * 4 * 4 / 3) + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error('Invalid audio packet');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length % 4) throw new Error('Invalid PCM audio');
    const pcm = new Float32Array(buf.length / 4);
    for (let i = 0; i < pcm.length; i++) { const v = buf.readFloatLE(i * 4); pcm[i] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0; }
    this.feedPcm(pcm);
  }
  feedPcm(pcm) {
    this.pending.push(pcm);
    this.received += pcm.length;
    this.clearTimer(this.watchdog); this.arm([this.c.stallMs, 'Audio connection stalled']);
    if (this.received >= this.c.maxSessionS * this.c.sampleRate) return this.stop();
    this.schedule();
  }
  schedule() { this.chain = this.chain.then(() => this.step()).catch(e => this.fail(e?.message || 'Cohere live failed')); return this.chain; }
  stop() {
    if (this.mode !== 'listening') throw new Error('Not listening');
    this.moveLive('finishing');
    this.schedule();
    this.chain = this.chain.then(() => {
      if (this.mode !== 'finishing') return;
      this.send({ type: 'done', audio_s: this.audioS() });
      this.moveLive('done');
    });
    return this.chain;
  }
  cancel() { if (!LIVE_TERMINAL.includes(this.mode)) this.moveLive('cancelled'); }
  fail(message) {
    if (LIVE_TERMINAL.includes(this.mode)) return;
    this.sendRaw({ type: 'error', error: String(message || 'Cohere live failed') });
    this.moveLive('failed');
  }

  fix(text, continuing) { text = String(text || '').replace(/\s+/g, ' ').trim(); return continuing ? decapitalize(text) : text; }
  async ask(kind, pcm, timestamps = false) {
    const t0 = Date.now();
    const r = await this.broker.transcribeLive({ pcm, kind, mode: this.cohereMode, language: this.language, timestamps });
    if (!r || r.ok !== true) { const e = new Error('Cohere could not transcribe'); e.code = String(r?.code || 'cohere_failed'); throw e; }
    return { ...r, took_ms: Date.now() - t0 };
  }
  /** A committed utterance → final (retried once: a final is never just dropped). */
  async commit(u) {
    if (u.enough) {
      let r;
      try { r = await this.ask('final', u.audio); }
      catch (e) { if (!this.live) return; r = await this.ask('final', u.audio); }
      if (!this.live) return;
      const text = this.fix(r.text, u.continuing);
      if (text) this.send({ type: 'final', text, audio_s: this.audioS(), took_ms: r.took_ms });
    }
    this.send({ type: 'partial', text: '', audio_s: this.audioS() });
  }
  async force() {
    const { sampleRate: SR, commitHoldbackS } = this.c;
    const audio = this.seg.audio();
    const continuing = this.seg.mode === 'continuing';
    const r = await this.ask('final', audio, true);
    if (!this.live) return;
    const cutoff = audio.length / SR - commitHoldbackS;
    const keep = (Array.isArray(r.words) ? r.words : []).filter(w => w && typeof w.text === 'string' && Number(w.end) <= cutoff);
    if (keep.length) {
      const text = this.fix(joinWords(keep), continuing);
      this.send({ type: 'final', text, audio_s: this.audioS(), took_ms: r.took_ms });
      this.seg.cut(Math.round(Number(keep[keep.length - 1].end) * SR), endsSentence(text) ? 'speaking' : 'continuing');
    } else {
      // nothing recognisable: drop all but the holdback, the sentence state as it was
      this.seg.cut(audio.length - Math.round(commitHoldbackS * SR), this.seg.mode);
    }
    this.send({ type: 'partial', text: '', audio_s: this.audioS() });
  }
  async partial() {
    let r;
    try { r = await this.ask('partial', this.seg.audio()); }
    catch (e) { if (e && e.code === 'cohere_busy') return; throw e; }   // yielded to a batch clip or a final
    if (!this.live || !this.seg.open) return;
    this.seg.markPartial();
    this.send({ type: 'partial', text: this.fix(r.text, this.seg.mode === 'continuing'), audio_s: this.audioS(), took_ms: r.took_ms });
  }
  /** Process the audio received so far. Steps run one after another (this.chain). */
  async step() {
    if (!this.live) return;
    const chunks = this.pending; this.pending = [];
    const ended = chunks.length ? this.seg.feed(concat(chunks)) : [];
    for (const u of ended) { await this.commit(u); if (!this.live) return; }
    if (this.mode === 'finishing') {
      if (this.seg.open) await this.commit(this.seg.end());
      return;
    }
    if (this.seg.forceDue()) await this.force();
    else if (this.seg.partialDue()) await this.partial();
  }
}

// One live session at a time on this machine (the worker is one).
let active = null;
export function liveStatus() { return { mode: active ? active.mode : 'idle' }; }

/**
 * Wire a WebSocket (review/ws.mjs shape: send, close, onmessage, onclose) to a session.
 * deps: { broker, constants }
 */
export function attachCohereLive(ws, { broker, constants = LIVE } = {}) {
  let session = null;
  const send = e => ws.send(JSON.stringify(e));
  const own = () => active === session;
  const release = () => { if (session && own()) active = null; };
  const refuse = message => { send({ type: 'error', error: message }); ws.close(); };
  const startTimer = setTimeout(() => { if (!session) ws.close(); }, constants.startMs);
  startTimer.unref?.();
  ws.onclose = () => { clearTimeout(startTimer); session?.cancel(); release(); };
  ws.onmessage = text => {
    let m;
    try { m = JSON.parse(text); } catch { return refuse('Invalid dictation command'); }
    try {
      if (m && m.op === 'start' && !session) {
        clearTimeout(startTimer);
        if (active && !LIVE_TERMINAL.includes(active.mode)) return refuse('Cohere live is already in use (another tab or the Hub)');
        const mode = m.mode === undefined ? 'clean' : m.mode;
        if (mode !== 'clean' && mode !== 'verbatim') return refuse('mode must be clean or verbatim');
        session = new LiveSession({ broker, constants, cohereMode: mode, send, close: () => { release(); ws.close(); } });
        active = session;
        session.start({ sampleRate: m.sampleRate }).catch(e => session.fail(e?.message));
      } else if (m && m.op === 'audio' && session) session.audio(m.pcm);
      else if (m && m.op === 'stop' && session) session.stop();
      else if (m && m.op === 'cancel') { session?.cancel(); ws.close(); }
      else throw new Error('Invalid dictation command');
    } catch (e) {
      if (session) session.fail(e?.message); else refuse(e?.message || 'Invalid dictation command');
    }
  };
}
