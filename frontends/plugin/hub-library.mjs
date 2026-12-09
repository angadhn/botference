// hub-library.mjs — the Library reader's side of the hub link: the owner's saved books and papers (page records of kind `book` or `pdf`),
// read one section at a time, their threads placed in the text, and a new comment anchored exactly as the extension anchors one.
//
// WHAT IS READ. Only what the companion already keeps for the extension: the record (title, author, kind, threads), the snapshot
// (`snapshots/<key>.html`, one <section> per PDF page headed "Page N" or per book chapter headed "Section N: title"), a book's figures
// (`<key>-figs/`) and a PDF's saved page pictures (`<key>-pN.png|jpg`). Nothing is fetched, nothing is copied anywhere else: a section's
// text goes out of this module only into the answer of ONE signed request, in pieces no larger than LIBRARY_LIMITS says.
//
// WHERE A READING PLACE LIVES. One small file beside the records (`library-places.json`, 0600): { <page key>: { section, offset, at } }.
// The extension keeps no place on the companion (its reader remembers a place in the browser only), and writing it into the page record
// would bump the record's `updated_at` (every list's order) and rewrite the index on every scroll. It is the companion's, so it follows
// the owner to every device that reads through the Hub.
//
// ONE PLACE, SHARED. The same file is the place the extension's book reader reads on open and writes as the reader moves (owner routes GET/POST
// /library-place, server.mjs), so a book is left off at the same spot on every device. An entry is { section, offset, frac, label, at }: the
// Hub writes an `offset` (characters into the section's text), the extension a `frac` (0..1 down the chapter); setPlace stores both, deriving the
// other from the section's text, and stamps `at` with ITS OWN clock. The newest write wins by construction (one entry per document, overwritten);
// which of two places a reader opens at is decided in ONE function on the reading side (epub.js placeWins). `label` is the words the Library list
// shows ("ch. 4, The kinetics" / "p. 7"), written with the place so a list never opens a document to say it.
//
// WHERE BOOKMARKS LIVE. `library-bookmarks.json` (0600), its own file: a place is rewritten on every scroll, a bookmark only when the owner
// adds, renames or removes one. { <page key>: [ { id, section, offset, snippet, label, at } ] }, in reading order, at most
// BOOKMARK_LIMITS.perDocument a document. `snippet` is the words at that spot, cut on the computer from the saved text (never taken from the
// request), so a bookmark can be shown and found again by its words when the text has moved. Dropped with the index like the others.
//
// WHERE A SHELF LIVES. A document is on one of two shelves, one field with one named list (SHELVES): `reading` or `not-reading`. A document with no
// stored shelf is `reading`. It is kept in its OWN small file beside the records (`library-shelves.json`, 0600), holding only the documents
// put on the other shelf: { <page key>: 'not-reading' }. Not on the page record: the extension rewrites records wholesale (and a write there
// bumps `updated_at`, every list's order), so a field the extension does not know could be lost; not in the places file, which a place save
// rewrites on every scroll and which is a place's alone. Entries for records that no longer exist are dropped at the next write. The one
// function that changes a shelf is setShelf, which refuses anything not in SHELVES.
//
// HOW A COMMENT IS ANCHORED. The extension cuts the anchor from the text of the whole document as the browser has it
// (content.js commitSelection: Anchor.buildAnchor over the document's text, Anchor.occurrenceAt for a document with no pages, the page
// number of a PDF, the chapter of a book). This module does the same, with the extension's own anchor.js, over the same text as the
// snapshot has it (every section's lines joined by a line break, a section after another), so a thread made here is found there by
// the extension's own `locate`. A section's offsets are those of its own text; `start` is where the selection began in it.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { writeJson, readJson } from './fsjson.mjs';

const Anchor = createRequire(import.meta.url)('./extension/anchor.js');

