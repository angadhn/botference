// place-passage.mjs — where a passage READ OFF A PRINTED PAGE sits in a book's saved text.
//
// The comments of the Library are anchored by the extension's own `Anchor` (a quote with its context, found again by `locate`). A passage read
// from a photograph is not a selection in that text: the reader may have lost a hyphen's line break, folded a ligature, straightened a quote, or
// misread a letter. So the passage is looked for in THREE steps, in this order, and the step that found it is SAID (`method`):
//
//   exact   the extension's own whole-text search (Anchor.findSpans: whitespace, curly quotes and dashes already alike).
//   folded  the same words with everything but letters and digits set aside, accents and ligatures folded (a line-break hyphen, a straight or
//           curly quote, "ﬁ" and "fi", an en dash, a stray space all disappear on both sides).
//   run     the passage had a small reading error: the LONGEST run of its own words that is found, once, in the text (at least RUN_MIN_WORDS words
//           and RUN_MIN_CHARS letters, the shortest that is reliable). What is placed is that run, and the result says how many of the passage's
//           words it covers.
//
// Nothing is found by guessing: a passage with no such run is `not-found`, and a run that occurs more than once is `ambiguous` (it names no place).
// Pure: text in, offsets into the SAME text out (the offsets are those of the raw text, so painting cuts the original words).
import { createRequire } from 'node:module';
const Anchor = createRequire(import.meta.url)('./extension/anchor.js');

/** How the passage was found, one named list; the result says which. */
export const PLACE_METHODS = Object.freeze(['exact', 'folded', 'run']);
export const RUN_MIN_WORDS = 4;
export const RUN_MIN_CHARS = 24;
export const FOLDED_MIN_CHARS = 12;
const WORDS_MAX = 80;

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

const spanOf = (raw, view, at, len) => ({ start: view.map[at], end: view.map[at + len - 1] + 1 });

/**
 * → { ok: true, method, start, end, words?: { used, of } } | { ok: false, why: 'not-found' | 'ambiguous' | 'empty' }.
 * `raw` is the whole text; `start`/`end` are offsets into it (end exclusive).
 */
export function placePassage(raw, passage) {
  const text = String(raw == null ? '' : raw), want = String(passage == null ? '' : passage);
  if (!Anchor.normalize(want) || !foldOf(want)) return { ok: false, why: 'empty' };
  const exact = Anchor.findSpans(text, want, 2);
  if (exact.length) return { ok: true, method: 'exact', start: exact[0].start, end: exact[0].end, ...(exact.length > 1 ? { repeats: true } : {}) };
  const view = viewOf(text);
  const whole = foldOf(want);
  if (whole.length >= FOLDED_MIN_CHARS) {
    const at = view.fold.indexOf(whole);
    if (at >= 0) { const sp = spanOf(text, view, at, whole.length); return { ok: true, method: 'folded', ...sp, ...(view.fold.indexOf(whole, at + 1) >= 0 ? { repeats: true } : {}) }; }
  }
  // the longest run of the passage's own words that the text holds, once
  const words = want.split(/\s+/).map(foldOf).filter(Boolean).slice(0, WORDS_MAX);
  let ambiguous = false;
  for (let len = words.length - 1; len >= RUN_MIN_WORDS; len--) {
    for (let i = 0; i + len <= words.length; i++) {
      const cand = words.slice(i, i + len).join('');
      if (cand.length < RUN_MIN_CHARS) continue;
      const at = view.fold.indexOf(cand);
      if (at < 0) continue;
      if (view.fold.indexOf(cand, at + 1) >= 0) { ambiguous = true; continue; }
      return { ok: true, method: 'run', ...spanOf(text, view, at, cand.length), words: { used: len, of: words.length } };
    }
  }
  return { ok: false, why: ambiguous ? 'ambiguous' : 'not-found' };
}

/** One plain sentence for what the placing did (the check of the save says it to the owner). */
export function placeSay(r) {
  if (!r || !r.ok) return r && r.why === 'ambiguous' ? 'its words occur more than once in the text, so it was kept without a place' : 'its words are not in the saved text, so it was kept without a place';
  if (r.method === 'exact') return 'found in the text as written';
  if (r.method === 'folded') return 'found in the text, ignoring line-break hyphens, ligatures and quote marks';
  return `placed by the longest reliable run of its words (${r.words.used} of ${r.words.of})`;
}
