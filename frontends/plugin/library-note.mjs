// library-note.mjs — what `botference library-note` does (library-note-cli.mjs): find a book or paper in the owner's Library, leave a note on a passage of
// it (or on a page or chapter of a book that has no text), add a book held on paper only, and list a book's notes. An agent the owner is chatting with
// reads the page the owner photographed and calls this; nothing here reads a picture or calls a model.
//
// A NOTE IS AN ORDINARY THREAD, as a comment made in the Hub's reader is: authored as the owner (the first message's provenance `owner-typed`, its channel
// `hub-link`), placed in the text by the comments' own anchoring where the book has text. Three forms, said by `form` in the answer:
//   placed     the book has text and the passage was found (place-passage.mjs): the thread is anchored there; the saved quote is the BOOK'S text.
//   unplaced   the passage was not found (or was found more than once): kept with the quote as given, the page and chapter as given, no place.
//   placeless  a book with no text: a note with a page and/or chapter as given, and a quote only if one was given.
// A highlight without a note is the store's own form for one: a thread with no `mark` field (absent means highlight) whose first message has empty text.
//
// WRITING THE STORE. The data folder is read fresh at every call (the companion keeps no copy of a record that a write here would make stale) and each
// write is the store's own atomic one (tmp + rename), as the other command-line tools here write (continue-cli.mjs, library-space-cli.mjs). The companion
// is not asked: its local API is the owner's signed-in routes and refuses an empty comment, and this has to work while it sleeps. The whole of a note is one
// read, one change and one save with no waiting between them, so the only way to lose a write is the owner saving the same record in the same millisecond.
import crypto from 'node:crypto';
import { OWNER_TYPED } from './tkgaps.mjs';

export const NOTE_LIMITS = Object.freeze({ quoteChars: 2000, noteChars: 4000, chapterChars: 80, pageMax: 9999, titleChars: 200, authorChars: 200, found: 20, physicalMax: 500 });
/** What a record holds, from the store's one list (store.mjs HOLDINGS), as the answers of `find` and `list` say it. */
export const PHYSICAL_URL = 'bfp-book://physical/';
/** The forms a note can take, one named list: the answer of `add` says which. */
export const NOTE_FORMS = Object.freeze(['placed', 'unplaced', 'placeless']);
const KEY_RE = /^[0-9a-f]{40}$/;
const one = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
// Letters and digits of ANY script, lower case, accents set aside (a title in Greek or Devanagari folds to itself, not to nothing).
const fold = s => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
/** The same words, or (when there are no letters at all, so folding says nothing) the same characters. */
const sameWords = (a, b) => { const x = fold(a), y = fold(b); return x === y && (x !== '' || one(a, 2000) === one(b, 2000)); };
const TK_LINE = /(^|\n)\s*\/tk-/;

/** The ISBN as typed, made plain, or '' (hyphens and spaces dropped; ten or thirteen digits, the last of a ten may be X). */
export function isbnOf(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\s-]/g, '').toUpperCase();
  return /^(?:\d{9}[\dX]|\d{13})$/.test(s) ? s : '';
}