/** What a record may be to be in the Library: books and papers only (never an article, a Google Doc or the library conversation). */
export const LIBRARY_KINDS = Object.freeze(['book', 'pdf']);
/** The kinds a Library list can be asked for (one named list): `essay` is a clipping, `book` a book, `pdf` a paper; no kind asked = all of them. */
export const LIST_KINDS = Object.freeze(['essay', 'book', 'pdf']);
/** Every size, one list. A section's text, a thread's words, a list page, a figure: each answer is cut or refused at these. */
/** The two shelves, one named list; a document with no stored shelf is on the first. */
export const SHELVES = Object.freeze(['reading', 'not-reading']);
export const DEFAULT_SHELF = SHELVES[0];
export const LIBRARY_LIMITS = Object.freeze({
  page: 30,                 // records in one list answer
  titleChars: 200, authorChars: 200,
  sectionsMax: 3000,        // sections named in one document answer
  sectionTitleChars: 120,
  sectionTextBytes: 90 * 1024,   // one section's text in one answer (a chapter longer than this is cut at a line, and says so)
  threadsMax: 60, msgsMax: 30, msgChars: 6000, quoteChars: 600,
  threadsBytes: 140 * 1024,      // every thread of one section answer, as JSON (the link's whole answer is read back to 320 KB)
  figuresMax: 40,
  figureBytes: 2 * 1024 * 1024,  // a picture sent whole or not at all (the companion's own book-figure limit)
  queryChars: 80
});
/** Bookmarks' limits, one list. */
export const BOOKMARK_LIMITS = Object.freeze({ perDocument: 100, labelChars: 80, snippetChars: 120 });
export const BOOKMARK_OPS = Object.freeze(['add', 'rename', 'remove', 'list']);
/** What a bookmark can belong to: ONE named list, ONE function that says which it is. A saved book or paper is a 40-hex record key; a clipping
 *  (the owner's web essays in the Hub's Reading view) is its 16-hex id. For a clipping `section` is its PAGE (1, 2, ...) and `offset` the
 *  characters into that page's plain text, exactly what the `clipping` link route answers as `text`. Anything else is not an identity. */
