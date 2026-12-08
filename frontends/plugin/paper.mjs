// paper.mjs — what the companion works out about a saved PDF, from words alone.
//
// Three questions, each answered by ONE function and stored on the record:
//
//   classifyTextLayer  is this a real-text PDF or a scan?   → TEXT_LAYERS
//   arxivIdOf          which arXiv paper is it, if one?      → {id, version, how}
//   doiOf              does it state a DOI?                  → '10.…'
//
// No network and no files here: the callers read the snapshot, this judges it.

// ---- text or scan --------------------------------------------------------
// The text layer of a PDF is whatever PDF.js could pull out of it page by page;
// a scan has none (an image of words) and a half-scanned one has some pages
// with and some without. The class is read from how many pages carry any words
// of their own, never guessed from one page.
export const TEXT_LAYERS = Object.freeze(['text', 'scanned', 'mixed']);
// a page with fewer characters than this (spaces not counted) has no text of
// its own: a page number or a stray stamp is not a text layer
export const TEXT_PAGE_MIN_CHARS = 40;
// this share of the pages or more has text → a real-text PDF; this share or
// less → a scan; between → mixed
export const TEXT_SHARE_TEXT = 0.8;
export const TEXT_SHARE_SCANNED = 0.1;

/** `chars` is the character count of every page, in order (0 for a page with no text). → one of TEXT_LAYERS, or '' when there is nothing to judge. */
export function classifyTextLayer(chars) {
  const list = Array.isArray(chars) ? chars.map(n => Math.max(0, Number(n) || 0)) : [];
  if (!list.length) return '';
  const withText = list.filter(n => n >= TEXT_PAGE_MIN_CHARS).length;
  const share = withText / list.length;
  if (share >= TEXT_SHARE_TEXT) return 'text';
  if (share <= TEXT_SHARE_SCANNED) return 'scanned';
  return 'mixed';
}

/**
 * The per-page character counts out of a PDF snapshot (one <section> per page,
 * headed "Page N"), padded with zeros up to `pageCount` — a page with no words
 * is not in the snapshot at all. Without a count, the highest page named is it.
 */
export function pageCharsOfSnapshot(html, pageCount = 0) {
  const byPage = new Map();
  const re = /<section\b[^>]*>([\s\S]*?)<\/section>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const head = /<h2[^>]*>\s*Page\s+(\d+)/i.exec(m[1]);
    if (!head) continue;
    const body = m[1].replace(/<h2[^>]*>[\s\S]*?<\/h2>/i, '').replace(/<[^>]*>/g, ' ')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, '');
    byPage.set(Number(head[1]), body.length);
  }
  const top = Math.max(Math.floor(Number(pageCount) || 0), ...byPage.keys(), 0);
  return Array.from({ length: top }, (_, i) => byPage.get(i + 1) || 0);
}

// ---- arXiv identifiers ---------------------------------------------------
// New style: YYMM.NNNN (2007–2014, four digits) or YYMM.NNNNN (2015 on), with
// an optional vN. Old style: archive[.XX]/YYMMNNN, e.g. hep-th/9901001.
const NEW_ID = String.raw`(\d{2})(\d{2})\.(\d{4,5})`;
const OLD_ID = String.raw`([a-z]+(?:-[a-z]+)*(?:\.[A-Z]{2})?)\/(\d{2})(\d{2})(\d{3})`;
const VERSION = String.raw`(?:v(\d{1,3}))?`;
const NEW_WHOLE = new RegExp(`^${NEW_ID}${VERSION}$`);
const OLD_WHOLE = new RegExp(`^${OLD_ID}${VERSION}$`, 'i');
// the stamp arXiv prints down the side of page 1: "arXiv:1706.03762v7 [cs.CL] …"
const STAMP = new RegExp(String.raw`arXiv:\s*(?:${NEW_ID}|${OLD_ID})${VERSION}`, 'i');

// a month that exists, in a year the archive existed (new style began 0704;
// the digits after the dot are four up to 1412 and five from 1501)
function newIdOk(yy, mm, num) {
  const y = Number(yy), m = Number(mm);
  if (m < 1 || m > 12) return false;
  if (y < 7) return false;                 // 0704 is the first new-style month
  if (y === 7 && m < 4) return false;
  const fiveDigits = y >= 15;
  return num.length === (fiveDigits ? 5 : 4);
}
function oldIdOk(yy, mm) {
  const y = Number(yy), m = Number(mm);
  return m >= 1 && m <= 12 && (y >= 91 || y <= 7);
}
// the archive's name is lower case; a subject class after a dot keeps its capitals (math.GT/0309136)
const archiveName = a => { const [h, ...r] = a.split('.'); return [h.toLowerCase(), ...r.map(x => x.toUpperCase())].join('.'); };

