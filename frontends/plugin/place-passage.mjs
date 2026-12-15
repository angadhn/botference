// place-passage.mjs — where a passage READ OFF A PRINTED PAGE sits in a book's saved text.
//
// The comments of the Library are anchored by the extension's own `Anchor` (a quote with its context, found again by `locate`). A passage read
// from a photograph is not a selection in that text: the reader may have lost a hyphen's line break, folded a ligature, straightened a quote, or
// misread a letter. So the passage is looked for in THREE steps, in this order, and the step that found it is SAID (`method`). Each step searches the
// WHOLE book, and the first step that finds anything decides:
//
//   exact   the extension's own whole-text search (Anchor.findSpans: whitespace, curly quotes and dashes already alike).
//   folded  the same words with everything but letters and digits set aside, accents and ligatures folded (a line-break hyphen, a straight or
//           curly quote, "ﬁ" and "fi", an en dash, a stray space all disappear on both sides).
//   run     the passage had a small reading error: most of its words (at least RUN_MIN_SHARE of them, and never fewer than RUN_MIN_WORDS words and
//           RUN_MIN_CHARS letters) are found together, with the words that are not found at ONE spot (the start, the end, or one stretch between
//           two found pieces). What is placed is that stretch of the book's own words, and the result says how many of the passage's words it holds.
//
// A match must begin and end at a word boundary of the text (not inside a longer word), and a folded or run match may not run across the end of a
// sentence that the passage itself does not contain (folding takes the full stop away, so it would join two sentences). Where the passage is found
// more than once the answer is `ambiguous`, unless `within` (the chapters the owner named, as ranges of the text) leaves exactly one of them:
// the chapter only CHOOSES between repeats, it never makes a weaker match acceptable. Wrong is worse than unplaced.
// Pure: text in, offsets into the SAME text out (the offsets are those of the raw text, so painting cuts the original words).
import { createRequire } from 'node:module';
const Anchor = createRequire(import.meta.url)('./extension/anchor.js');

/** How the passage was found, one named list; the result says which. */
export const PLACE_METHODS = Object.freeze(['exact', 'folded', 'run']);
export const RUN_MIN_WORDS = 4;
export const RUN_MIN_CHARS = 24;
export const RUN_MIN_SHARE = 0.75;
export const FOLDED_MIN_CHARS = 12;
const WORDS_MAX = 80;
const FOUND_MAX = 50;
const WORD_CH = /[\p{L}\p{N}\p{M}]/u;

// Letters and digits only, lower case, accents and ligatures folded (NFKD splits ﬁ into fi and é into e + a combining mark, which is dropped).
// map[i] = the offset in `raw` of the character folded view char i came from.
function foldIndex(raw) {
  const out = [], map = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c.charCodeAt(0) < 128) {
      if (/[A-Za-z0-9]/.test(c)) { out.push(c.toLowerCase()); map.push(i); }
      continue;
    }
    for (const d of c.normalize('NFKD').toLowerCase()) if (/[\p{L}\p{N}]/u.test(d) && !/\p{M}/u.test(d)) { out.push(d); map.push(i); }
  }
  return { fold: out.join(''), map };
}
const foldOf = s => foldIndex(String(s == null ? '' : s)).fold;

/** A text's folded view, kept for the last text asked about (a book is large; the same text is asked about once per passage). */
let held = null;
const viewOf = raw => { if (held && held.raw === raw) return held.view; const view = foldIndex(raw); held = { raw, view }; return view; };

const lastChar = s => { const a = Array.from(s.slice(-2)); return a.length ? a[a.length - 1] : ''; };
const firstChar = s => { const a = Array.from(s.slice(0, 2)); return a.length ? a[0] : ''; };
/** A match is not inside a longer word: where its first (last) character is a letter, the one before (after) it is not. */
function atBoundaries(raw, start, end) {
  const a = firstChar(raw.slice(start, start + 2)), b = lastChar(raw.slice(Math.max(0, end - 2), end));
  if (WORD_CH.test(a) && WORD_CH.test(lastChar(raw.slice(Math.max(0, start - 2), start)))) return false;
  if (WORD_CH.test(b) && WORD_CH.test(firstChar(raw.slice(end, end + 2)))) return false;
  return true;
}
const SENTENCE_END = /[.!?\u2026][)"'\u201d\u2019\u00bb\]]*\s+(?=\S)/g;
const sentenceEnds = s => (String(s).match(SENTENCE_END) || []).length;
/** The text's own words, between two found places, run across a full stop the passage does not have. */
const crossesSentence = (rawSlice, passage) => sentenceEnds(rawSlice) > sentenceEnds(passage);

const spanOf = (view, at, len) => ({ start: view.map[at], end: view.map[at + len - 1] + 1 });
const within = (sp, ranges) => ranges.some(w => sp.start >= w.start && sp.start < w.end);

/** One place from the matches there are: the only one; or, where there are several, the only one in the named chapters; else none (ambiguous). */
function pick(list, ranges) {
  if (list.length === 1) return { sp: list[0] };
  if (ranges.length) { const inside = list.filter(sp => within(sp, ranges)); if (inside.length === 1) return { sp: inside[0], chose: 'chapter' }; }
  return null;
}

