// hub-library.mjs — the Library reader's side of the hub link: the owner's saved books and papers (page records of kind `book` or `pdf`),
// read one section at a time, their threads placed in the text, and a new comment anchored exactly as the extension anchors one.
//
// WHAT IS READ. Only what the companion already keeps for the extension: the record (title, author, kind, threads), the snapshot
// (`snapshots/<key>.html`, one <section> per PDF page headed "Page N" or per book chapter or contents entry headed by its title, a <p> per paragraph;
// expandSections cuts a long chapter at its scene breaks and into parts the phone can show whole), a book's figures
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
// WHERE A SHELF LIVES. A document is on one of three shelves, one field with one named list (SHELVES): `reading`, `not-reading` or `put-away`. A document
// with no stored shelf is `reading`; a stored value that is not on the list (a newer computer's) is read as `put-away`, which no list shows. `put-away`
// is for a book or paper the owner never wants to see in a list but whose record is kept (nothing of it is deleted): the Hub's Library does not list it
// under its two shelves (only in its own "Put away" view), it is never on the public shelf (putting it away makes it `private` through setVisibility, and
// visibilityOf says `private` for it whatever a file says), and the pages list of the companion does not list it; its address still opens.
// It is kept in its OWN small file beside the records (`library-shelves.json`, 0600), holding only the documents
// put on another shelf: { <page key>: 'not-reading' | 'put-away' }. Not on the page record: the extension rewrites records wholesale (and a write there
// bumps `updated_at`, every list's order), so a field the extension does not know could be lost; not in the places file, which a place save
// rewrites on every scroll and which is a place's alone. Entries for records that no longer exist are dropped at the next write. The one
// function that changes a shelf is setShelf, which refuses anything not in SHELVES.
//
// WHERE VISIBILITY LIVES. Whether a book or paper is shown on the owner's PUBLIC shelf (the Hub's library site) is one field with one named list
// (VISIBILITIES): `private` (the default, and what a document with no stored value is) or `public`. It is kept like the shelf, in its OWN small
// file (`library-visibility.json`, 0600), holding only the documents marked `public`: { <page key>: 'public' }, for the same reasons. Only a
// book, a paper or an ESSAY (a saved web page, which the public shelf calls a link) can be marked, and the one function that changes it is
// setVisibility, which refuses anything not in the list. An essay is marked by its 16-hex clipping id, only while it is listed, and only if it has
// a web address the shelf may link to (the clipping's canonical source, and only if the owner confirmed it when secrets were taken out of it).
// Nothing else about a document (its place, notes, comments, text) is ever part of the public shelf: the shelf is told a title, an author, a
// kind, a year, the shelf and a cover picture (library-cover.mjs; an essay's is its site's favicon), by the Hub, and only for these documents;
// for an essay alone also its web address (`source` in a list of the marked: the Hub's `link` kind). A Hub that does not know an essay in that list
// leaves it out, and a computer that does not mark essays sends none.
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
import { chapterLabel, sectionName, shownPlaceLabel, PLACE_LABEL_VERSION } from './chapter-label.mjs';
import { placePassage, placeSay } from './place-passage.mjs';

const Anchor = createRequire(import.meta.url)('./extension/anchor.js');

/** What a record may be to be in the Library: books and papers only (never an article, a Google Doc or the library conversation). */
export const LIBRARY_KINDS = Object.freeze(['book', 'pdf']);
/** The kinds a Library list can be asked for (one named list): `essay` is a clipping, `book` a book, `pdf` a paper; no kind asked = all of them. */
export const LIST_KINDS = Object.freeze(['essay', 'book', 'pdf']);
/** Every size, one list. A section's text, a thread's words, a list page, a figure: each answer is cut or refused at these. */
/** The shelves, one named list; a document with no stored shelf is on the first. */
export const SHELVES = Object.freeze(['reading', 'not-reading', 'put-away']);
export const DEFAULT_SHELF = SHELVES[0];
export const PUT_AWAY = 'put-away';
/**
 * A paper's own web address, for the OWNER's Read only: the record's `url` when it is a bare https address (no credentials, no spaces or control
 * characters, capped), in its written-out form; else '' (a local upload keyed `bfp-pdf://…` keeps no file, so it has none). Never part of the public shelf.
 */