/** deps: { store (store.mjs), library (hub-library.mjs createLibrary), author() the owner's name, hubOrigin() the Hub's address or '' } */
export function createLibraryNote({ store, library, author = () => '', hubOrigin = () => '' }) {
  const held = key => (store.holdingOf(key) === 'full' && store.hasSnapshot(key) ? 'text' : 'none');
  const rowOf = (key, r) => ({ key, title: r.title, author: r.author || '', kind: r.kind, held: held(key), holding: store.holdingOf(key), ...(r.year ? { year: r.year } : {}) });
  /** Every book and paper not put away, as { key, title, author, kind, held, holding }. */
  function all() {
    const away = library.putAwayKeys();
    const out = [];
    for (const kind of ['book', 'pdf']) {
      for (let offset = 0; offset < 5000;) {
        const r = library.list({ offset, kind, limit: 100 });
        for (const b of r.books) if (b.kind === kind && !away.has(b.key)) out.push(rowOf(b.key, b));
        if (r.next === null || r.next === undefined) break;
        offset = r.next;
      }
    }
    return out;
  }
  /** → [{ key, title, author, kind, held }]: every word of `words` in the title or author (case, accents and punctuation set aside). */
  function find(words) {
    const want = fold(words).split(' ').filter(Boolean);
    if (!want.length) return [];
    return all().filter(b => { const h = fold(`${b.title} ${b.author}`); return want.every(w => h.includes(w)); }).slice(0, NOTE_LIMITS.found);
  }
  /** The record a name means: a 40-hex key, or an exact title. → { ok: true, row } | { ok: false, code: 'not-found' | 'ambiguous', candidates }. */
  function resolve(book) {
    const b = String(book == null ? '' : book).trim();
    if (!b || (!KEY_RE.test(b) && !fold(b))) return { ok: false, code: 'not-found', candidates: [] };
    const rows = all();
    if (KEY_RE.test(b)) { const r = rows.find(x => x.key === b); return r ? { ok: true, row: r } : { ok: false, code: 'not-found', candidates: [] }; }
    const hits = rows.filter(x => sameWords(x.title, b));
    if (hits.length === 1) return { ok: true, row: hits[0] };
    if (hits.length > 1) return { ok: false, code: 'ambiguous', candidates: hits.slice(0, NOTE_LIMITS.found) };
    return { ok: false, code: 'not-found', candidates: find(b) };
  }
  const pageNo = v => {
    if (v === undefined || v === null || v === '') return { ok: true, n: 0 };
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n <= NOTE_LIMITS.pageMax ? { ok: true, n } : { ok: false };
  };
  const addressOf = (key, id) => (hubOrigin() ? `${hubOrigin().replace(/\/+$/, '')}/blyg/hub?view=book&id=${key}&t=${id}` : '');

  /**
   * Leaves a note. → { ok: true, id, form, say, where, address, duplicate? } | { ok: false, code: 'not-found' | 'ambiguous' | 'bad-page' | 'nothing' | 'needs-quote', say, candidates? }.
   * The same quote, note, page and chapter as a note already there writes nothing (`duplicate: true`, the earlier note's id).
   */
  function add({ book, quote, note, page, chapter }) {
    const got = resolve(book);
    if (!got.ok) return { ok: false, code: got.code, say: got.code === 'ambiguous' ? 'More than one book has that title: say which, by its key.' : 'No book or paper in your Library has that title (put-away items are left out).', candidates: got.candidates };
    const key = got.row.key;
    const pg = pageNo(page);
    if (!pg.ok) return { ok: false, code: 'bad-page', say: 'A page is a whole number from 1 to 9999.' };
    const q = one(quote, NOTE_LIMITS.quoteChars), n = one(note, NOTE_LIMITS.noteChars), ch = one(chapter, NOTE_LIMITS.chapterChars);
    if (TK_LINE.test(String(note == null ? '' : note))) return { ok: false, code: 'bad-text', say: 'A note cannot start a line with /tk-.' };
    const hasText = got.row.held === 'text';
    if (hasText && !q) return { ok: false, code: 'needs-quote', say: 'This book has text: give the passage with --quote. (A book with no text takes a note with only a page or a chapter.)' };
    if (!hasText && !q && !n) return { ok: false, code: 'nothing', say: 'Give a note, or a passage, to keep.' };
    if (!q && !n && !pg.n && !ch) return { ok: false, code: 'nothing', say: 'Nothing to keep.' };
    const url = (store.readPageByKey(key) || {}).url;
    if (!url || !store.readPage(url)) return { ok: false, code: 'not-found', say: 'That record could not be read.', candidates: [] };
    // PLACING takes a while on a large book, and the companion may save the record meanwhile: so the passage is placed FIRST, and the record is read again, fresh, only
    // inside the store lock, where it is checked for the same note, changed and saved with no waiting between (nothing older than that read is ever saved).
    const placed = hasText ? library.placeQuote(key, q, { chapter: ch }) : { placed: false, say: 'this book has no text, so the note is kept with the page or chapter you gave' };
    const kept = placed.placed ? placed.quote : q;
    const partial = placed.placed && placed.words && placed.words.used < placed.words.of;
    const sameNote = t => t && !t.deleted && sameWords(t.quote, kept) && sameWords(((t.msgs || [])[0] || {}).text, n) && (Number(t.printed_page) || 0) === pg.n && sameWords(t.chapter_given, ch);
    const commit = () => {
      const fresh = store.readPage(url);
      if (!fresh) return { gone: true };
      const dup = (fresh.threads || []).find(sameNote);
      if (dup) return { dup: dup.id };
      const thread = store.addThread(fresh, { ...(placed.placed ? placed.anchor : { quote: kept }), text: n, author: author() });
      thread.via = 'hub-link';
      if (pg.n) thread.printed_page = pg.n;
      if (ch) thread.chapter_given = ch;
      if (partial) thread.quote_given = q;
      thread.msgs[0].provenance = OWNER_TYPED; thread.msgs[0].channel = 'hub-link';
      store.savePage(fresh);
      return { id: thread.id };
    };
    const locked = fn => (store.withStoreLock ? store.withStoreLock(fn) : fn());
    const there = id => ((store.readPage(url) || {}).threads || []).some(t => t && t.id === id);
    let res = locked(commit);
    if (res.gone) return { ok: false, code: 'not-found', say: 'That record could not be read.', candidates: [] };
    if (res.dup) return { ok: true, duplicate: true, id: res.dup, form: hasText ? (placed.placed ? 'placed' : 'unplaced') : 'placeless', say: 'Already there: nothing was written.', where: '', address: addressOf(key, res.dup) };
    // A writer with no lock (an older companion) may have saved over it in the same instant: look, and once more if the note is not there. The retry reads the record
    // fresh and first asks whether the note is already in it; it never saves a copy it read before.
    if (!there(res.id)) {
      const first = res.id;
      res = locked(commit);
      if (res.gone || !(res.id ? there(res.id) : there(res.dup))) return { ok: false, code: 'not-saved', say: `The note was not kept (the record changed under it: ${first}). Run it again.` };
      if (res.dup) res = { id: res.dup };
    }
    const thread = { id: res.id };
    const form = hasText ? (placed.placed ? 'placed' : 'unplaced') : 'placeless';
    const where = placed.placed ? placed.section : [ch ? (/^\d+$/.test(ch) ? `chapter ${ch}` : ch) : '', pg.n ? `page ${pg.n}` : ''].filter(Boolean).join(', ');
    const shape = n ? '' : ' (a highlight with no note)';
    const say = form === 'placed' ? `Saved${shape} in the text, ${where}: ${placed.say}.`
      : form === 'unplaced' ? `Saved${shape} but NOT placed in the text: ${placed.say}. Kept with its quote${where ? ` and ${where}` : ''}.`
        : `Saved${shape} as a note${where ? ` (${where})` : ''}.`;
    return { ok: true, id: thread.id, form, say, where, address: addressOf(key, thread.id), ...(placed.placed ? { quote: kept } : {}), ...(partial ? { words: placed.words, quote_given: q } : {}) };
  }

  /** A book held on paper only: no text; its notes are threads with a quote and a page or chapter. → { ok: true, key, existing? } | { ok: false, code, say }. */
  function addBook({ title, author: by, year, isbn }) {
    const t = one(title, NOTE_LIMITS.titleChars), a = one(by, NOTE_LIMITS.authorChars);
    if (!fold(t)) return { ok: false, code: 'no-title', say: 'A book needs a title with letters or digits in it.' };
    let y = 0;
    if (year !== undefined && year !== null && String(year).trim() !== '') { y = Number(String(year).trim()); if (!Number.isInteger(y) || y < 1000 || y > 2999) return { ok: false, code: 'bad-year', say: 'The year must be a whole number from 1000 to 2999.' }; }
    let id = '';
    if (isbn !== undefined && isbn !== null && String(isbn).trim() !== '') { id = isbnOf(isbn); if (!id) return { ok: false, code: 'bad-isbn', say: 'An ISBN is ten or thirteen digits (the last of ten may be X).' }; }
    const locked = fn => (store.withStoreLock ? store.withStoreLock(fn) : fn());
    const made = locked(() => {
      const mine = Object.entries(store.readIndex()).filter(([, v]) => v && String(v.url).startsWith(PHYSICAL_URL));
      const same = mine.find(([, v]) => sameWords(v.title, t) && sameWords(v.author, a));
      if (same) return { ok: true, key: same[0], existing: true, say: 'That book is already in your Library: nothing was written.' };
      if (mine.length >= NOTE_LIMITS.physicalMax) return { ok: false, code: 'too-many', say: 'There are too many books held on paper.' };
      const rec = store.upsertPage({ url: `${PHYSICAL_URL}${crypto.randomBytes(12).toString('hex')}`, title: t, site: 'physical book', kind: 'book',
        article_meta: { title: t, ...(a ? { author: a } : {}), ...(y ? { published: String(y) } : {}) },
        ...(a || id ? { book: { ...(a ? { authors: [a] } : {}), ...(id ? { identifier: `isbn:${id}` } : {}) } } : {}) });
      const key = store.pageKey(rec.url);
      let moved = { ok: false };
      try { moved = store.setHolding(key, 'physical'); } catch { /* the record is taken away below */ }
      if (!moved.ok) { try { store.deletePage(rec.url); } catch { /* nothing more to do */ } return { ok: false, code: 'not-made', say: 'The book could not be added: nothing was kept.' }; }
      return { ok: true, key, say: `Added "${t}", held on paper: it has no text, so its notes are kept with a page or a chapter.` };
    });
    return made;
  }

  /** The book's notes in reading order (placed ones by their place in the text; the rest, and a book with no text, by page, then chapter as typed, then when added). */
  function list(book) {
    const got = resolve(book);
    if (!got.ok) return { ok: false, code: got.code, say: got.code === 'ambiguous' ? 'More than one book has that title: say which, by its key.' : 'No book or paper in your Library has that title.', candidates: got.candidates };
    const d = library.doc(got.row.key);
    if (d.code) return { ok: false, code: 'not-found', say: 'That record could not be read.', candidates: [] };
    const byId = new Map(((store.readPageByKey(got.row.key) || {}).threads || []).map(t => [String(t.id), t]));
    const notes = d.highlights.map(h => {
      const t = byId.get(h.id) || {};
      const first = ((t.msgs || []).find(m => m && m.text) || {}).text || '';
      return { id: h.id, where: h.label, quote: String(t.quote || ''), note: String(first), ...(t.quote_given ? { quote_given: String(t.quote_given) } : {}), ...(t.printed_page ? { page: t.printed_page } : {}), ...(t.chapter_given ? { chapter: t.chapter_given } : {}),
        placed: h.n !== undefined, address: addressOf(got.row.key, h.id) };
    });
    return { ok: true, book: got.row, notes };
  }
  /**
   * The owner's own first message of a thread, changed (the Hub's Edit). Only a message the owner wrote through the Hub or `add` (owner-typed, channel hub-link),
   * the first of its thread; its words only (an empty text makes the thread a bare highlight). → { ok: true } | { ok: false, code: 'unknown' | 'unknown-thread' | 'not-yours' | 'bad-text', say }.
   */
  function edit(args) { return (store.withStoreLock ? store.withStoreLock(() => editNow(args)) : editNow(args)); }
  function editNow({ key, thread_id: id, text, ts }) {
    if (!KEY_RE.test(String(key)) || !library.has(key)) return { ok: false, code: 'unknown', say: 'That book is no longer in your Library.' };
    if (typeof text !== 'string' || text.length > NOTE_LIMITS.noteChars || TK_LINE.test(text)) return { ok: false, code: 'bad-text', say: `A note is text of at most ${NOTE_LIMITS.noteChars} characters, with no /tk line.` };
    const rec = store.readPage((store.readPageByKey(key) || {}).url);
    const t = rec && (rec.threads || []).find(x => x && String(x.id) === String(id) && !x.deleted);
    if (!t || !(t.msgs || []).length) return { ok: false, code: 'unknown-thread', say: 'That comment is no longer there.' };
    const m = t.msgs[0];
    // the page named which message it means by its time: it is the first of the thread as the STORE has it (the page's own copy is a slice of it)
    if (typeof ts !== 'string' || !ts || String(m.ts || '') !== ts) return { ok: false, code: 'unknown-thread', say: 'That comment has changed: reload the page.' };
    if ((m.gaps || []).some(g => g && g.mode !== 'removed')) return { ok: false, code: 'has-passage', say: 'This comment asks an agent for a passage: change it where it was written.' };
    if (t.via !== 'hub-link' || m.provenance !== OWNER_TYPED || m.origin || /^(claude|codex)\b/i.test(String(m.author || ''))) return { ok: false, code: 'not-yours', say: 'Only a note you wrote here, or left through an agent, can be edited from the Hub.' };
    const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n').trim();
    if (clean === String(m.text || '')) return { ok: true, same: true };
    if (!clean && !String(t.quote || '').trim()) return { ok: false, code: 'bad-text', say: 'A note with no passage needs some words.' };
    m.text = clean;
    m.edited_at = new Date().toISOString();
    store.savePage(rec);
    return { ok: true };
  }
  return { find, resolve, add, addBook, list, all, edit };
}
