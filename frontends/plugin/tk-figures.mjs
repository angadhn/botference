// tk-figures.mjs — WHAT A DRAFT'S AGENT MAY WRITE (capability sets `web+figures`, `web+notes+figures`; tk-read.mjs TK_CAPS), and the
// checks that make it true. Asked for ONLY by `botference fill-gap` when its caller names the folders (never a drawer, reading-room,
// hub-link or Discuss gap: tkCapsFor refuses it there).
//
// THE LAYOUT IS THE BLOG'S OWN (one essay is a hub; its code, plots and pictures sit on its periphery, each under the folder named for
// the essay):
//   _code/<name>/          the source that makes a figure
//   assets/plots/<name>/   the figure itself: a self-contained interactive page
//   assets/imgs/<name>/    pictures
// The caller names those three folders (absolute paths in ITS checkout, the same <name> under each of the three trees). The agent may
// create and edit files in exactly those three folders, flat (no sub-folders), each kind of folder with its own extensions, and may
// READ the three trees (public site files: how the other figures here are made). Unless tk-exec.mjs approves a run it has no shell: it
// runs nothing, so a script it writes is source, not executed (an agent's program cannot be confined from the network and the home folder
// inside the one OS wrapper a run is held in, and a wrapper cannot nest in another on macOS: hence the owner's approval, tk-exec.mjs).
//
// WHAT IS ENFORCED HERE, IN CODE, and not by the prompt: the extensions, the size of a file, the number of files, flat names, a path
// that resolves inside its folder (no `..`, no link out), and the content of what is a page or a picture (html and svg: no remote
// address, no script that reaches out, no form, no navigation). `scanFigures` is run by the caller after the agent returns and removes
// (or restores) anything outside these limits.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// THE THREE KINDS of folder, one named list; `tree` is where each sits in the blog, `exts` what may be written there.
export const FIGURE_KINDS = Object.freeze(['code', 'plots', 'imgs']);
export const FIGURE_TREES = Object.freeze({ code: '_code', plots: 'assets/plots', imgs: 'assets/imgs' });
export const FIGURE_EXTS = Object.freeze({
  code: Object.freeze(['.py', '.js', '.json', '.csv', '.ipynb']),
  plots: Object.freeze(['.html', '.json', '.csv']),
  imgs: Object.freeze(['.svg', '.png', '.jpg', '.webp']),
});
// What only a RUN can make (tk-exec.mjs approved-run): a bitmap and a notebook are not text an agent types. A run without code
// execution is granted the text extensions only (checkGrant), so its write rules never name these; the checks after a run accept them
// in every run, for what is kept is judged by what it is (magic bytes of a picture, valid JSON of a notebook), not by who made it.
export const FIGURE_RUN_EXTS = Object.freeze(['.png', '.jpg', '.webp', '.ipynb']);
export const FIGURE_LIMITS = Object.freeze({ fileBytes: 256 * 1024, files: 8, nameChars: 80,
  imageBytes: 2 * 1024 * 1024,        // a bitmap
  notebookBytes: 1024 * 1024,         // a notebook (its outputs included)
  bundledPageBytes: 6 * 1024 * 1024,  // a page that carries a TRUSTED plotly bundle (TRUSTED_BUNDLES), the bundle (about 4.8 MB) included
});
// THE ONE SCRIPT A PAGE MAY CARRY THAT THE CONTENT RULES WOULD REFUSE: plotly.js, inlined by `write_html(include_plotlyjs=True)` the way
// the site's own published plots are (no remote address: the page loads nothing). Its code legitimately names fetch, XMLHttpRequest,
// location and storage, so it is recognised by its exact text, never by its header: sha256 of the whole <script> body, one per version
// the site has published or the plots environment ships. Everything else in the page is judged by the ordinary rules; a bundle whose
// text is not on this list is judged as any script is (and refused). To trust a new version: add its hash here AND in the blog's
// _plugins/blygger_figures.rb (the two checks are independent), after reading the release.
export const TRUSTED_BUNDLES = Object.freeze([
  Object.freeze({ version: '2.9.0', sha256: '2afd3719c190925c3bf6101af591bfde906e05461f524f669338e1a8998a0a6f' }),
  Object.freeze({ version: '3.0.1', sha256: 'a32e817bb121e9e89016ce4cee85ee3f1c66f6a6c95c4b53a5f488f77756d7a4' }),
  Object.freeze({ version: '4.1.1', sha256: '3b6e15d45dbb7fca5bd2094291e961ddc5472cd887009e6009a56dab668d721f' }),
]);
const BUNDLE_RE = /(<script[^>]*>)(\/\*\*\s*\n\*\s*plotly\.js v[0-9.]+[\s\S]*?)(<\/script>)/g;
/** → { rest, bundles } : the page without its trusted plotly bundle bodies (each replaced by nothing), and the versions found. */
export function splitBundles(text) {
  const bundles = [];
  const rest = String(text).replace(BUNDLE_RE, (all, open, body, close) => {
    const h = crypto.createHash('sha256').update(body).digest('hex');
    const t = TRUSTED_BUNDLES.find(b => b.sha256 === h);
    if (!t) return all;
    bundles.push(t.version);
    return `${open}${close}`;
  });
  return { rest, bundles };
}
/**
 * THE ONE TEST of whether an instruction asks for a figure: → the word that matched (lower case), or '' when it does not. A passage is
 * given the figures capability (and code execution, which depends on it) only when this answers a word, for either agent on any CLI
 * version. Deliberately conservative: whole words only, case ignored, from FIGURE_WORDS (stems with their endings: plot, plotted, plotting;
 * draw, drawn; illustrate, illustration; ...), less FIGURE_NOT (the common phrasings that are not a figure: "figure out", "draw on").
 * A line that only asks for a link or for text never matches, and a miss costs the owner one reworded instruction.
 */
