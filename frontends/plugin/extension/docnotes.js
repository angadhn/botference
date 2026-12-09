// docnotes.js — "my notes" on a PAPER (PDF) or a BOOK (EPUB) in the Discuss panel (2026-12-09).
//
// The companion keeps ONE running note per saved book or paper, a draft in the owner's site checkout (library-notes.mjs); the Hub Library on the phone feeds the
// same note. This module is the extension's view of it: the tick "Add to my notes on this paper" in the box for a NEW comment, and the line "My notes: <title>" in
// the document's panel. It stores nothing of its own: the tick IS the companion's remembered choice for this document (`add`, the one the phone page uses), read
// and changed over POST /doc-notes. Never used on an ordinary web page: the drawer hands it nothing there, and the companion answers 404 to one.
//
// ONE NAMED STATE, held in one field (model.state), moved only through `moveTo`, which refuses an illegal move:
//   idle         nothing asked yet
//   loading      asking the companion what the notes are now
//   ready        the companion's answer is held (model.notes)
//   renaming     the title is being typed in the line (model.draft)
//   saving       a change (the tick, a new title) is on its way
//   unavailable  no notes for this document here (no site set up, not the owner, not saved yet): the tick and the line are absent
//   failed       the companion did not answer; the last answer, if any, is kept and shown with a plain sentence (model.error)
(function (root) {
  'use strict';

  const STATES = Object.freeze(['idle', 'loading', 'ready', 'renaming', 'saving', 'unavailable', 'failed']);
  const MOVES = Object.freeze({
    idle: ['loading'],
    loading: ['ready', 'unavailable', 'failed'],
    ready: ['loading', 'renaming', 'saving'],
    renaming: ['ready', 'saving', 'loading'],
    saving: ['ready', 'failed', 'unavailable'],
    unavailable: ['loading'],
    failed: ['loading', 'saving', 'renaming'],
  });
  const KINDS = Object.freeze(['pdf', 'book']);

  function moveTo(model, next) {
    if (!STATES.includes(next)) throw new Error('unknown notes state: ' + next);
    if (!(MOVES[model.state] || []).includes(next)) throw new Error('illegal notes move: ' + model.state + ' -> ' + next);
    model.state = next;
    return model;
  }

  // ---- words ----------------------------------------------------------------------------------------------------------------------
  const ONES = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
    'sixteen', 'seventeen', 'eighteen', 'nineteen'];
  const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
  /** A count in words: 0 → "no", 7 → "seven", 42 → "forty-two"; past ninety-nine, the digits. */
  function words(n) {
    n = Math.max(0, Math.floor(Number(n) || 0));
    if (n < 20) return ONES[n];
    if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : '');
    return String(n);
  }
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const noun = (n, one, many) => (Number(n) === 1 ? one : many);
  /** "no entries yet" · "one entry" · "three entries" */
  const entriesText = n => (Number(n) > 0 ? `${words(n)} ${noun(n, 'entry', 'entries')}` : 'no entries yet');
  /** What the Hub's `pending` count means to the reader, or ''. */
  const pendingText = n => (Number(n) > 0 ? `${cap(words(n))} ${noun(n, 'comment is', 'comments are')} waiting to be added to the notes (the site is busy or not ready); they are tried again when you reopen this.` : '');
  /** What `refused` means, or ''. `why` is the companion's own sentence for the latest. */
  const refusedText = (n, why) => (Number(n) > 0 ? `${cap(words(n))} ${noun(n, 'comment was', 'comments were')} not added to the notes${why ? `: ${String(why).replace(/[.\s]+$/, '')}` : ''}.` : '');
  const thing = kind => (kind === 'book' ? 'book' : 'paper');
  const tickLabel = kind => `Add to my notes on this ${thing(kind)}`;
  const AGENT_HINT = 'Questions to agents (comments with @) are not added to your notes.';

  // ---- the model ------------------------------------------------------------------------------------------------------------------
  /**
   * @param o.kind     'pdf' | 'book'  (anything else: the model stays unavailable and asks nothing)
   * @param o.call     (body) => Promise<{ ok, status?, data?: { notes }, error? }>   POST /doc-notes for THIS document ({} reads; { add } and { title } change)
   * @param o.onChange () => void   called after every move, so the panel can paint
   * @param o.wait     (ms) => Promise  (tests pass an instant one)
   */
  function create(o) {
    const kind = KINDS.includes(o.kind) ? o.kind : '';
    const changed = () => { try { if (o.onChange) o.onChange(); } catch (_) { /* painting is not the model's */ } };
    const wait = o.wait || (ms => new Promise(r => setTimeout(r, ms)));
    const m = { state: 'idle', kind, notes: null, error: '', draft: '', expect: 0 };
    const move = to => { moveTo(m, to); changed(); };

    function take(r) {
      const notes = r && r.ok && r.data && r.data.notes;
      if (notes && notes.available === true) { m.notes = notes; m.error = ''; return 'ready'; }
      // not a book or paper here, no site set up, or not the owner: the answer is "no notes", not an error
      if (r && (r.ok || r.status === 404 || r.status === 403)) { m.notes = null; return 'unavailable'; }
      m.error = String((r && r.error) || 'the companion did not answer');
      return 'failed';
    }
    async function load() {
      if (!kind) return m;
      if (m.state === 'loading' || m.state === 'saving') return m;
      move('loading');
      let r; try { r = await o.call({}); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      move(take(r));
      return m;
    }
    /** After a comment went in with the tick on: ask again until the entry shows (the companion adds it once the comment's own work is done), a few times at most. */
    async function settle(expected, tries = 4) {
      m.expect = Math.max(0, Number(expected) || 0);
      for (let i = 0; i < tries; i++) {
        await load();
        if (m.state !== 'ready' || !m.expect || (m.notes && (m.notes.entries >= m.expect || m.notes.refused > 0))) break;
        await wait(1500);
      }
      m.expect = 0;
      return m;
    }
    async function change(body) {
      if (!kind || !(m.state === 'ready' || m.state === 'renaming' || m.state === 'failed')) return m;
      move('saving');
      let r; try { r = await o.call(body); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      move(take(r));
      return m;
    }
    return {
      model: m,
      get state() { return m.state; },
      get notes() { return m.notes; },
      load, settle,
      /** The tick is shown: a paper or a book, and the companion says notes are available. */
      get shown() { return !!kind && !!m.notes && m.notes.available === true && m.state !== 'idle' && m.state !== 'unavailable'; },
      /** A request is out: the tick and Rename wait for it. */
      get busy() { return m.state === 'loading' || m.state === 'saving'; },
      /** The tick's state: the companion's remembered choice, never a copy held here. */
      get on() { return !!m.notes && m.notes.add === 'on'; },
      setAdd: want => change({ add: want ? 'on' : 'off' }),
      startRename() { if (m.state === 'ready' || m.state === 'failed') { m.draft = (m.notes && m.notes.title) || ''; m.error = ''; move('renaming'); } return m; },
      cancelRename() { if (m.state === 'renaming') { m.draft = ''; move('ready'); } return m; },
      rename(title) { const t = String(title == null ? m.draft : title).trim(); if (!t) return Promise.resolve(m); m.draft = ''; return change({ title: t }); },
      /** Whether a comment sent now goes into the notes: the tick is on and the comment is for nobody (route 'none': no pill, no @). */
      wants(route) { return this.shown && this.on && (route === 'none' || route === '' || route == null); },
      /** After a send: the page now exists on the companion (a first comment makes the record), so ask again if there was nothing to show. */
      recheck() { return m.state === 'unavailable' ? load() : Promise.resolve(m); },
    };
  }

  const api = { STATES, MOVES, KINDS, moveTo, words, entriesText, pendingText, refusedText, tickLabel, thing, AGENT_HINT, create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BFPDocNotes = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : globalThis));
