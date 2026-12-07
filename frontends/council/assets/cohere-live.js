// Cohere live dictation in the browser: text grows in a textarea while the
// owner speaks (live words grey, committed words solid), corrects itself, and
// stays editable afterwards. Never sent on its own. Used by Council (this
// file's initCohereLive) and by the owner's Hub (which vendors this file and
// calls CohereLive.createSession itself). Server side: shared/cohere-live.mjs.
//
// window.CohereLive = { tokenize, align, plan, resampler, createView, createSession, UI_MODES }
//
// The session's modes are UI_MODES, kept in session.mode, moved only by
// setMode, which refuses a move not in UI_MOVES:
//   idle       nothing happening; a tap starts
//   starting   microphone asked for and socket opening; audio is held back
//              until the server says listening; a tap or Esc cancels
//   listening  audio streams; partial/final arrive; a tap finishes, Esc cancels
//   finishing  the server commits the last words; ends on "done"
// Live word display is adapted from Simon Willison's cohere-transcribe-ui
// (Apache-2.0): each update is aligned with what is shown (longest common
// subsequence), so unchanged words stay put, changed words flash and new
// words fade in.
(function () {
  'use strict';
  const UI_MODES = ['idle', 'starting', 'listening', 'finishing'];
  const UI_MOVES = ['idle>starting', 'starting>listening', 'starting>idle', 'listening>finishing', 'listening>idle', 'finishing>idle'];
  const RATE = 16000;
  const HOLD_MAX_S = 30;          // audio held while the server gets ready
  const CJK = /[぀-ヿ㐀-鿿]/;

  function tokenize(text) {
    text = String(text || '').trim();
    if (!text) return [];
    if (CJK.test(text) && typeof Intl !== 'undefined' && Intl.Segmenter) {
      return [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)].map(s => s.segment).filter(s => s.trim());
    }
    return text.split(/\s+/).filter(Boolean);
  }
  const norm = w => String(w).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  /** LCS alignment: map[j] = index in oldT of new token j, or -1. */
  function align(oldT, newT) {
    const a = oldT.map(norm), b = newT.map(norm), n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const map = new Array(m).fill(-1);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a[i] === b[j]) map[j++] = i++;
      else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
      else j++;
    }
    return map;
  }
  /** What each new token is: kept (from an old index), changed (replaced an old word) or added. */
  function plan(oldT, newT) {
    const map = align(oldT, newT);
    let prevOld = -1, gap = 0;
    return newT.map((t, j) => {
      const oi = map[j];
      if (oi >= 0) { prevOld = oi; return { text: t, from: oi, cls: '' }; }
      if (j === 0 || map[j - 1] >= 0) {
        const next = map.slice(j + 1).find(x => x >= 0);
        gap = (next === undefined ? oldT.length : next) - prevOld - 1;
      }
      return { text: t, from: -1, cls: gap-- > 0 ? 'changed' : 'added' };
    });
  }
  /** Float32 blocks at fromRate → 16 kHz (box-filter averaging; keeps the remainder). */
  function resampler(fromRate) {
    const r = fromRate / RATE;
    let rest = new Float32Array(0);
    return chunk => {
      const x = new Float32Array(rest.length + chunk.length);
      x.set(rest); x.set(chunk, rest.length);
      const n = Math.floor(x.length / r);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const s = Math.floor(i * r), e = Math.max(s + 1, Math.floor((i + 1) * r));
        let sum = 0; for (let k = s; k < e; k++) sum += x[k];
        out[i] = sum / (e - s);
      }
      rest = x.slice(Math.floor(n * r));
      return out;
    };
  }
  function b64(f32) {
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const joinText = (a, b) => !a ? b : !b ? a : a + (CJK.test(a.slice(-1)) && CJK.test(b[0]) ? '' : ' ') + b;

  const CSS = '.cl-mirror{position:absolute;pointer-events:none;overflow:hidden;white-space:pre-wrap;overflow-wrap:break-word;word-wrap:break-word;margin:0;box-sizing:border-box;border-color:transparent!important;background:transparent!important}'
    + '.cl-mirror .cl-live{color:var(--muted,#8a8a8a)}'
    + '.cl-mirror .cl-tok.changed{animation:cl-flash 1.4s ease-out;border-radius:3px}'
    + '.cl-mirror .cl-tok.added{animation:cl-fade .3s ease-out}'
    + '@keyframes cl-flash{from{background:color-mix(in srgb,#f5c542 55%,transparent)}to{background:transparent}}'
    + '@keyframes cl-fade{from{opacity:0}to{opacity:1}}'
    + 'textarea.cl-dictating{color:transparent!important;caret-color:transparent!important}';

  /** The textarea while dictating: its value holds the text (so it grows and scrolls as usual);
   *  a mirror laid exactly over it draws committed text solid and live text grey. */
  function createView(textarea, { injectCss = true } = {}) {
    const doc = textarea.ownerDocument;
    if (injectCss && !doc.getElementById('cohere-live-css')) {
      const st = doc.createElement('style'); st.id = 'cohere-live-css'; st.textContent = CSS; doc.head.append(st);
    }
    let mirror = null, snap = null, committed = '', items = [], liveEl = null, committedEl = null, color = '';
    function place() {
      if (!mirror) return;
      const cs = doc.defaultView.getComputedStyle(textarea);
      for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle', 'boxSizing', 'tabSize'])
        mirror.style[p] = cs[p];
      mirror.style.color = color;
      mirror.style.top = textarea.offsetTop + 'px'; mirror.style.left = textarea.offsetLeft + 'px';
      mirror.style.width = textarea.offsetWidth + 'px'; mirror.style.height = textarea.offsetHeight + 'px';
      mirror.scrollTop = textarea.scrollTop;
    }
    function pieces() {
      const live = items.map(i => i.text).join(' ');
      const mid = joinText(committed, live);
      const pre = snap.before && mid && !/\s$/.test(snap.before) ? ' ' : '';
      const post = snap.after && mid && !/^\s/.test(snap.after) ? ' ' : '';
      return { pre, post, mid };
    }
    function render() {
      if (!snap) return;
      const { pre, post, mid } = pieces();
      textarea.value = snap.before + pre + mid + post + snap.after;
      const caret = (snap.before + pre + mid).length;
      try { textarea.setSelectionRange(caret, caret); } catch { }
      if (!mirror) return;
      mirror.firstChild.textContent = snap.before + pre;
      committedEl.textContent = committed + (committed && items.length ? (CJK.test(committed.slice(-1)) ? '' : ' ') : '');
      // live tokens: keep their elements, add/remove only what changed
      let cur = liveEl.firstChild;
      items.forEach(it => {
        if (cur === it.el) { cur = cur.nextSibling; return; }
        liveEl.insertBefore(it.el, cur);
      });
      while (cur) { const n = cur.nextSibling; cur.remove(); cur = n; }
      mirror.lastChild.textContent = post + snap.after + '​';
      textarea.scrollTop = textarea.scrollHeight;   // follow the words as they grow
      place();
    }
    function tokenEl(text, cls) {
      const el = doc.createElement('span');
      el.className = 'cl-tok' + (cls ? ' ' + cls : '');
      el.textContent = text + ' ';
      el.addEventListener('animationend', () => el.classList.remove('changed', 'added'));
      return el;
    }
    function morph(tokens) {
      return plan(items.map(i => i.text), tokens).map(p => {
        if (p.from >= 0) { const it = items[p.from]; if (it.text !== p.text) { it.text = p.text; it.el.textContent = p.text + ' '; } return it; }
        return { text: p.text, el: tokenEl(p.text, p.cls) };
      });
    }
    return {
      start() {
        const v = textarea.value;
        const a = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : v.length;
        const b = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : a;
        snap = { value: v, before: v.slice(0, a), after: v.slice(b) };
        committed = ''; items = [];
        const host = textarea.offsetParent || textarea.parentElement;
        color = doc.defaultView.getComputedStyle(textarea).color;
        if (host) {
          mirror = doc.createElement('div'); mirror.className = 'cl-mirror'; mirror.setAttribute('aria-hidden', 'true');
          committedEl = doc.createElement('span'); committedEl.className = 'cl-committed';
          liveEl = doc.createElement('span'); liveEl.className = 'cl-live';
          mirror.append(doc.createTextNode(''), committedEl, liveEl, doc.createTextNode(''));
          host.append(mirror);
          textarea.classList.add('cl-dictating');
        }
        render();
      },
      partial(text) { if (!snap) return; items = morph(tokenize(text)); render(); },
      final(text) {
        if (!snap) return;
        text = String(text || '').replace(/\s+/g, ' ').trim();
        if (text) committed = joinText(committed, text);
        items = []; render();
      },
      get committed() { return committed; },
      /** Stop drawing; keep the committed words in the textarea (live grey words are dropped). */
      end() {
        if (!snap) return '';
        items = []; render();
        const said = committed;
        mirror?.remove(); mirror = null; textarea.classList.remove('cl-dictating');
        snap = null;
        return said;
      },
      /** Throw it all away: the textarea is as it was. */
      cancel() {
        if (!snap) return;
        textarea.value = snap.value;
        mirror?.remove(); mirror = null; textarea.classList.remove('cl-dictating');
        snap = null;
      },
      place,
    };
  }

  /**
   * One live dictation client.
   * opts: { input (textarea), connect: async () => WebSocket url, workletUrl (omit: ScriptProcessorNode), onMode(mode), onChange(),
   *         toast(text), cohereMode, injectCss (false: the page carries CohereLive.CSS itself, e.g. under a strict CSP) }
   */
  function createSession(opts) {
    const s = { mode: 'idle' };
    let gen = 0, ctx = null, stream = null, src = null, node = null, mute = null, socket = null, view = null, held = [], heldN = 0, resample = null, timer = null;
    function setMode(to) {
      if (!UI_MODES.includes(to) || !UI_MOVES.includes(s.mode + '>' + to)) return false;
      s.mode = to;
      clearTimeout(timer); timer = null;
      opts.input.readOnly = to !== 'idle';
      opts.onMode && opts.onMode(to);
      return true;
    }
    function release() {
      try { node && node.disconnect(); src && src.disconnect(); mute && mute.disconnect(); } catch { }
      if (stream) for (const t of stream.getTracks()) { try { t.stop(); } catch { } }
      if (ctx) ctx.close().catch(() => { });
      node = src = mute = stream = ctx = null; held = []; heldN = 0;
    }
    function closeSocket() { const ws = socket; socket = null; if (ws) { ws.onclose = ws.onmessage = ws.onerror = null; try { ws.close(); } catch { } } }
    function changed() { opts.onChange && opts.onChange(); }
    function sendAudio(pcm) {
      if (!socket || socket.readyState !== 1) return;
      if (socket.bufferedAmount > 512 * 1024) return fail('the connection is too slow for live dictation');
      socket.send(JSON.stringify({ op: 'audio', pcm: b64(pcm) }));
    }
    /** End keeping what was committed (done, or an error after words were said). */
    function finish(message) {
      gen++;
      release(); closeSocket();
      const said = view ? view.end() : ''; view = null;
      setMode('idle'); changed();
      try { opts.input.focus(); } catch { }
      if (message) opts.toast && opts.toast(message);
      else if (!said) opts.toast && opts.toast('no speech was heard');
    }
    function fail(message) { if (s.mode !== 'idle') finish((message || 'live dictation failed') + (view && view.committed ? ' (the words so far are kept)' : '')); }
    function cancel() {
      if (s.mode === 'idle') return false;
      gen++;
      if (socket && socket.readyState === 1) { try { socket.send('{"op":"cancel"}'); } catch { } }
      release(); closeSocket();
      if (view) view.cancel(); view = null;
      setMode('idle'); changed();
      return true;
    }
    async function start() {
      if (s.mode !== 'idle') return false;
      // the AudioContext is made in the tap itself: iOS leaves one made after an await silent
      const AC = window.AudioContext || window.webkitAudioContext;
      try { ctx = new AC(); ctx.resume && ctx.resume(); } catch { opts.toast && opts.toast('this browser cannot capture audio'); return false; }
      const run = ++gen, stale = () => run !== gen;
      setMode('starting');
      view = createView(opts.input, { injectCss: opts.injectCss !== false });
      view.start(); changed();
      try {
        const got = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        if (stale()) { for (const t of got.getTracks()) t.stop(); return false; }
        stream = got;
        resample = resampler(ctx.sampleRate);
        src = ctx.createMediaStreamSource(stream);
        mute = ctx.createGain(); mute.gain.value = 0;
        let onBlock;
        if (opts.workletUrl) {
          // an AudioWorklet (dictation-pcm.js): 2048-sample blocks off the main thread
          await ctx.audioWorklet.addModule(opts.workletUrl);
          if (stale()) return false;
          node = new AudioWorkletNode(ctx, 'dictation-pcm');
          node.port.onmessage = e => onBlock(e);
        } else {
          // no module URL (a page whose CSP allows no worklet script): a ScriptProcessorNode, same 2048-sample blocks
          node = ctx.createScriptProcessor(2048, 1, 1);
          node.onaudioprocess = e => onBlock({ data: e.inputBuffer.getChannelData(0).slice().buffer });
        }
        src.connect(node); node.connect(mute); mute.connect(ctx.destination);
        onBlock = e => {
          if (stale() || !(e.data instanceof ArrayBuffer)) return;
          const pcm = resample(new Float32Array(e.data));
          if (!pcm.length) return;
          // (finishing: the worklet's last block, flushed by stop(), still goes out)
          if (s.mode === 'listening' || s.mode === 'finishing') sendAudio(pcm);
          else if (s.mode === 'starting' && heldN < HOLD_MAX_S * RATE) { held.push(pcm); heldN += pcm.length; }
        };
        const url = await opts.connect();
        if (stale()) return false;
        const ws = socket = new WebSocket(url);
        ws.onopen = () => { if (!stale()) ws.send(JSON.stringify({ op: 'start', sampleRate: RATE, mode: opts.cohereMode || 'clean' })); };
        ws.onmessage = e => {
          if (stale()) return;
          let m; try { m = JSON.parse(e.data); } catch { return fail('unreadable answer from the server'); }
          if (m.type === 'listening') {
            if (!setMode('listening')) return;
            for (const p of held) sendAudio(p); held = []; heldN = 0;
          } else if (m.type === 'partial') { view && view.partial(m.text); changed(); }
          else if (m.type === 'final') { view && view.final(m.text); changed(); }
          else if (m.type === 'done') finish('');
          else if (m.type === 'error') fail(m.error);
        };
        ws.onerror = () => { if (!stale()) fail('live dictation connection failed'); };
        ws.onclose = () => { if (!stale()) fail('live dictation connection closed'); };
        timer = setTimeout(() => { if (!stale() && s.mode === 'starting') fail('Cohere did not become ready'); }, 40000);
        return true;
      } catch (e) {
        if (stale()) return false;
        const n = e && e.name;
        fail(n === 'NotAllowedError' || n === 'SecurityError' ? 'microphone permission was refused' : n === 'NotFoundError' ? 'no microphone found' : (e && e.message) || 'could not start the microphone');
        return false;
      }
    }
    /** Finish: send the last audio, ask the server to commit, wait for done. */
    function stop() {
      if (s.mode !== 'listening') return false;
      const run = gen;
      setMode('finishing');
      const flush = () => {
        if (run !== gen) return;
        release();
        if (socket && socket.readyState === 1) socket.send('{"op":"stop"}'); else return fail('live dictation connection closed');
        timer = setTimeout(() => { if (run === gen) fail('Cohere did not finish'); }, 30000);
      };
      if (node && node.port) {
        let done = false;
        const go = () => { if (!done) { done = true; flush(); } };
        const prev = node.port.onmessage;
        node.port.onmessage = e => { if (e.data === 'finished') go(); else prev && prev(e); };
        // (sends go out while finishing: the tail block is part of the utterance)
        try { node.port.postMessage('finish'); } catch { }
        setTimeout(go, 250);
      } else flush();
      return true;
    }
    s.start = start; s.stop = stop; s.cancel = cancel; s.setMode = setMode;
    return s;
  }

  window.CohereLive = { tokenize, align, plan, resampler, createView, createSession, UI_MODES, joinText, CSS };

  /** Council: a "Cohere live" choice in the engine picker beside the mic (app.js offers it). */
  window.initCohereLive = function ({ mic, input, toast, picker, isWhisperBusy = () => false, onChange = () => { } }) {
    const hint = document.querySelector('.composer-hint');
    let saved = null;
    const session = createSession({
      input, toast, onChange, workletUrl: '/assets/dictation-pcm.js',
      connect: async () => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?dictation=cohere',
      onMode(mode) {
        picker.disabled = mode !== 'idle';
        mic.classList.toggle('recording', mode === 'listening');
        mic.classList.toggle('transcribing', mode === 'starting' || mode === 'finishing');
        mic.setAttribute('aria-pressed', String(mode === 'listening'));
        mic.title = mode === 'listening' ? 'tap to finish live dictation' : mode === 'idle' ? 'tap to dictate' : 'preparing or finishing live dictation…';
        if (hint) {
          if (mode !== 'idle' && saved === null) saved = hint.textContent;
          hint.textContent = mode === 'starting' ? 'Starting Cohere live… (Esc cancels)' : mode === 'listening' ? 'Listening · tap mic to finish · Esc to cancel'
            : mode === 'finishing' ? 'Finishing…' : (saved !== null ? saved : hint.textContent);
          if (mode === 'idle') saved = null;
        }
      },
    });
    mic.addEventListener('click', e => {
      if (picker.value !== 'cohere-live' || isWhisperBusy()) return;
      e.stopImmediatePropagation();
      if (session.mode === 'idle') session.start();
      else if (session.mode === 'listening') session.stop();
      else if (session.mode === 'starting') session.cancel();
    }, true);
    document.addEventListener('keydown', e => {
      if (session.mode === 'idle') return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); session.cancel(); toast('dictation cancelled'); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
    document.getElementById('send')?.addEventListener('click', e => { if (session.mode !== 'idle') { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    window.addEventListener('pagehide', () => session.cancel());
    return { get active() { return session.mode !== 'idle'; }, cancel: () => session.cancel(), session };
  };
})();