export const SOURCE_CHARS = 2000;
export function webAddress(raw) {
  if (typeof raw !== 'string' || raw.length > SOURCE_CHARS || /[\u0000-\u0020\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(raw)) return '';
  let u; try { u = new URL(raw); } catch { return ''; }
  return u.protocol === 'https:' && !u.username && !u.password && u.hostname && u.href.length <= SOURCE_CHARS ? u.href : '';
}

/** Who may see a book or paper on the public shelf, one named list: `private` (the default) or `public`. One field per document, changed only by setVisibility. */
export const VISIBILITIES = Object.freeze(['private', 'public']);
export const DEFAULT_VISIBILITY = VISIBILITIES[0];
export const LIBRARY_LIMITS = Object.freeze({
  page: 30,                 // records in one list answer
  titleChars: 200, authorChars: 200,
  sectionsMax: 3000,        // sections named in one document answer
  sectionTitleChars: 120,
  sectionTextBytes: 90 * 1024,   // one section's text in one answer (a last guard: expandSections has already cut every section to partBytes)
  partBytes: 60 * 1024,          // the most text expandSections puts in one section of a long chapter
  partLines: 1500,               // …and the most lines (the Hub reader keeps 4000)
  lineChars: 4000,               // a longer line is cut at a space into pieces (the Hub reader cuts one at 6000 characters)
  threadsMax: 60, highlightsMax: 400, msgsMax: 30, msgChars: 6000, quoteChars: 600,
  threadsBytes: 140 * 1024,      // every thread of one section answer, as JSON (the link's whole answer is read back to 320 KB)
  figuresMax: 40,
  figureBytes: 2 * 1024 * 1024,  // a picture sent whole or not at all (the companion's own book-figure limit)
  queryChars: 80
});
/** Bookmarks' limits, one list. */
export const BOOKMARK_LIMITS = Object.freeze({ perDocument: 100, labelChars: 80, snippetChars: 120 });
/** How many essays' favicons one list of the marked may fetch from the web (the others follow on the next ask). */
export const LINK_FETCHES_PER_CALL = 3;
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
 * The saved text, as the snapshot has it: [{ n (the number in the snapshot: a PDF page, a book chapter's place in reading order), ch (the
 * chapter it belongs to), title, lines, page (a PDF page) }]. A snapshot saved by the extension up to version b2 is ONE <p> per section with a
 * <br> at every line, headed "Section N: title"; from b3 it is a <p> per paragraph, headed by the contents title, the chapter number in
 * `data-bfp-n`. Both are read, and a <p> holding a real <br> is read as several lines (a line is what the phone shows as one block).
 * A line that names a figure of this document is { fig: '<key>-figs/<file>', alt } instead of a string. A closing "Truncated" notice
 * (the saved copy of a long book was cut) is `notice` on the result: expandSections shows it as the last section.
 */
export function parseSections(html) {
  const out = [];
  let notice = '';
  const re = /<section(?:\s+data-bfp-n="(\d{1,6})")?>\s*<h2>([\s\S]*?)<\/h2>([\s\S]*?)<\/section>/g;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const head = unescapeText(m[2].replace(/<[^>]*>/g, '')).trim();
    const body = [];
    for (const p of m[3].matchAll(/<p>([\s\S]*?)<\/p>/g)) {
      for (const piece of p[1].split(/<br\s*\/?>/i)) {
        const l = unescapeText(piece.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
        if (l) body.push(l);
      }
    }
    if (head === 'Truncated') { notice = body.join(' ').slice(0, 600); continue; }
    const page = /^Page (\d{1,6})$/.exec(head);
    const sec = /^Section (\d{1,6}): ([\s\S]*)$/.exec(head);
    const n = page ? Number(page[1]) : m[1] ? Number(m[1]) : sec ? Number(sec[1]) : out.length + 1;
    const title = line(sec ? sec[2] : head, LIBRARY_LIMITS.sectionTitleChars) || sectionName('', n);
    const lines = body.map(l => {
      const f = FIG_LINE_RE.exec(l);
      return f ? { fig: f[1], alt: line(f[2] || '', 200) } : l;
    });
    out.push({ n, ch: n, title, lines, ...(page ? { page: true } : {}) });
  }
  return { sections: out, notice };
}

/**
 * A separator paragraph: a short line made only of rule/ornament characters and spaces (`= = = = = =`, `* * *`, `***`, `---`, a centred
 * ornament), at most SEPARATOR_MAX characters. → the line without its spaces, or ''. A lone dash or two is not one (it is a dialogue dash).
 */
export const SEPARATOR_MAX = 20;
const SEPARATOR_CHARS = /^[\s*#=~_+\-–—•·∗⁎⁂❖❦❧☙§†‡◆◇○●■□▪▫◊★☆✦✧✱✲∼≈]+$/u;
export function separatorOf(l) {
  if (typeof l !== 'string' || l.length > SEPARATOR_MAX || !SEPARATOR_CHARS.test(l)) return '';
  const t = l.replace(/\s+/g, '');
  return t && (t.length >= 3 || /[^-–—=_]/.test(t)) ? t : '';
}
const firstWords = (lines, n = 6) => {
  const l = lines.find(x => typeof x === 'string' && !separatorOf(x));
  if (!l) return '';
  const w = l.replace(/^[\s"'‘’“”«»(\[—–-]+/, '').split(' ');
  return w.slice(0, n).join(' ') + (w.length > n ? '…' : '');
};
// a line too long for the phone's reader (it cuts a line at 6000 characters) is cut at a space into pieces, never cut short
function splitLong(l, max) {
  if (typeof l !== 'string' || l.length <= max) return [l];
  const out = [];
  let rest = l;
  while (rest.length > max) {
    let at = rest.lastIndexOf(' ', max);
    if (at < max / 2) at = max;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * The sections the reader is given, from the snapshot's: each book section is cut (1) at a recurring separator paragraph (two or more of the
 * same in one section: a scene or chapter break in a book with no chapter headings), the part after it titled by its first words and
 * starting with the separator, and (2) into parts no longer than LIBRARY_LIMITS.partBytes / partLines, because the phone's reader shows a
 * section up to a limit and cuts anything past it. Every part has its own unique `n` (the first part of a chapter keeps the chapter's), and
 * `ch`, the chapter, to find a thread by its chapter. A cut-short copy ends with a section that says so.
 */
export function expandSections(sections, notice = '') {
  const out = [];
  const taken = new Set(sections.map(s => s.n));
  const claimed = new Set();   // the numbers a first part already has (two snapshot sections may carry one chapter number)
  const fresh = (base) => {
    for (let j = 1; ; j++) {
      const c = base + 1000 * j;
      if (c <= 999_999 && !taken.has(c)) { taken.add(c); return c; }
      if (c > 999_999) { for (let k = 1; k <= 999_999; k++) if (!taken.has(k)) { taken.add(k); return k; } }
    }
  };
  for (const s of sections) {
    if (s.page || !s.lines.some(l => typeof l === 'string')) { out.push({ ...s, chTitle: s.title }); continue; }
    const counts = new Map();
    for (const l of s.lines) { const k = separatorOf(l); if (k) counts.set(k, (counts.get(k) || 0) + 1); }
    const breaks = new Set([...counts].filter(([, c]) => c >= 2).map(([k]) => k));
    // cut at the breaks
    const pieces = [];
    let cur = [];
    const hasText = a => a.some(x => typeof x !== 'string' || !separatorOf(x));
    for (const l of s.lines) {
      if (breaks.size && breaks.has(separatorOf(l)) && hasText(cur)) { pieces.push(cur); cur = []; }
      cur.push(l);
    }
    if (cur.length) pieces.push(cur);
    // cut to size
    let first = true;
    pieces.forEach((lines, pi) => {
      const base = pi === 0 ? s.title : (firstWords(lines) || s.title);
      let part = [], bytes = 0, k = 1;
      const emit = () => {
        if (!part.length) return;
        out.push({ n: first && !claimed.has(s.n) ? (claimed.add(s.n), s.n) : fresh(s.n), ch: s.ch, chTitle: s.title, title: k === 1 ? base : `${base} (cont. ${k})`, lines: part });
        first = false; k += 1; part = []; bytes = 0;
      };
      for (const l0 of lines) {
        for (const l of splitLong(l0, LIBRARY_LIMITS.lineChars)) {
          const cost = typeof l === 'string' ? Buffer.byteLength(l) + 1 : 0;
          if (part.length && (bytes + cost > LIBRARY_LIMITS.partBytes || part.length >= LIBRARY_LIMITS.partLines)) emit();
          part.push(l); bytes += cost;
        }
      }
      emit();
    });
  }
  if (notice) out.push({ n: fresh(0), ch: 0, title: 'The saved copy stops here', chTitle: '', lines: [notice], synthetic: true });
  return out;
}

/** One section's text for anchoring: its text lines (figure lines are not text) joined by a line break. */
export const rawOf = sec => sec.lines.filter(l => typeof l === 'string').join('\n');

/** The whole document's text as the anchor is cut from it: every section's raw, one after another with a line break between. */
export function indexOfSections(sections) {
  let raw = '';
  const at = [];
  for (const s of sections) {
    if (s.synthetic) continue;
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
export function createLibrary({ store, blocksOf = () => ({ blocks: [], cut: false }), dir = store.DIR, now = () => new Date(), sizes = null, clips = null, noteSay = () => '', covers = null }) {
  const placesFile = path.join(dir, 'library-places.json');
  const visibilityFile = path.join(dir, 'library-visibility.json');
  const shelvesFile = path.join(dir, 'library-shelves.json');
  const bookmarksFile = path.join(dir, 'library-bookmarks.json');
  // (no stored shelf: the first; a stored value off the list: `put-away`, which nothing shows)
  const shelfOf = (key, all = readJson(shelvesFile, {}) || {}) => (all[key] === undefined ? DEFAULT_SHELF : (SHELVES.includes(all[key]) ? all[key] : PUT_AWAY));
  // (a put-away item is private whatever the marks file says: the two fields cannot disagree)
  // (an essay, a saved web page, is public only while it is still listed: the same rule that keeps its shelf entry; a mark with no essay behind it is private)
  const visibilityOf = (key, all = readJson(visibilityFile, {}) || {}) => (all[key] === 'public' && shelfOf(key) !== PUT_AWAY && (identityKind(key) !== 'clipping' || !!(clips && clips.live(key))) ? 'public' : DEFAULT_VISIBILITY);
  // the year a book says it was published (its own metadata), when it says one
  const yearOf = page => { const m = /\b(1[0-9]{3}|2[0-9]{3})\b/.exec(String(page && page.article_meta && page.article_meta.published || '')); return m ? Number(m[1]) : null; };
  // the parsed snapshot of one document, kept while its file is as it was (companion memory only)
  const parsed = new Map();
  function docOf(key) {
    const info = store.snapshotInfo(key);
    if (!info) return { sections: [], notice: '', raw: '', at: [] };
    const sig = `${info.bytes}:${info.captured_at}`;
    const hit = parsed.get(key);
    if (hit && hit.sig === sig) return hit.doc;
    const p = parseSections(store.readSnapshot(key));
    const sections = expandSections(p.sections, p.notice);
    const doc = { notice: p.notice, sections, ...indexOfSections(sections) };
    parsed.set(key, { sig, doc });
    if (parsed.size > 6) parsed.delete(parsed.keys().next().value);
    return doc;
  }
  const textSections = doc => doc.sections.filter(s => s.lines.some(l => typeof l === 'string'));
  const pageOf = key => (KEY_RE.test(String(key)) ? store.readPageByKey(key) : null);
  // (an essay's own web address for the public shelf: https only, no credentials, capped: webAddress; '' when the clipping gives none)
  const essayAddress = id => webAddress(clips && clips.source ? clips.source(id) : '');
  const kindOk = page => !!page && LIBRARY_KINDS.includes(store.kindOf(page)) && !page.hub && !store.isLibrary(page.url);
  const isOpen = t => t && !store.isResolved(t) && !t.deleted;

  // ---- the list ----
  function list({ offset = 0, limit = LIBRARY_LIMITS.page, shelf, kind, visibility } = {}) {
    const idx = store.readIndex();
    const shelves = readJson(shelvesFile, {}) || {};
    const marks = readJson(visibilityFile, {}) || {};
    const rows = Object.entries(idx)
      .filter(([, v]) => v && LIBRARY_KINDS.includes(v.kind) && !v.owner_only && v.url !== store.LIBRARY_URL)
      .filter(([, v]) => kind === undefined || v.kind === kind)
      .filter(([k]) => shelf === undefined || shelfOf(k, shelves) === shelf)
      .filter(([k]) => visibility === undefined || visibilityOf(k, marks) === visibility)
      .sort((a, b) => String(b[1].updated_at || '').localeCompare(String(a[1].updated_at || '')));
    // the essays (clippings the allow-list lists) come after the books and papers; only the kinds and the shelf asked for
    // (asked for the marked, an essay comes only if it is marked, and only with a web address the shelf may link to)
    const essays = (kind === undefined || kind === 'essay') && clips && clips.all ? clips.all().filter(e => shelf === undefined || shelfOf(e.id, shelves) === shelf)
      .filter(e => visibility === undefined || (visibilityOf(e.id, marks) === visibility && (visibility !== 'public' || !!essayAddress(e.id)))) : [];
    const n = Math.max(1, Math.min(Number(limit) || LIBRARY_LIMITS.page, LIBRARY_LIMITS.page));
    const from = Math.max(0, Number(offset) || 0);
    const places = readJson(placesFile, {}) || {};
    const bookRows = rows.slice(from, from + n);
    const pageKeys = bookRows.map(([k]) => k);
    const freeable = shelf === 'not-reading' && sizes ? sizes(pageKeys) : {};
    const total = rows.length + essays.length;
    const essayFrom = Math.max(0, from - rows.length), essayTake = Math.max(0, from + n - rows.length) - essayFrom;
    const essayRows = essays.slice(essayFrom, essayFrom + essayTake).map(e => {
      const pub = visibilityOf(e.id, marks);
      // (only in a list of the marked: the page's own address, which the shelf's Open goes to, and the name of its favicon)
      const source = visibility === 'public' && pub === 'public' ? essayAddress(e.id) : '';
      return { key: e.id, title: line(e.title, LIBRARY_LIMITS.titleChars) || '(untitled)', ...(e.author ? { author: line(e.author, LIBRARY_LIMITS.authorChars) } : {}), kind: 'essay',
        shelf: shelfOf(e.id, shelves), visibility: pub, ...(source ? { source } : {}), ...(source && covers && covers.knownId(e.id) ? { cover: covers.knownId(e.id) } : {}), has_text: true, open_threads: 0 };
    });
    const shown = bookRows.map(([key, v]) => {
      const page = store.readPageByKey(key);
      const pub = visibilityOf(key, marks);
      const open = page ? (page.threads || []).filter(isOpen).length : 0;
      // (any comment at all, resolved or not: the row's link to its list of highlights is there while there is one, with no count)
      const hasNotes = !!page && (page.threads || []).some(t => t && !t.deleted && (t.msgs || []).length);
      // (only in a list of the marked, only a paper's, only when it has a real address: what the owner's Read on the shelf opens)
      const source = visibility === 'public' && pub === 'public' && v.kind === 'pdf' ? webAddress(v.url) : '';
      return { key, title: line(v.title, LIBRARY_LIMITS.titleChars) || '(untitled)', ...(v.author ? { author: line(v.author, LIBRARY_LIMITS.authorChars) } : {}), kind: v.kind,
        shelf: shelfOf(key, shelves), visibility: pub, ...(yearOf(page) ? { year: yearOf(page) } : {}),
        // (a marked item's cover picture, by the name of its bytes: what the public shelf's Hub asks for; prepareCovers makes them before a marked list)
        ...(pub === 'public' && covers && covers.knownId(key) ? { cover: covers.knownId(key) } : {}), ...(source ? { source } : {}),
        ...(store.holdingOf(key) !== 'full' ? { holding: store.holdingOf(key) } : (freeable[key] > 0 ? { freeable: freeable[key] } : {})), ...(shownPlaceLabel(places[key]) ? { place: line(shownPlaceLabel(places[key]), 90) } : {}), open_threads: open, ...(hasNotes ? { has_notes: true } : {}), has_text: store.hasSnapshot(key) && textSections(docOf(key)).length > 0, updated_at: String(v.updated_at || '') };
    });
    return { total, next: from + n < total ? from + n : null, books: [...shown, ...essayRows] };
  }

  // ---- placing threads in the text ----
  // The sections a thread was made in, as the record says: a PDF's page, a book's chapter number (every part of that chapter), else
  // its chapter title.
  function hintsOf(thread, doc, kind) {
    const secs = doc.sections.filter(s => !s.synthetic);
    if (kind === 'pdf' && Number(thread.page) > 0) return secs.filter(s => s.n === Number(thread.page));
    if (kind === 'book') {
      if (Number(thread.chapter_no) > 0) { const c = secs.filter(x => x.ch === Number(thread.chapter_no)); if (c.length) return c; }
      if (thread.section) { const t = Anchor.normalize(thread.section); return secs.filter(s => Anchor.normalize(s.chTitle) === t || Anchor.normalize(s.title) === t); }
    }
    return [];
  }
  /** → { sec (the section it is in, or the one it was hinted to), start, end (in that section's text) } | { sec, unanchored: true } | { sec: null, unanchored: true } */
  function place(thread, doc, kind) {
    const anchor = { quote: thread.quote, prefix: thread.prefix, suffix: thread.suffix, ordinal: thread.ordinal, occurrences: thread.occurrences };
    const hints = hintsOf(thread, doc, kind);
    if (!Anchor.normalize(thread.quote || '')) return { sec: hints[0] || null, unanchored: true };
    for (const hint of hints) {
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
    return { sec: hints[0] || null, unanchored: true };
  }
  // the page number printed on the paper, as the owner gave it (a thread made by `library-note add`): not a PDF page, and not a chapter
  const printedPageOf = t => (Number.isInteger(t && t.printed_page) && t.printed_page > 0 ? t.printed_page : 0);
  const chapterGivenOf = t => line(t && t.chapter_given, 80);
  const agentAuthor = a => /^(claude|codex)\b/i.test(String(a || '').trim());
  function threadView(t, where, key = '') {
    const msgs = (t.msgs || []).filter(m => m && m.kind !== 'tools').slice(-LIBRARY_LIMITS.msgsMax).map(m => {
      const text = String(m.text || '').slice(0, LIBRARY_LIMITS.msgChars);
      const hasGaps = Array.isArray(m.gaps) && m.gaps.some(g => g && g.mode !== 'removed');
      const blocks = hasGaps ? blocksOf(m).blocks : null;
      // `mine`: the owner's own words, typed through the link (the only message whose agent passages may be asked again from the Hub)
      const mine = t.via === 'hub-link' && m.provenance === 'owner-typed' && !m.origin && !agentAuthor(m.author);
      // `first`: this is the thread's own first message in the store (the list here leaves tool messages out and keeps only the last few, so its first may not be it);
      // `gapped`: it asks an agent for a passage that is still there. Only a first, ungapped, `mine` message is the Hub's to edit.
      return { by: agentAuthor(m.author) ? 'agent' : 'owner', author: line(m.author, 40), ts: String(m.ts || ''), text, ...(mine ? { mine: true } : {}), ...(m === (t.msgs || [])[0] ? { first: true } : {}), ...(hasGaps ? { gapped: true } : {}), ...(blocks && blocks.length ? { blocks } : {}) };
    });
    // (a note left by `library-note add`: the page printed on the paper and the chapter as the owner typed it, shown as given)
    return { id: String(t.id), status: store.isResolved(t) ? 'resolved' : 'open', quote: String(t.quote || '').slice(0, LIBRARY_LIMITS.quoteChars),
      ...(printedPageOf(t) ? { printed_page: printedPageOf(t) } : {}), ...(chapterGivenOf(t) ? { chapter_given: chapterGivenOf(t) } : {}),
      anchored: !where.unanchored, ...(where.unanchored ? {} : { start: where.start, end: where.end }), msgs, ...(key && noteSay(key, String(t.id)) ? { note_say: noteSay(key, String(t.id)) } : {}) };
  }
  // THE ORDER OF NOTES LEFT BY `library-note add` WHEN THEY HAVE NO PLACE IN A TEXT, in one rule: those with a page number by page, then those with only a chapter
  // (as typed; numbers by value, so 2 comes before 10), then the rest in the order they were added.
  const givenRank = t => (printedPageOf(t) ? 0 : chapterGivenOf(t) ? 1 : 2);
  const natural = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
  const givenOrder = items => items.sort((a, b) => givenRank(a.t) - givenRank(b.t)
    || (givenRank(a.t) === 0 ? printedPageOf(a.t) - printedPageOf(b.t) : givenRank(a.t) === 1 ? natural(chapterGivenOf(a.t), chapterGivenOf(b.t)) : 0) || a.i - b.i);
  const givenLabel = t => [chapterGivenOf(t) ? (/^\d+$/.test(chapterGivenOf(t)) ? `ch. ${chapterGivenOf(t)}` : chapterGivenOf(t)) : '', printedPageOf(t) ? `p. ${printedPageOf(t)}` : ''].filter(Boolean).join(', ');
  // a TRIMMED document has no text to place its comments in: they are listed by where the record says they were made (a paper's page, a book's chapter),
  // each with its quoted passage, in reading order. Nothing is read from the saved text, because there is none. A book held on paper only (`byPrintedPage`)
  // is listed by the place the owner gave (givenOrder).
  function keptThreads(page, kind, { byPrintedPage = false } = {}) {
    const label = t => (byPrintedPage ? givenLabel(t) : kind === 'pdf' ? (Number(t.page) > 0 ? `p. ${Number(t.page)}` : '') : chapterLabel(line(t.section, 60)));
    const at = t => (kind === 'pdf' ? Number(t.page) || 0 : Number(t.chapter_no) || 0);
    const live = (page.threads || []).filter(t => t && (t.msgs || []).length && !t.deleted).map((t, i) => ({ t, i }));
    const ordered = byPrintedPage ? givenOrder(live) : live.sort((a, b) => (at(a.t) === at(b.t) ? a.i - b.i : at(a.t) - at(b.t)));
    return ordered.slice(0, LIBRARY_LIMITS.threadsMax).map(({ t }) => ({ ...threadView(t, { unanchored: true }), label: label(t) }));
  }
  // THE JUMP LIST: every comment of the book in reading order, each with the first words of what it is about and where it is. A comment the text places
  // is ordered by its place in the text; the rest follow in givenOrder. `n` is the section to open (only for a comment the text places).
  function highlightsOf(page, kind, d, placed, physical) {
    const first = t => line(t.quote, 90) || line(((t.msgs || []).find(m => m && m.text) || {}).text, 90);
    const row = (t, extra) => ({ id: String(t.id), first: first(t), ...extra });
    if (physical) return givenOrder(placed.filter(({ t }) => !t.deleted).map(({ t }, i) => ({ t, i }))).map(({ t }) => row(t, { label: givenLabel(t) }));
    const order = new Map(textSections(d).map((s, i) => [s.n, i]));
    const live = placed.filter(({ t }) => !t.deleted).map(({ t, where }, i) => ({ t, where, i }));
    const here = live.filter(x => x.where.sec && !x.where.unanchored).sort((a, b) => order.get(a.where.sec.n) - order.get(b.where.sec.n) || a.where.start - b.where.start);
    const loose = givenOrder(live.filter(x => !(x.where.sec && !x.where.unanchored)));
    return [...here.map(x => row(x.t, { n: x.where.sec.n, label: [line(x.where.sec.title, 60), printedPageOf(x.t) ? `p. ${printedPageOf(x.t)}` : ''].filter(Boolean).join(', ') })),
      ...loose.map(x => row(x.t, { label: givenLabel(x.t) }))];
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
    const loose = [];
    for (const { t, where } of placed) {
      if (!isOpen(t)) continue;
      if (where.sec) counts[where.sec.n] = (counts[where.sec.n] || 0) + 1; else { unplaced += 1; loose.push(t); }
    }
    const pics = kind === 'pdf' ? store.pageImagesOf(key) : [];
    const allHighlights = highlightsOf(page, kind, d, placed, store.holdingOf(key) === 'physical');
    const keptAll = (page.threads || []).filter(t => t && (t.msgs || []).length && !t.deleted).length;
    const cardsCut = store.holdingOf(key) === 'full' ? Math.max(0, loose.length - LIBRARY_LIMITS.threadsMax) : Math.max(0, keptAll - LIBRARY_LIMITS.threadsMax);
    return { key, kind, title: line(page.title, LIBRARY_LIMITS.titleChars) || '(untitled)',
      ...(page.article_meta && page.article_meta.author ? { author: line(page.article_meta.author, LIBRARY_LIMITS.authorChars) } : {}),
      holding: store.holdingOf(key), ...(store.holdingOf(key) === 'trimmed' ? { kept: keptThreads(page, kind) } : store.holdingOf(key) === 'physical' ? { kept: keptThreads(page, kind, { byPrintedPage: true }) } : {}),
      // (a comment whose place the text does not name, a passage not found in it: listed here with the place the owner gave, as the Hub lists the ones it could not place)
      // (the jump list names every comment up to highlightsMax; the cards below it are drawn up to threadsMax: `highlights_cut` and `cards_cut` say how many are left out, so the page says so)
      highlights: allHighlights.slice(0, LIBRARY_LIMITS.highlightsMax), ...(allHighlights.length > LIBRARY_LIMITS.highlightsMax ? { highlights_cut: allHighlights.length - LIBRARY_LIMITS.highlightsMax } : {}),
      ...(loose.length && store.holdingOf(key) === 'full' ? { unplaced_threads: loose.slice(0, LIBRARY_LIMITS.threadsMax).map(t => ({ ...threadView(t, { unanchored: true }), label: givenLabel(t) })) } : {}),
      ...(cardsCut > 0 ? { cards_cut: cardsCut } : {}),
      has_text: secs.length > 0, notice: d.notice,
      sections: secs.slice(0, LIBRARY_LIMITS.sectionsMax).map(s => ({ n: s.n, title: s.title, ...(counts[s.n] ? { open: counts[s.n] } : {}) })),
      sections_cut: secs.length > LIBRARY_LIMITS.sectionsMax, unplaced, pictures: pics.length,
      place: places[key] && Number.isInteger(places[key].section) ? { section: places[key].section, offset: places[key].offset | 0, label: line(shownPlaceLabel(places[key]), 90), at: String(places[key].at || '') } : null,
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
      const v = threadView(t, where, key);
      const size = Buffer.byteLength(JSON.stringify(v));
      if (tbytes + size > LIBRARY_LIMITS.threadsBytes) { threadsCut = true; break; }
      tbytes += size; threads.push(v);
    }
    const picture = kind === 'pdf' ? (store.findPageImage(key, s.n) ? path.extname(store.findPageImage(key, s.n)).slice(1) : '') : '';
    return { key, n: s.n, title: s.title, lines, cut, prev: at > 0 ? secs[at - 1].n : null, next: at + 1 < secs.length ? secs[at + 1].n : null,
      ...(picture ? { picture } : {}), threads, ...(threadsCut ? { threads_cut: true } : {}) };
  }

  // ---- an essay's comments: the threads of the page record for the essay's own address, placed in one page of its text ----
  // An essay (a clipping) has no record of its own: its comments are the threads of the PAGE RECORD for its canonical source address, the one the
  // extension keeps for the live page and the one a reply from the Hub is filed on (server.mjs bindClipping). They are read from there each time, and copied
  // nowhere. `clips.threadsOf(id)` says: null (no such essay) | { address: 'unconfirmed' } (the address lost a secret on the way in and the owner has not
  // confirmed it: no comments until then, as no reply goes until then) | { address: 'confirmed', page (the record, or null when none exists yet), parts }
  // where parts are the essay's pages as { text, start } (the whole text is the pages' texts joined by a blank line; `start` is where each begins in it).
  // A thread is placed by the extension's own `locate` over that whole text, so the page it belongs on is the page that holds its words, the same page whatever
  // the Hub is showing; on the page being shown it is `anchored` with start/end in THAT PAGE's text. A thread whose words are not in the saved text (the live
  // page may differ from what was saved) is listed on every page, `anchored: false`, with its quote.
  function clipThreads(id, n) {
    const where = identityKind(id) === 'clipping' && clips && clips.threadsOf ? clips.threadsOf(id) : null;
    if (!where) return { code: 'unknown' };
    if (where.address !== 'confirmed') return { key: id, n, address: where.address, threads: [] };
    const parts = where.parts || [];
    const at = Number(n) - 1;
    if (!Number.isInteger(at) || at < 0 || at >= parts.length) return { code: 'no-such-section' };
    const whole = parts.map(p => p.text).filter(Boolean).join('\n\n');
    const live = ((where.page && where.page.threads) || []).filter(t => t && (t.msgs || []).length && !t.deleted);
    const shown = [];
    for (const t of live) {
      const anchor = { quote: t.quote, prefix: t.prefix, suffix: t.suffix, ordinal: t.ordinal, occurrences: t.occurrences };
      const r = Anchor.normalize(t.quote || '') ? Anchor.locate(whole, anchor) : { ok: false };
      if (!r.ok) { shown.push({ t, w: { unanchored: true }, order: Infinity }); continue; }
      let k = 0;
      parts.forEach((p, i) => { if (p.text && p.start <= r.start) k = i; });
      if (k !== at) continue;
      const base = parts[k].start;
      shown.push({ t, w: { start: Math.max(0, r.start - base), end: Math.min(parts[k].text.length, r.end - base) }, order: r.start });
    }
    shown.sort((a, b) => a.order - b.order);
    const threads = [];
    let tbytes = 0, cut = shown.length > LIBRARY_LIMITS.threadsMax;
    for (const { t, w } of shown.slice(0, LIBRARY_LIMITS.threadsMax)) {
      const v = threadView(t, w);
      const size = Buffer.byteLength(JSON.stringify(v));
      if (tbytes + size > LIBRARY_LIMITS.threadsBytes) { cut = true; break; }
      tbytes += size; threads.push(v);
    }
    return { key: id, n: Number(n), address: 'confirmed', threads, ...(cut ? { threads_cut: true } : {}) };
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
  const placeLabel = (kind, sec) => (kind === 'pdf' ? `p. ${sec.n}` : (chapterLabel(line(sec.chTitle || sec.title, 60)) || sectionName('', sec.ch || sec.n)));
  /** → { section, offset, frac, label, at } | null: where the owner left off (the shared place). */
  function getPlace(key) {
    const page = pageOf(key);
    if (!kindOk(page)) return { code: 'unknown' };
    const p = (readJson(placesFile, {}) || {})[key];
    return p && Number.isInteger(p.section) ? { section: p.section, offset: p.offset | 0, frac: Number(p.frac) || 0, label: line(shownPlaceLabel(p), 90), at: String(p.at || '') } : null;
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
    all[key] = { section: n, offset: off, frac: Math.round(fr * 10000) / 10000, label: sec ? placeLabel(store.kindOf(page), sec) : '', lv: PLACE_LABEL_VERSION, at: now().toISOString() };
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
    // (put away: a book or paper only; an essay has no such shelf)
    if (shelf === PUT_AWAY && identityKind(key) === 'clipping') return { code: 'bad-shelf' };
    if (identityKind(key) === 'clipping' ? !identityLive(key) : !kindOk(pageOf(key))) return { code: 'unknown' };
    // putting away first makes it private, through the one visibility setter; if that fails nothing is put away
    if (shelf === PUT_AWAY && visibilityOf(key) !== DEFAULT_VISIBILITY) { const v = setVisibility(key, DEFAULT_VISIBILITY); if (v.code) return v; }
    const all = readJson(shelvesFile, {}) || {};
    const idx = store.readIndex();
    for (const k of Object.keys(all)) if (!identityLive(k, idx)) delete all[k];
    if (shelf === DEFAULT_SHELF) delete all[key]; else all[key] = shelf;
    writeJson(shelvesFile, all, { mode: 0o600 });
    return { ok: true, shelf };
  }

  // ---- visibility on the public shelf ----
  // (a book or paper only: an essay is never on it; the one function that changes the field, refusing what is not on the list)
  function setVisibility(key, visibility) {
    if (!VISIBILITIES.includes(visibility)) return { code: 'bad-visibility' };
    const essay = identityKind(key) === 'clipping';
    // (an essay must be listed, and have a web address the shelf may link to: without one there is nothing to open)
    if (essay ? !identityLive(key) : !kindOk(pageOf(key))) return { code: 'unknown' };
    if (essay && visibility === 'public' && !essayAddress(key)) return { code: 'no-address' };
    if (visibility === 'public' && shelfOf(key) === PUT_AWAY) return { code: 'put-away' };   // (bring it back first)
    const all = readJson(visibilityFile, {}) || {};
    const idx = store.readIndex();
    for (const k of Object.keys(all)) if (!(identityKind(k) === 'clipping' ? identityLive(k) : idx[k] && LIBRARY_KINDS.includes(idx[k].kind))) delete all[k];
    if (visibility === DEFAULT_VISIBILITY) delete all[key]; else all[key] = visibility;
    writeJson(visibilityFile, all, { mode: 0o600 });
    return { ok: true, visibility };
  }
  /** Make the cover of every marked item that has none yet (or whose source changed), so that a list of the marked says each one's picture. */
  async function prepareCovers() {
    if (!covers) return;
    const marks = readJson(visibilityFile, {}) || {};
    // (an essay's favicon is fetched from the web: at most LINK_FETCHES_PER_CALL new ones a call, the rest on the next; a made or known-empty one costs nothing)
    let fetches = 0;
    for (const key of Object.keys(marks)) {
      if (marks[key] !== 'public') continue;
      if (identityKind(key) === 'clipping') {
        if (visibilityOf(key, marks) !== 'public' || !essayAddress(key)) continue;
        if (covers.needs(key)) { if (fetches >= LINK_FETCHES_PER_CALL) continue; fetches += 1; }
        await covers.cover(key);
      } else if (kindOk(pageOf(key))) await covers.cover(key);
    }
  }
  /** A marked item's cover: { id, type, bytes, b64 } | { code: 'unknown' } (not a book or paper, or NOT MARKED) | { code: 'none' } (it has no picture). */
  async function cover(key) {
    if (!(identityKind(key) === 'clipping' ? identityLive(key) && !!essayAddress(key) : kindOk(pageOf(key))) || visibilityOf(key) !== 'public') return { code: 'unknown' };
    const c = covers ? await covers.cover(key) : null;
    return c ? { id: c.id, type: c.type, bytes: c.bytes.length, b64: c.bytes.toString('base64') } : { code: 'none' };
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
    if (!slot || !sec || sec.synthetic) return { ok: false, code: 'no-such-section' };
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
      anchor.section = sec.chTitle || sec.title;
      anchor.chapter_no = sec.ch || sec.n;
      const sib = (page.threads || []).find(t => t && Number(t.chapter_no) === anchor.chapter_no && t.chapter_href);
      if (sib) anchor.chapter_href = sib.chapter_href;
      // (a copy cut short of the end of the book counts only the copies it has: the extension counts all of them, so claim nothing)
      if (!d.notice) {
        const occ = Anchor.occurrenceAt(d.raw, a.quote, gs);
        anchor.ordinal = occ.ordinal; anchor.occurrences = occ.occurrences;
      }
    }
    return { ok: true, url: page.url, anchor, text: rawOf(sec) };
  }

  /**
   * WHERE A PASSAGE THE OWNER POINTED AT SITS IN THIS BOOK'S TEXT (place-passage.mjs: exact, folded, or most of its words with one gap), and the
   * anchor the extension would have cut for it there (bind). `chapter` (free text, "7" or part of a chapter's title) only chooses between repeats of the
   * passage: the whole book is always searched. → { placed: true, method, say, anchor, url, section } | { placed: false, say }. A document with no saved text
   * places nothing. The quote kept is the TEXT's own words at that place, so the extension finds it again by its own `locate`.
   */
  function placeQuote(key, passage, { chapter = '' } = {}) {
    const page = pageOf(key);
    if (!kindOk(page)) return { placed: false, say: 'that book is no longer in your library' };
    const d = docOf(key);
    if (!store.hasSnapshot(key) || !textSections(d).length) return { placed: false, say: 'this book has no saved text' };
    const want = Anchor.normalize(chapter || '').toLowerCase();
    const named = !want ? [] : textSections(d).filter(sec => {
      const t = Anchor.normalize(sec.chTitle || sec.title).toLowerCase();
      return /^\d+$/.test(want) ? new RegExp(`^(chapter |ch )?${want}(?!\\d)`).test(t) : t.includes(want);
    });
    // the chapter named only CHOOSES between places the passage is found at: the whole book is searched first (place-passage.mjs)
    const r = placePassage(d.raw, passage, { within: named.map(sec => d.at.find(a => a.n === sec.n)).filter(Boolean) });
    if (!r.ok) return { placed: false, say: placeSay(r) };
    const slot = d.at.find(a => r.start >= a.start && r.start < a.end) || null;
    const sec = slot ? d.sections.find(x => x.n === slot.n) : null;
    if (!slot || !sec || sec.synthetic) return { placed: false, say: 'its place is not in a section of the text, so it was kept without a place' };
    // (a run that crosses into the next section is cut at the end of this one; a long one at the quote limit)
    const end = Math.min(r.end, slot.end), quote = d.raw.slice(r.start, end).slice(0, LIBRARY_LIMITS.quoteChars);
    const b = bind(key, { section: sec.n, quote, start: r.start - slot.start });
    if (!b.ok) return { placed: false, say: 'its words could not be anchored in the text, so it was kept without a place' };
    return { placed: true, method: r.method, say: `${placeSay(r)}${r.chose === 'chapter' ? ' (it occurs more than once: the chapter you named decided which)' : ''}`, anchor: b.anchor, url: b.url, section: sec.title, quote, ...(r.words ? { words: r.words } : {}) };
  }
  /** The keys now put away, read once (for a list that leaves them out). */
  const putAwayKeys = () => { const all = readJson(shelvesFile, {}) || {}; return new Set(Object.keys(all).filter(k => shelfOf(k, all) === PUT_AWAY)); };
  return { putAwayKeys, has: key => kindOk(pageOf(key)), known: key => (identityKind(key) === 'clipping' ? identityLive(key) : kindOk(pageOf(key))), list, doc, section, clipThreads, figure, getPlace, setPlace, bookmark, bookmarksOf, dropBookmarks, setShelf, shelfOf, setVisibility, visibilityOf, cover, prepareCovers, bind, placeQuote, docOf };
}