export const IDENTITY_KINDS = Object.freeze(['library', 'clipping']);
export const identityKind = id => (/^[0-9a-f]{40}$/.test(String(id)) ? 'library' : /^[0-9a-f]{16}$/.test(String(id)) ? 'clipping' : null);
const BOOKMARK_ID = /^[a-z0-9]{6,20}$/;
/** A reading place's limits. */
export const PLACE_MAX_OFFSET = 10_000_000;
export const KEY_RE = /^[0-9a-f]{40}$/;
export const FIG_FILE_RE = /^fig-[0-9a-f]{12}\.(?:png|jpg|gif|webp)$/;
const FIG_LINE_RE = /^\[figure ([0-9a-f]{40}-figs\/fig-[0-9a-f]{12}\.(?:png|jpg|gif|webp))(?:: ([\s\S]*))?\]$/;
const MIME = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' });

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unescapeText = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') {
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
  }
  return Object.hasOwn(ENT, e.toLowerCase()) ? ENT[e.toLowerCase()] : m;
});
const line = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * The saved text, as sections: [{ n (the number in the heading: a PDF page, a book's place in reading order), title, lines }].
 * A line that names a figure of this document is { fig: '<key>-figs/<file>', alt } instead of a string. A closing "Truncated" notice
 * (the saved copy of a long book was cut) is `notice` on the result, never a section.
 */
export function parseSections(html) {
  const out = [];
  let notice = '';
  const re = /<section>\s*<h2>([\s\S]*?)<\/h2>\s*<p>([\s\S]*?)<\/p>\s*<\/section>/g;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const head = unescapeText(m[1].replace(/<[^>]*>/g, '')).trim();
    const body = m[2].split(/<br\s*\/?>/i).map(l => unescapeText(l.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (head === 'Truncated') { notice = body.join(' ').slice(0, 300); continue; }
    const page = /^Page (\d{1,6})$/.exec(head);
    const sec = /^Section (\d{1,6}): ([\s\S]*)$/.exec(head);
    const n = page ? Number(page[1]) : sec ? Number(sec[1]) : out.length + 1;
    const title = line(sec ? sec[2] : head, LIBRARY_LIMITS.sectionTitleChars) || `Section ${n}`;
    const lines = body.map(l => {
      const f = FIG_LINE_RE.exec(l);
      return f ? { fig: f[1], alt: line(f[2] || '', 200) } : l;
    });
    out.push({ n, title, lines });
  }
  return { sections: out, notice };
}

/** One section's text for anchoring: its text lines (figure lines are not text) joined by a line break. */
export const rawOf = sec => sec.lines.filter(l => typeof l === 'string').join('\n');

/** The whole document's text as the anchor is cut from it: every section's raw, one after another with a line break between. */
export function indexOfSections(sections) {
  let raw = '';
  const at = [];
  for (const s of sections) {
    const r = rawOf(s);
    if (raw) raw += '\n';
    at.push({ n: s.n, start: raw.length, end: raw.length + r.length });
    raw += r;
  }
  return { raw, at };
}

/**
 * deps: { store (the companion's store.mjs namespace), blocksOf(msg) → { blocks, cut } (hub-link.mjs), dir (the data folder, for the
 * places file), now() }.
 */
export function createLibrary({ store, blocksOf = () => ({ blocks: [], cut: false }), dir = store.DIR, now = () => new Date(), sizes = null, clips = null }) {
  const placesFile = path.join(dir, 'library-places.json');
  const shelvesFile = path.join(dir, 'library-shelves.json');
  const bookmarksFile = path.join(dir, 'library-bookmarks.json');
  const shelfOf = (key, all = readJson(shelvesFile, {}) || {}) => (all[key] === 'not-reading' ? 'not-reading' : DEFAULT_SHELF);
  // the parsed snapshot of one document, kept while its file is as it was (companion memory only)
  const parsed = new Map();
  function docOf(key) {
    const info = store.snapshotInfo(key);
    if (!info) return { sections: [], notice: '', raw: '', at: [] };
    const sig = `${info.bytes}:${info.captured_at}`;
    const hit = parsed.get(key);
    if (hit && hit.sig === sig) return hit.doc;
    const p = parseSections(store.readSnapshot(key));
    const doc = { ...p, ...indexOfSections(p.sections) };
    parsed.set(key, { sig, doc });
    if (parsed.size > 6) parsed.delete(parsed.keys().next().value);
    return doc;
  }
  const textSections = doc => doc.sections.filter(s => s.lines.some(l => typeof l === 'string'));
  const pageOf = key => (KEY_RE.test(String(key)) ? store.readPageByKey(key) : null);
  const kindOk = page => !!page && LIBRARY_KINDS.includes(store.kindOf(page)) && !page.hub && !store.isLibrary(page.url);
  const isOpen = t => t && !store.isResolved(t) && !t.deleted;

  // ---- the list ----
  function list({ offset = 0, limit = LIBRARY_LIMITS.page, shelf, kind } = {}) {
    const idx = store.readIndex();
    const shelves = readJson(shelvesFile, {}) || {};
    const rows = Object.entries(idx)
      .filter(([, v]) => v && LIBRARY_KINDS.includes(v.kind) && !v.owner_only && v.url !== store.LIBRARY_URL)
      .filter(([, v]) => kind === undefined || v.kind === kind)
      .filter(([k]) => shelf === undefined || shelfOf(k, shelves) === shelf)
      .sort((a, b) => String(b[1].updated_at || '').localeCompare(String(a[1].updated_at || '')));
    // the essays (clippings the allow-list lists) come after the books and papers; only the kinds and the shelf asked for
    const essays = (kind === undefined || kind === 'essay') && clips && clips.all ? clips.all().filter(e => shelf === undefined || shelfOf(e.id, shelves) === shelf) : [];
    const n = Math.max(1, Math.min(Number(limit) || LIBRARY_LIMITS.page, LIBRARY_LIMITS.page));
    const from = Math.max(0, Number(offset) || 0);
    const places = readJson(placesFile, {}) || {};
    const bookRows = rows.slice(from, from + n);
    const pageKeys = bookRows.map(([k]) => k);
    const freeable = shelf === 'not-reading' && sizes ? sizes(pageKeys) : {};
    const total = rows.length + essays.length;
    const essayFrom = Math.max(0, from - rows.length), essayTake = Math.max(0, from + n - rows.length) - essayFrom;
    const essayRows = essays.slice(essayFrom, essayFrom + essayTake).map(e => ({ key: e.id, title: line(e.title, LIBRARY_LIMITS.titleChars) || '(untitled)', ...(e.author ? { author: line(e.author, LIBRARY_LIMITS.authorChars) } : {}), kind: 'essay',
      shelf: shelfOf(e.id, shelves), has_text: true, open_threads: 0 }));
    const shown = bookRows.map(([key, v]) => {
      const page = store.readPageByKey(key);
      const open = page ? (page.threads || []).filter(isOpen).length : 0;
      return { key, title: line(v.title, LIBRARY_LIMITS.titleChars) || '(untitled)', ...(v.author ? { author: line(v.author, LIBRARY_LIMITS.authorChars) } : {}), kind: v.kind,
        shelf: shelfOf(key, shelves), ...(store.holdingOf(key) === 'trimmed' ? { holding: 'trimmed' } : (freeable[key] > 0 ? { freeable: freeable[key] } : {})), ...(places[key] && places[key].label ? { place: line(places[key].label, 90) } : {}), open_threads: open, has_text: store.hasSnapshot(key) && textSections(docOf(key)).length > 0, updated_at: String(v.updated_at || '') };
    });
    return { total, next: from + n < total ? from + n : null, books: [...shown, ...essayRows] };
  }

  // ---- placing threads in the text ----
  // The section a thread was made in, as the record says: a PDF's page, a book's chapter number, else its chapter title.
  function hintOf(thread, doc, kind) {
    const secs = doc.sections;
    if (kind === 'pdf' && Number(thread.page) > 0) return secs.find(s => s.n === Number(thread.page)) || null;
    if (kind === 'book') {
      if (Number(thread.chapter_no) > 0) { const s = secs.find(x => x.n === Number(thread.chapter_no)); if (s) return s; }
      if (thread.section) return secs.find(s => Anchor.normalize(s.title) === Anchor.normalize(thread.section)) || null;
    }
    return null;
  }
  /** → { sec (the section it is in, or the one it was hinted to), start, end (in that section's text) } | { sec, unanchored: true } | { sec: null, unanchored: true } */
  function place(thread, doc, kind) {
    const anchor = { quote: thread.quote, prefix: thread.prefix, suffix: thread.suffix, ordinal: thread.ordinal, occurrences: thread.occurrences };
    if (!Anchor.normalize(thread.quote || '')) return { sec: hintOf(thread, doc, kind), unanchored: true };
    const hint = hintOf(thread, doc, kind);
    if (hint) {
      const r = Anchor.locate(rawOf(hint), anchor);
      if (r.ok) return { sec: hint, start: r.start, end: r.end };
    }
    // (not where it says, or it says nowhere: the whole text, as the extension does)
    const r = Anchor.locate(doc.raw, anchor);
    if (r.ok) {
      const slot = doc.at.find(a => r.start >= a.start && r.start <= a.end) || null;
      const sec = slot ? doc.sections.find(s => s.n === slot.n) : null;
      if (sec && slot) return { sec, start: Math.max(0, r.start - slot.start), end: Math.min(slot.end, r.end) - slot.start };
    }
    return { sec: hint, unanchored: true };
  }
  const agentAuthor = a => /^(claude|codex)\b/i.test(String(a || '').trim());
  function threadView(t, where) {
    const msgs = (t.msgs || []).filter(m => m && m.kind !== 'tools').slice(-LIBRARY_LIMITS.msgsMax).map(m => {
      const text = String(m.text || '').slice(0, LIBRARY_LIMITS.msgChars);
      const hasGaps = Array.isArray(m.gaps) && m.gaps.some(g => g && g.mode !== 'removed');
      const blocks = hasGaps ? blocksOf(m).blocks : null;
      return { by: agentAuthor(m.author) ? 'agent' : 'owner', author: line(m.author, 40), ts: String(m.ts || ''), text, ...(blocks && blocks.length ? { blocks } : {}) };
    });
    return { id: String(t.id), status: store.isResolved(t) ? 'resolved' : 'open', quote: String(t.quote || '').slice(0, LIBRARY_LIMITS.quoteChars),
      anchored: !where.unanchored, ...(where.unanchored ? {} : { start: where.start, end: where.end }), msgs };
  }
  // a TRIMMED document has no text to place its comments in: they are listed by where the record says they were made (a paper's page, a book's chapter),
  // each with its quoted passage, in reading order. Nothing is read from the saved text, because there is none.
  function keptThreads(page, kind) {
    const label = t => (kind === 'pdf' ? (Number(t.page) > 0 ? `p. ${Number(t.page)}` : '') : (Number(t.chapter_no) > 0 ? `ch. ${Number(t.chapter_no)}${t.section ? `, ${line(t.section, 50)}` : ''}` : line(t.section, 60)));
    const at = t => (kind === 'pdf' ? Number(t.page) || 0 : Number(t.chapter_no) || 0);
    return (page.threads || []).filter(t => t && (t.msgs || []).length).sort((a, b) => at(a) - at(b))
      .slice(0, LIBRARY_LIMITS.threadsMax).map(t => ({ ...threadView(t, { unanchored: true }), label: label(t) }));
  }
  function placements(page, doc, kind) {
    return (page.threads || []).filter(t => t && (t.msgs || []).length).map(t => ({ t, where: place(t, doc, kind) }));
  }

  // ---- one document ----
  function doc(key) {
    const page = pageOf(key);
    if (!kindOk(page)) return { code: 'unknown' };
    const kind = store.kindOf(page);
    const d = docOf(key);
    const secs = textSections(d);
    const places = readJson(placesFile, {}) || {};
    const shelf = shelfOf(key);
    const placed = placements(page, d, kind);
    const counts = {};
    let unplaced = 0;
    for (const { t, where } of placed) {
      if (!isOpen(t)) continue;
      if (where.sec) counts[where.sec.n] = (counts[where.sec.n] || 0) + 1; else unplaced += 1;
    }
    const pics = kind === 'pdf' ? store.pageImagesOf(key) : [];
    return { key, kind, title: line(page.title, LIBRARY_LIMITS.titleChars) || '(untitled)',
      ...(page.article_meta && page.article_meta.author ? { author: line(page.article_meta.author, LIBRARY_LIMITS.authorChars) } : {}),
      holding: store.holdingOf(key), ...(store.holdingOf(key) === 'trimmed' ? { kept: keptThreads(page, kind) } : {}),
      has_text: secs.length > 0, notice: d.notice,
      sections: secs.slice(0, LIBRARY_LIMITS.sectionsMax).map(s => ({ n: s.n, title: s.title, ...(counts[s.n] ? { open: counts[s.n] } : {}) })),
      sections_cut: secs.length > LIBRARY_LIMITS.sectionsMax, unplaced, pictures: pics.length,
      place: places[key] && Number.isInteger(places[key].section) ? { section: places[key].section, offset: places[key].offset | 0, label: line(places[key].label, 90), at: String(places[key].at || '') } : null,
      bookmarks: bookmarksOf(key),
      shelf, title_known: Boolean(page.title) };
  }

  // ---- one section ----
  function section(key, n) {
    const page = pageOf(key);
    if (!kindOk(page)) return { code: 'unknown' };
    const kind = store.kindOf(page);
    const d = docOf(key);
    const secs = textSections(d);
    const at = secs.findIndex(s => s.n === Number(n));
    if (at < 0) return { code: 'no-such-section' };
    const s = secs[at];
    // the section's lines, cut at a line when over the limit; each text line's offset in the section's own text
    const lines = [];
    let used = 0, off = 0, cut = false, figs = 0;
    for (const l of s.lines) {
      if (typeof l !== 'string') {
        if (figs >= LIBRARY_LIMITS.figuresMax) continue;
        figs += 1; lines.push({ fig: l.fig.slice(l.fig.indexOf('/') + 1), alt: l.alt }); continue;
      }
      const cost = Buffer.byteLength(l) + 1;
      if (used + cost > LIBRARY_LIMITS.sectionTextBytes) { cut = true; break; }
      lines.push({ t: l, o: off });
      used += cost; off += l.length + 1;
    }
    const placed = placements(page, d, kind).filter(({ where }) => where.sec && where.sec.n === s.n);
    const threads = [];
    let tbytes = 0, threadsCut = placed.length > LIBRARY_LIMITS.threadsMax;
    for (const { t, where } of placed.slice(0, LIBRARY_LIMITS.threadsMax)) {
      const v = threadView(t, where);
      const size = Buffer.byteLength(JSON.stringify(v));
      if (tbytes + size > LIBRARY_LIMITS.threadsBytes) { threadsCut = true; break; }
      tbytes += size; threads.push(v);
    }
    const picture = kind === 'pdf' ? (store.findPageImage(key, s.n) ? path.extname(store.findPageImage(key, s.n)).slice(1) : '') : '';
    return { key, n: s.n, title: s.title, lines, cut, prev: at > 0 ? secs[at - 1].n : null, next: at + 1 < secs.length ? secs[at + 1].n : null,
      ...(picture ? { picture } : {}), threads, ...(threadsCut ? { threads_cut: true } : {}) };
  }

  // ---- a picture: a book's figure or a PDF's page picture, whole or refused ----
  function figure(key, { file, page: pageNo } = {}) {
    const rec = pageOf(key);
    if (!kindOk(rec)) return { code: 'unknown' };
    let f;
    if (file !== undefined) {
      if (store.kindOf(rec) !== 'book' || !FIG_FILE_RE.test(String(file))) return { code: 'unknown' };
      f = path.join(store.bookFigDir(key), String(file));
    } else {
      if (store.kindOf(rec) !== 'pdf' || !Number.isInteger(pageNo) || pageNo < 1) return { code: 'unknown' };
      f = store.findPageImage(key, pageNo);
      if (!f) return { code: 'unknown' };
    }
    let st;
    try { st = fs.statSync(f); } catch { return { code: 'unknown' }; }
    if (!st.isFile()) return { code: 'unknown' };
    if (st.size > LIBRARY_LIMITS.figureBytes) return { code: 'too-large' };
    const buf = fs.readFileSync(f);
    const ext = store.sniffFigure(buf);
    if (!ext) return { code: 'not-raster' };   // never SVG, never anything a browser could run
    return { type: MIME[ext], bytes: buf.length, b64: buf.toString('base64') };
  }

  // ---- the reading place ----
  const placeLabel = (kind, sec) => (kind === 'pdf' ? `p. ${sec.n}` : `ch. ${sec.n}${sec.title ? `, ${line(sec.title, 50)}` : ''}`);
  /** → { section, offset, frac, label, at } | null: where the owner left off (the shared place). */
  function getPlace(key) {
    const page = pageOf(key);
    if (!kindOk(page)) return { code: 'unknown' };
    const p = (readJson(placesFile, {}) || {})[key];
    return p && Number.isInteger(p.section) ? { section: p.section, offset: p.offset | 0, frac: Number(p.frac) || 0, label: line(p.label, 90), at: String(p.at || '') } : null;
  }
  /** `offset` (the Hub: characters into the section's text) or `frac` (the extension: 0..1 down the chapter): the other is worked out here. */
  function setPlace(key, { section: n, offset, frac }) {
    const page = pageOf(key);
    if (!kindOk(page)) return { code: 'unknown' };
    const haveOff = offset !== undefined, haveFrac = frac !== undefined;
    if (haveOff === haveFrac) return { code: 'bad-place' };
    if (!Number.isInteger(n) || n < 0 || n > 1_000_000) return { code: 'bad-place' };
    if (haveOff && (!Number.isInteger(offset) || offset < 0 || offset > PLACE_MAX_OFFSET)) return { code: 'bad-place' };
    if (haveFrac && !(typeof frac === 'number' && frac >= 0 && frac <= 1)) return { code: 'bad-place' };
    const sec = textSections(docOf(key)).find(s => s.n === n);
    const len = sec ? rawOf(sec).length : 0;
    const off = haveOff ? offset : Math.min(len, Math.round(frac * len));
    const fr = haveFrac ? frac : (len ? Math.min(1, off / len) : 0);
    const all = readJson(placesFile, {}) || {};
    const idx = store.readIndex();
    for (const k of Object.keys(all)) if (!idx[k]) delete all[k];
    all[key] = { section: n, offset: off, frac: Math.round(fr * 10000) / 10000, label: sec ? placeLabel(store.kindOf(page), sec) : '', at: now().toISOString() };
    writeJson(placesFile, all, { mode: 0o600 });
    return { ok: true, place: { section: n, offset: off, frac: all[key].frac, label: all[key].label, at: all[key].at } };
  }

  // ---- bookmarks ----
  // is this identity still there? a record in the index, or a clipping the allow-list still lists (the one place that says so)
  const identityLive = (id, idx = store.readIndex()) => (identityKind(id) === 'library' ? !!idx[id] : identityKind(id) === 'clipping' ? !!(clips && clips.live(id)) : false);
  /** A clipping was taken off the reading list: its bookmarks go with it. */
  function dropBookmarks(id) {
    if (identityKind(id) !== 'clipping') return false;
    const all = readJson(bookmarksFile, {}) || {};
    if (!all[id]) return false;
    delete all[id];
    writeJson(bookmarksFile, all, { mode: 0o600 });
    return true;
  }
  function bookmarksOf(key) {
    const list = (readJson(bookmarksFile, {}) || {})[key];
    if (!Array.isArray(list)) return [];
    // a clipping's bookmark is carried to where its words are under the split in force now (clippings.mjs carryPlace); one that cannot be found stays, marked `lost`
    if (identityKind(key) === 'clipping' && clips && clips.carry) {
      return list.map(b => { const at = clips.carry(key, b) || { section: b.section, offset: b.offset, lost: true }; return { id: b.id, section: at.section, offset: at.offset, snippet: b.snippet, label: b.label, at: b.at, ...(at.lost ? { lost: true } : {}) }; })
        .sort((a, b) => a.section - b.section || a.offset - b.offset);
    }
    return list.map(b => ({ id: b.id, section: b.section, offset: b.offset, snippet: b.snippet, label: b.label, at: b.at }));
  }
  /** op `add` {id?, section, offset, label?} | `rename` {id, label} | `remove` {id}. → { ok, bookmarks } | { code }. An add with an id already there replaces it (a retry). */
  function bookmark(key, { op, id, section: n, offset, label }) {
    const kind = identityKind(key);
    if (!kind) return { code: 'unknown' };
    // (the page text of a clipping, or null: no such clipping or page)
    const clipPage = page => (clips ? clips.page(key, page) : null);
    if (kind === 'library' ? !kindOk(pageOf(key)) : !(clips && clips.live(key))) return { code: 'unknown' };
    if (!BOOKMARK_OPS.includes(op)) return { code: 'bad-op' };
    if (op === 'list') return { ok: true, bookmarks: bookmarksOf(key) };
    const lab = label === undefined ? '' : line(label, BOOKMARK_LIMITS.labelChars + 1);
    if (lab.length > BOOKMARK_LIMITS.labelChars) return { code: 'label-too-long' };
    const all = readJson(bookmarksFile, {}) || {};
    const idx = store.readIndex();
    for (const k of Object.keys(all)) if (!identityLive(k, idx)) delete all[k];
    const list = Array.isArray(all[key]) ? all[key] : [];
    if (op === 'add') {
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000 || !Number.isInteger(offset) || offset < 0 || offset > PLACE_MAX_OFFSET) return { code: 'bad-place' };
      if (id !== undefined && !BOOKMARK_ID.test(String(id))) return { code: 'bad-id' };
      let words, extra = {};
      if (kind === 'library') { const sec = textSections(docOf(key)).find(s => s.n === n); if (!sec) return { code: 'no-such-section' }; words = rawOf(sec); }
      else { words = clipPage(n); if (words === null) return { code: 'no-such-section' }; extra = { split: clips.splitName(key), whole: clips.whole(key, n, offset) }; }
      const bid = id === undefined ? crypto.randomBytes(5).toString('hex') : String(id);
      const rest = list.filter(b => b.id !== bid);
      if (rest.length >= BOOKMARK_LIMITS.perDocument) return { code: 'too-many' };
      rest.push({ id: bid, section: n, offset, snippet: line(words.slice(offset, offset + 400), BOOKMARK_LIMITS.snippetChars), label: lab, at: now().toISOString(), ...extra });
      all[key] = rest;
    } else {
      if (!BOOKMARK_ID.test(String(id)) || !list.some(b => b.id === id)) return { code: 'no-such-bookmark' };
      all[key] = op === 'remove' ? list.filter(b => b.id !== id) : list.map(b => (b.id === id ? { ...b, label: lab } : b));
    }
    all[key].sort((a, b) => a.section - b.section || a.offset - b.offset);
    if (!all[key].length) delete all[key];
    writeJson(bookmarksFile, all, { mode: 0o600 });
    return { ok: true, bookmarks: bookmarksOf(key) };
  }

  // ---- the shelf ----
  // (a book or paper by its record key, or an essay by its clipping id: the one identity function says which, and that it is still there)
  function setShelf(key, shelf) {
    if (!SHELVES.includes(shelf)) return { code: 'bad-shelf' };
    if (identityKind(key) === 'clipping' ? !identityLive(key) : !kindOk(pageOf(key))) return { code: 'unknown' };
    const all = readJson(shelvesFile, {}) || {};
    const idx = store.readIndex();
    for (const k of Object.keys(all)) if (!identityLive(k, idx)) delete all[k];
    if (shelf === DEFAULT_SHELF) delete all[key]; else all[key] = shelf;
    writeJson(shelvesFile, all, { mode: 0o600 });
    return { ok: true, shelf };
  }

  // ---- a new comment: the anchor the extension would have cut ----
  /**
   * `section` n and the `quote` as selected, `start` the offset in that section's text where the selection began (a hint that picks
   * between copies of the same words). → { ok: true, url, anchor: addThread's fields, text (the section's, for the agent's turn) }
   *   | { ok: false, code: 'unknown' | 'no-such-section' | 'not-found' }
   */
  function bind(key, { section: n, quote, start }) {
    const page = pageOf(key);
    if (!kindOk(page)) return { ok: false, code: 'unknown' };
    const kind = store.kindOf(page);
    const d = docOf(key);
    const slot = d.at.find(a => a.n === Number(n));
    const sec = d.sections.find(s => s.n === Number(n));
    if (!slot || !sec) return { ok: false, code: 'no-such-section' };
    const spans = Anchor.findSpans(rawOf(sec), quote);
    if (!spans.length) return { ok: false, code: 'not-found' };
    const want = Number.isInteger(start) ? start : 0;
    const span = spans.reduce((best, s) => (Math.abs(s.start - want) < Math.abs(best.start - want) ? s : best), spans[0]);
    const gs = slot.start + span.start, ge = slot.start + span.end;
    const a = Anchor.buildAnchor(d.raw, gs, ge);
    if (!a.quote) return { ok: false, code: 'not-found' };
    const anchor = { quote: a.quote, prefix: a.prefix, suffix: a.suffix };
    if (kind === 'pdf') anchor.page_number = sec.n;
    else {
      // a document with no pages: the chapter (its title, its number in reading order, and its spine href when another thread of the
      // chapter has one), and which copy of the words this is where they repeat
      anchor.section = sec.title;
      anchor.chapter_no = sec.n;
      const sib = (page.threads || []).find(t => t && Number(t.chapter_no) === sec.n && t.chapter_href);
      if (sib) anchor.chapter_href = sib.chapter_href;
      // (a copy cut short of the end of the book counts only the copies it has: the extension counts all of them, so claim nothing)
      if (!d.notice) {
        const occ = Anchor.occurrenceAt(d.raw, a.quote, gs);
        anchor.ordinal = occ.ordinal; anchor.occurrences = occ.occurrences;
      }
    }
    return { ok: true, url: page.url, anchor, text: rawOf(sec) };
  }

  return { has: key => kindOk(pageOf(key)), known: key => (identityKind(key) === 'clipping' ? identityLive(key) : kindOk(pageOf(key))), list, doc, section, figure, getPlace, setPlace, bookmark, bookmarksOf, dropBookmarks, setShelf, shelfOf, bind, docOf };
}