/**
 * → { ok: true, method, start, end, chose?: 'chapter', words?: { used, of } } | { ok: false, why: 'not-found' | 'ambiguous' | 'empty' }.
 * `raw` is the whole text; `start`/`end` are offsets into it (end exclusive). `opts.within`: [{ start, end }] the chapters the owner named (to choose between repeats only).
 */
export function placePassage(raw, passage, opts = {}) {
  const text = String(raw == null ? '' : raw), want = String(passage == null ? '' : passage);
  const ranges = Array.isArray(opts.within) ? opts.within : [];
  if (!Anchor.normalize(want) || !foldOf(want)) return { ok: false, why: 'empty' };
  const done = (list, method, extra = {}) => { const p = pick(list, ranges); return p ? { ok: true, method, start: p.sp.start, end: p.sp.end, ...(p.chose ? { chose: p.chose } : {}), ...extra } : { ok: false, why: 'ambiguous' }; };
  const exact = Anchor.findSpans(text, want, FOUND_MAX).filter(sp => atBoundaries(text, sp.start, sp.end));
  if (exact.length) return done(exact, 'exact');
  const view = viewOf(text);
  const whole = foldOf(want);
  const clean = sp => atBoundaries(text, sp.start, sp.end) && !crossesSentence(text.slice(sp.start, sp.end), want);
  if (whole.length >= FOLDED_MIN_CHARS) {
    const found = [];
    for (let at = view.fold.indexOf(whole); at >= 0 && found.length < FOUND_MAX; at = view.fold.indexOf(whole, at + 1)) { const sp = spanOf(view, at, whole.length); if (clean(sp)) found.push(sp); }
    if (found.length) return done(found, 'folded');
  }
  return placeRun(text, want, view, ranges, done, clean);
}

// Most of the passage's words, the missing ones at one spot: a PREFIX of its words and a SUFFIX of them found in the text (either may be empty), the words
// between them being the ones that were not found (a misread, or a word the photograph lost). The best coverage that is found anywhere decides.
function placeRun(text, want, view, ranges, done, clean) {
  const words = want.split(/\s+/).map(foldOf).filter(Boolean).slice(0, WORDS_MAX);
  const n = words.length, need = Math.ceil(n * RUN_MIN_SHARE);
  if (n < RUN_MIN_WORDS + 1 || need < RUN_MIN_WORDS) return { ok: false, why: 'not-found' };
  const joined = (a, b) => words.slice(a, b).join('');
  let maxP = 0, maxS = 0;
  for (let i = 1; i < n; i++) { if (view.fold.indexOf(joined(0, i)) < 0) break; maxP = i; }
  for (let s = 1; s < n; s++) { if (view.fold.indexOf(joined(n - s, n)) < 0) break; maxS = s; }
  if (maxP + maxS < need) return { ok: false, why: 'not-found' };
  const occurrences = (needle, from = 0, cap = 200) => { const out = []; for (let at = view.fold.indexOf(needle, from); at >= 0 && out.length < cap; at = view.fold.indexOf(needle, at + 1)) out.push(at); return out; };
  const gapWords = (a, b) => (text.slice(a, b).match(/[\p{L}\p{N}]+/gu) || []).length;
  let ambiguous = false;
  for (let cover = n - 1; cover >= need; cover--) {
    const m = n - cover, found = [];
    for (let i = Math.max(0, cover - maxS); i <= Math.min(maxP, cover); i++) {
      const s = cover - i, pre = joined(0, i), suf = joined(n - s, n);
      if (pre.length + suf.length < RUN_MIN_CHARS || cover < RUN_MIN_WORDS) continue;
      const add = sp => { if (clean(sp) && !found.some(f => f.start === sp.start)) found.push(sp); };
      if (!i) { for (const at of occurrences(suf)) add(spanOf(view, at, suf.length)); continue; }
      if (!s) { for (const at of occurrences(pre)) add(spanOf(view, at, pre.length)); continue; }
      for (const at of occurrences(pre)) {
        const pEnd = at + pre.length, win = view.fold.slice(pEnd, pEnd + (m + 3) * 40), k = win.indexOf(suf);
        if (k < 0) continue;
        const a = spanOf(view, at, pre.length), b = spanOf(view, pEnd + k, suf.length);
        if (!atBoundaries(text, a.start, a.end) || !atBoundaries(text, b.start, b.end)) continue;
        if (gapWords(a.end, b.start) > m + 2) continue;
        add({ start: a.start, end: b.end });
      }
    }
    if (!found.length) continue;
    const r = done(found, 'run', { words: { used: cover, of: n } });
    if (r.ok) return r;
    ambiguous = true; break;
  }
  return { ok: false, why: ambiguous ? 'ambiguous' : 'not-found' };
}

/** One plain sentence for what the placing did (the check of the save says it to the owner). */
export function placeSay(r) {
  if (!r || !r.ok) return r && r.why === 'ambiguous' ? 'its words occur more than once in the text, so it was kept without a place' : 'its words are not in the saved text, so it was kept without a place';
  if (r.method === 'exact') return 'found in the text as written';
  if (r.method === 'folded') return 'found in the text, ignoring line-break hyphens, ligatures and quote marks';
  return `placed on ${r.words.used} of ${r.words.of} words of the passage: the rest could not be matched, so check it against the page`;
}