export const FIGURE_WORDS = Object.freeze(['plot(?:s|ted|ting)?', 'figures?', 'charts?', 'charting', 'graph(?:s|ed|ing)?', 'diagrams?', 'draw(?:s|n|ing)?',
  'sketch(?:es|ed|ing)?', 'illustrat(?:e|es|ed|ing|ion|ions)', 'visuali[sz](?:e|es|ed|ing|ation)', 'histograms?', 'heatmaps?', 'scatter']);
// (what follows the word, for the phrasings that are not a figure)
export const FIGURE_NOT = Object.freeze({ figures: /^\s+out\b/i, draw: /^\s+(?:on|from)\b/i });
const WORD = '(?<![\\p{L}\\p{N}_])';
const FIGURE_WORD_RE = new RegExp(`${WORD}(?:${FIGURE_WORDS.join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
export function asksForFigure(instruction) {
  const text = String(instruction == null ? '' : instruction);
  for (const m of text.matchAll(FIGURE_WORD_RE)) {
    const word = m[0].toLowerCase();
    const after = text.slice(m.index + m[0].length);
    const not = word.startsWith('figure') ? FIGURE_NOT.figures : word.startsWith('draw') ? FIGURE_NOT.draw : null;
    if (!not || !not.test(after)) return word;
  }
  return '';
}
/** What the owner is told when the instruction reads as asking for a figure and Codex cannot make figures on this install (word: asksForFigure's answer). */
export const figureRefusalSay = word => `This reads as asking for a figure (“${word}”), and Codex cannot make figures on this install. Reword it, or ask Claude.`;
export const FIGURE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_PATH = /^\/[A-Za-z0-9 ._@+,()'&~/-]+$/;
const real = p => { try { return fs.realpathSync.native(p); } catch { return ''; } };

/**
 * The request's grant, checked: `raw` = { name, dirs: { code, plots, imgs } } (absolute paths). → { ok: true, grant } | { ok: false, error }.
 * grant = { name, base, dirs: [{ kind, dir (real path), exts }], trees: [real path of each of the three trees] }. The folders are made
 * when absent; each must then really be where its tree says (a tree that is a link elsewhere is refused).
 */
export function checkGrant(raw, { run = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'figures must be { name, dirs }' };
  const { name, dirs } = raw;
  if (typeof name !== 'string' || !FIGURE_NAME_RE.test(name)) return { ok: false, error: 'figures.name is not a folder name' };
  if (!dirs || typeof dirs !== 'object') return { ok: false, error: 'figures.dirs must name the three folders' };
  const out = [];
  let base = '';
  for (const kind of FIGURE_KINDS) {
    const d = dirs[kind];
    const tail = `/${FIGURE_TREES[kind]}/${name}`;
    if (typeof d !== 'string' || !path.isAbsolute(d) || !SAFE_PATH.test(d) || !d.endsWith(tail) || d.split('/').includes('..')) {
      return { ok: false, error: `figures.dirs.${kind} must be an absolute path ending ${tail}` };
    }
    const b = d.slice(0, d.length - tail.length);
    if (base && b !== base) return { ok: false, error: 'the three folders must be in one checkout' };
    base = b;
    out.push({ kind, want: d });
  }
  const realBase = real(base);
  if (!realBase || !fs.statSync(realBase).isDirectory()) return { ok: false, error: 'figures: the checkout folder does not exist' };
  const made = [];
  for (const o of out) {
    try { fs.mkdirSync(o.want, { recursive: true }); } catch { return { ok: false, error: `figures: could not make ${o.kind} folder` }; }
    const r = real(o.want);
    if (r !== path.join(realBase, FIGURE_TREES[o.kind], name)) return { ok: false, error: `figures: the ${o.kind} folder is not where the checkout keeps it (a link?)` };
    made.push({ kind: o.kind, dir: r, exts: FIGURE_EXTS[o.kind].filter(e => run || !FIGURE_RUN_EXTS.includes(e)) });
  }
  return { ok: true, grant: { name, base: realBase, dirs: made, trees: FIGURE_KINDS.map(k => path.join(realBase, FIGURE_TREES[k])) } };
}

// ---- what a page or a picture may hold (the frame it is shown in is sandboxed, script only; this keeps the file itself honest) ----
// Refused: a remote address anywhere a browser would fetch (src, href, srcset, url(), @import, `//host`), a script that reaches out or
// moves the reader (fetch, XMLHttpRequest, WebSocket, EventSource, sendBeacon, import(), importScripts, window.open, top/parent
// navigation, location assignment, document.cookie, localStorage, form submission), <form>, <meta http-equiv>, <base>, <object>,
// <embed>, <iframe>, <link>, and in a picture any script, event attribute or foreignObject. Whitespace and case do not matter.
const PAGE_BAD = [
  [/<\s*(?:form|base|object|embed|iframe|frame|frameset|link|applet)\b/i, 'a tag that loads or submits something'],
  [/<\s*meta\b[^>]*http-equiv/i, 'a meta refresh'],
  [/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts)\b/, 'a network call'],
  [/\bimport\s*\(/, 'a dynamic import'],
  [/\b(?:window\s*\.\s*)?open\s*\(/, 'window.open'],
  [/\b(?:top|parent)\s*\.\s*(?:location|document)|\b(?:window\s*\.\s*)?location\s*(?:\.\s*(?:href|assign|replace)\s*)?(?:=(?!=)|\()/, 'navigation'],
  [/\bdocument\s*\.\s*cookie\b|\b(?:local|session)Storage\b|\bindexedDB\b/, 'storage'],
  [/javascript\s*:/i, 'a javascript: address'],
  [/\bimport\s+[^;\n]*\sfrom\s+["']/, 'a module import'],
];
const SVG_BAD = [
  [/<\s*(?:script|foreignObject|iframe|embed|object|style\b[^>]*@import)/i, 'script or embedded content'],
  [/\son[a-z]+\s*=/i, 'an event attribute'],
  [/javascript\s*:/i, 'a javascript: address'],
];
/** → '' when `text` may be kept as a file of `ext`, else one plain phrase saying why not. */
const MAGIC = { '.png': b => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.jpg': b => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  '.webp': b => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' };
export function contentProblem(ext, input) {
  // a picture: judged by its first bytes (a bitmap is not text); anything else: as text
  if (MAGIC[ext]) return MAGIC[ext](Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'latin1')) ? '' : `not really ${ext.slice(1)} data`;
  const text = String(input);
  if (ext === '.ipynb') { try { const j = JSON.parse(text); return j && typeof j === 'object' && Array.isArray(j.cells) ? '' : 'not a notebook'; } catch { return 'not a notebook'; } }
  // a page with a trusted plotly bundle: the bundle is set aside (above), the rest is judged by the ordinary rules
  const t = ext === '.html' ? splitBundles(text).rest : text;
  if (t.includes('\0')) return 'a binary file';
  if (ext === '.html' || ext === '.svg') {
    for (const [re, why] of ext === '.svg' ? SVG_BAD : PAGE_BAD) if (re.test(t)) return why;
    // (an address inside a string or a comment is harmless text; one in an attribute or url() is not. The XML namespace of an svg is no fetch.)
    const attr = [...t.matchAll(/\b(?:src|href|srcset|action|formaction|poster|data|xlink:href)\s*=\s*["']?\s*([^"'\s>]+)/gi)].map(m => m[1])
      .concat([...t.matchAll(/url\(\s*["']?([^"')]+)/gi)].map(m => m[1]), [...t.matchAll(/@import\s+["']?([^"';\s]+)/gi)].map(m => m[1]));
    for (const a of attr) if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(a) || /^(?:https?|ftp|wss?):/i.test(a)) return 'a remote address';
  }
  return '';
}

/** How large `file` (of `kind`, with this content) may be: its bytes, by what it is. */
export function sizeLimitFor(ext, buf) {
  if (FIGURE_RUN_EXTS.includes(ext) && ext !== '.ipynb') return FIGURE_LIMITS.imageBytes;
  if (ext === '.ipynb') return FIGURE_LIMITS.notebookBytes;
  if (ext === '.html' && buf.length > FIGURE_LIMITS.fileBytes) {
    if (splitBundles(buf.toString('utf8')).bundles.length) return FIGURE_LIMITS.bundledPageBytes;
  }
  return FIGURE_LIMITS.fileBytes;
}
/** `file` (a name) in a folder of `kind`: '' when fine, else why not. `bytes`: its size. */
export function nameProblem(kind, file) {
  if (!FILE_RE.test(file) || file.length > FIGURE_LIMITS.nameChars) return 'its name is not a plain file name';
  const ext = path.extname(file).toLowerCase();
  if (!FIGURE_EXTS[kind].includes(ext)) return `a ${kind} folder takes ${FIGURE_EXTS[kind].join(', ')} only`;
  return '';
}

const digest = buf => crypto.createHash('sha256').update(buf).digest('hex');
/** The contents of the grant's folders: path (relative to the checkout) → { buf } for plain files; anything else (a folder, a link) → { odd: true }. */
export function snapshotFigures(grant) {
  const out = new Map();
  for (const d of grant.dirs) {
    let names = [];
    try { names = fs.readdirSync(d.dir); } catch { names = []; }
    for (const n of names) {
      const full = path.join(d.dir, n);
      const rel = path.relative(grant.base, full);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      out.set(rel, st.isFile() ? { kind: d.kind, buf: fs.readFileSync(full) } : { kind: d.kind, odd: true });
    }
  }
  return out;
}

/**
 * AFTER THE AGENT RETURNS: compare the folders with `before` (a snapshotFigures), keep what is within the limits and take back the
 * rest: a new file outside them is deleted, an old file the agent damaged is restored to what it was. At most FIGURE_LIMITS.files
 * files may be created or changed (in path order; the rest are taken back). → { kept: [{ path, change: 'created'|'changed', bytes }],
 * removed: [{ path, why }] }.
 */
export function scanFigures(grant, before) {
  const after = snapshotFigures(grant);
  const kept = [];
  const removed = [];
  const undo = (rel, why) => {
    const full = path.join(grant.base, rel);
    const old = before.get(rel);
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* gone */ }
    if (old && !old.odd) { try { fs.writeFileSync(full, old.buf); } catch { /* the folder is gone */ } }
    removed.push({ path: rel, why });
  };
  for (const rel of [...after.keys()].sort()) {
    const now = after.get(rel);
    const old = before.get(rel);
    if (old && !old.odd && !now.odd && digest(old.buf) === digest(now.buf)) continue;   // not touched
    const file = path.basename(rel);
    let why = '';
    if (now.odd) why = 'not a plain file';
    else if (nameProblem(now.kind, file)) why = nameProblem(now.kind, file);
    else if (now.buf.length > sizeLimitFor(path.extname(file).toLowerCase(), now.buf)) why = `larger than ${sizeLimitFor(path.extname(file).toLowerCase(), now.buf)} bytes`;
    else if (kept.length >= FIGURE_LIMITS.files) why = `more than ${FIGURE_LIMITS.files} files`;
    else why = contentProblem(path.extname(file).toLowerCase(), now.buf);
    if (why) { undo(rel, why); continue; }
    kept.push({ path: rel, change: old ? 'changed' : 'created', bytes: now.buf.length });
  }
  // (a file that was there and is gone: the agent deleted it; put it back: nothing here is ever deleted by an agent)
  for (const [rel, old] of before) if (!after.has(rel) && !old.odd) { try { fs.writeFileSync(path.join(grant.base, rel), old.buf); } catch { /* */ } removed.push({ path: rel, why: 'deleted by the agent; restored' }); }
  return { kept, removed };
}

// ---- THE ESSAY'S FOLDER NAME for a message that has no note yet (Discuss, the Hub) -----------------------------------------------------
// ONE function. The name is made once, from the page's title (or a plain word), kept on the page's record for that conversation, and
// REUSED by every later plot in it; the note that "Publish as blyg" writes carries the figures' addresses as the agent wrote them (and
// lists the files in its front matter), so nothing is renamed and the address in the passage stays right. A new name never takes a
// folder that already holds files in any of the three trees (`taken(name)`): a number is added.
const plainSlug = t => String(t == null ? '' : t).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
export function essayNameFor({ stored = '', title = '', taken = () => false } = {}) {
  if (typeof stored === 'string' && FIGURE_NAME_RE.test(stored)) return stored;
  const base = plainSlug(title) || 'figures';
  for (let i = 1; i < 1000; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    if (FIGURE_NAME_RE.test(name) && !taken(name)) return name;
  }
  return `${base}-${Date.now().toString(36)}`;
}
/** The three folders of `name` in the site checkout at `root`: { code, plots, imgs } (absolute; checkGrant makes them). */
export const figureDirs = (root, name) => Object.fromEntries(FIGURE_KINDS.map(k => [k, path.join(root, FIGURE_TREES[k], name)]));
/** Does any of the three folders of `name` under `root` hold something? (a new name never takes it) */
export function figureNameTaken(root, name) {
  return FIGURE_KINDS.some(k => { try { return fs.readdirSync(path.join(root, FIGURE_TREES[k], name)).length > 0; } catch { return false; } });
}

/** A figure path as a note records it (`blyg_figures`): one of the three trees, the essay's folder, a plain file name. */
export const FIGURE_PATH_RE = new RegExp(`^(?:${FIGURE_KINDS.map(k => FIGURE_TREES[k].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})/[A-Za-z0-9][A-Za-z0-9._-]{0,63}/[A-Za-z0-9][A-Za-z0-9._-]*$`);