/** One whole string (a file name, a path segment) as an arXiv id: {id, version} or null. */
export function arxivIdFromName(name) {
  const s = String(name || '').trim().replace(/\.pdf$/i, '');
  let m = NEW_WHOLE.exec(s);
  if (m && newIdOk(m[1], m[2], m[3])) return { id: `${m[1]}${m[2]}.${m[3]}`, version: m[4] ? Number(m[4]) : 0 };
  m = OLD_WHOLE.exec(s);
  if (m && oldIdOk(m[2], m[3])) return { id: `${archiveName(m[1])}/${m[2]}${m[3]}${m[4]}`, version: m[5] ? Number(m[5]) : 0 };
  return null;
}

/** An arXiv web address (abs or pdf) as an id, or the name of the file it ends in; null when neither is one. */
export function arxivIdFromUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const path = decodeURIComponent(u.pathname || '').replace(/\/+$/, '');
  if (host === 'arxiv.org' || host.endsWith('.arxiv.org')) {
    const m = /^\/(?:abs|pdf)\/(.+)$/.exec(path);
    return m ? arxivIdFromName(m[1]) : null;
  }
  // any other host: only the last name of the path counts, as a local file's name does
  return arxivIdFromName(path.split('/').pop());
}

/** The stamp on a paper's first page, or in its metadata text: {id, version} or null. */
export function arxivIdFromStamp(text) {
  const m = STAMP.exec(String(text || ''));
  if (!m) return null;
  if (m[1] !== undefined) {
    return newIdOk(m[1], m[2], m[3]) ? { id: `${m[1]}${m[2]}.${m[3]}`, version: m[8] ? Number(m[8]) : 0 } : null;
  }
  return oldIdOk(m[5], m[6]) ? { id: `${archiveName(m[4])}/${m[5]}${m[6]}${m[7]}`, version: m[8] ? Number(m[8]) : 0 } : null;
}

/**
 * The one decision: which arXiv paper this record is, or null. Two kinds of
 * evidence, both of them the paper's own: the file's name (or an arxiv.org
 * address) and the stamp printed on page 1 / carried in the PDF's metadata.
 * When both speak they must name the SAME paper, or neither is trusted; when
 * only the stamp carries a version, the version comes from it. `how` says which
 * evidence decided: 'name', 'stamp' or 'both'.
 */
export function arxivIdOf({ fileName = '', url = '', firstPage = '', meta = '' } = {}) {
  const named = arxivIdFromName(fileName) || arxivIdFromUrl(url);
  const stamped = arxivIdFromStamp(firstPage) || arxivIdFromStamp(meta);
  if (named && stamped) {
    if (named.id !== stamped.id) return null;
    return { id: named.id, version: named.version || stamped.version, how: 'both' };
  }
  if (named) return { ...named, how: 'name' };
  if (stamped) return { ...stamped, how: 'stamp' };
  return null;
}

// ---- DOI ------------------------------------------------------------------
// "10." + a registrant of 4–9 digits + "/" + a suffix, stated on the first page
// or in the metadata. Trailing punctuation is not part of it, and a match with
// no letter or digit after the slash is not one.
const DOI = /\b10\.(\d{4,9})\/([^\s"<>{}|\\^`]+)/;
const DOI_LABELLED = /(?:doi|dx\.doi\.org|doi\.org)[\s:/]*10\.\d{4,9}\/[^\s"<>{}|\\^`]+/i;
export function doiOf(text) {
  const s = String(text || '');
  // only a DOI the document says is one (a label or a resolver address before it), so a stray "10.1234/…" in a table is not taken
  const lab = DOI_LABELLED.exec(s);
  if (!lab) return '';
  const m = DOI.exec(lab[0]);
  if (!m) return '';
  const doi = `10.${m[1]}/${m[2]}`.replace(/[.,;:)\]]+$/, '');
  return /^10\.\d{4,9}\/[A-Za-z0-9._;()\/:<>+-]*[A-Za-z0-9]$/.test(doi) && doi.length <= 200 ? doi : '';
}
