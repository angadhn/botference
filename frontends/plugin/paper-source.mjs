// paper-source.mjs — the author's own LaTeX for a saved arXiv paper.
//
// A PDF's text layer scrambles an equation; the source it was typeset from does
// not. When a saved paper can be tied to an arXiv id (paper.mjs arxivIdOf), the
// COMPANION asks arXiv for that exact version's e-print, once, and keeps the
// text-like files and the figures under snapshots/<key>-src/ with a manifest.
// Nothing in it is ever executed, compiled or served; it is a folder the agents
// read, beside the page's text and pictures, and it goes with the page.
//
// Four parts, each small:
//   unpackEprint   gzip / tar, refused unless every entry is plain and bounded
//   writeSource    the kept files and manifest.json, into the folder, atomically
//   fetchEprint    one guarded GET (netguard: arxiv.org only, https, no proxy)
//   createSourceQueue  one paper at a time, a gap between them, and the state
//                  list (store.SOURCE_STATES) moved only through
//                  store.setSourceState
//
// arXiv's own rules (https://arxiv.org/robots.txt, "Crawl-delay: 15", and
// "Disallow: /e-print" for automated agents; the terms for its APIs allow
// retrieving an e-print for one's own personal use): this is the owner's one
// request per paper for their own reading, never a crawl — one connection, a
// gap of SOURCE_GAP_MS between papers (twice the crawl delay), never a retry,
// and OFF unless the owner turns it on (SOURCE_POLICY below).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { guardedGet, FetchTrouble } from './netguard.mjs';
import * as store from './store.mjs';
import { arxivIdOf, classifyTextLayer, doiOf, pageCharsOfSnapshot } from './paper.mjs';

// ---- limits ---------------------------------------------------------------
export const ARXIV_HOSTS = Object.freeze(['arxiv.org', 'export.arxiv.org']);
export const SOURCE_DOWNLOAD_MAX = 25 * 1024 * 1024;     // what the request may read
export const SOURCE_UNPACKED_MAX = 120 * 1024 * 1024;    // what gunzip may produce
export const SOURCE_ENTRIES_MAX = 2000;                  // tar entries looked at
export const SOURCE_FILES_MAX = 400;                     // files kept
export const SOURCE_TEXT_FILE_MAX = 2 * 1024 * 1024;     // one .tex/.bib/…
export const SOURCE_FIGURE_FILE_MAX = 8 * 1024 * 1024;   // one figure
export const SOURCE_KEPT_MAX = 60 * 1024 * 1024;         // all kept files together
export const SOURCE_NAME_MAX = 200;
export const SOURCE_TEXT_EXTS = Object.freeze(['tex', 'bib', 'bbl', 'sty', 'cls', 'txt']);
export const SOURCE_FIGURE_EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'pdf', 'eps']);

// ---- politeness -----------------------------------------------------------
export const SOURCE_TIMEOUT_MS = 60 * 1000;
export const SOURCE_GAP_MS = 30 * 1000;                  // between two papers; arXiv asks 15 s
export const SOURCE_UA = 'botference-companion/1.0 (personal reading tool; one e-print request per paper)';
// An optional contact the owner may add to the User-Agent (arXiv likes to be
// able to write to whoever is asking); nothing personal is ever built in.
const userAgent = () => {
  const c = String(process.env.BOTFERENCE_ARXIV_CONTACT || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 100);
  return c ? `${SOURCE_UA} ${c}` : SOURCE_UA;
};

// Whether a saved paper's source is fetched on its own. 'off' is the default:
// arXiv's robots.txt disallows /e-print to automated agents, so the owner turns
// it on knowingly (BOTFERENCE_ARXIV_SOURCE=auto) or runs paper-cli.mjs fetch.
export const SOURCE_POLICY = Object.freeze(['off', 'auto']);
export const sourcePolicy = () => (process.env.BOTFERENCE_ARXIV_SOURCE === 'auto' ? 'auto' : 'off');

// ---- the address ----------------------------------------------------------
export function eprintUrl({ id, version = 0 }) {
  if (!/^(?:\d{4}\.\d{4,5}|[a-z]+(?:-[a-z]+)*(?:\.[A-Z]{2})?\/\d{7})$/.test(String(id))) throw new Error('not an arXiv id');
  return `https://arxiv.org/e-print/${id}${Number(version) > 0 ? `v${Number(version)}` : ''}`;
}

// ---- unpacking ------------------------------------------------------------
export class Unsafe extends Error {
  constructor(why) { super(why); this.kind = 'unsafe'; }
}
const cstr = b => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); };
function octal(b) {
  if (b[0] & 0x80) throw new Unsafe('a size in an unsupported form');
  const s = cstr(b).trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new Unsafe('a size that is not a number');
  return parseInt(s, 8);
}

/** A tar member's name as a safe relative path, or throws Unsafe. */
export function safeRelPath(name) {
  const s = String(name);
  if ([...s].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new Unsafe('a name with control characters');
  if (s.includes('\\')) throw new Unsafe('a name with a backslash');
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) throw new Unsafe('an absolute path');
  const parts = s.split('/').filter(p => p !== '' && p !== '.');
  if (parts.includes('..')) throw new Unsafe('a path that climbs out with ..');
  const rel = parts.join('/');
  if (rel.length > SOURCE_NAME_MAX) throw new Unsafe('a name that is too long');
  return rel;
}
const paxPath = data => {
  let i = 0;
  const b = data;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp < 0) break;
    const len = Number(b.subarray(i, sp).toString('latin1'));
    if (!(len > 0)) break;
    const rec = b.subarray(sp + 1, i + len - 1).toString('utf8');
    if (rec.startsWith('path=')) return rec.slice(5);
    i += len;
  }
  return '';
};

/** The members of a tar buffer: [{name, data}] for regular files. Throws Unsafe for a link, device, fifo, absolute or climbing path, or too many entries. */
export function tarMembers(buf) {
  const out = [];
  let off = 0;
  let longName = '';
  let seen = 0;
  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512);
    if (hdr.every(x => x === 0)) break;
    if (++seen > SOURCE_ENTRIES_MAX) throw new Unsafe('too many entries');
    const type = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
    const size = octal(hdr.subarray(124, 136));
    const start = off + 512;
    if (start + size > buf.length) throw new Unsafe('a truncated archive');
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === 'x') { longName = paxPath(data) || longName; continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = cstr(data); continue; }
    let name = cstr(hdr.subarray(0, 100));
    if (hdr.subarray(257, 262).toString('latin1') === 'ustar') {
      const prefix = cstr(hdr.subarray(345, 500));
      if (prefix) name = `${prefix}/${name}`;
    }
    if (longName) { name = longName; longName = ''; }
    if (type === '1' || type === '2') throw new Unsafe('a link');
    if (type === '3' || type === '4' || type === '6') throw new Unsafe('a device or a pipe');
    const rel = safeRelPath(name);               // refused even for a directory: a bad path is a bad archive
    if (type === '5') continue;
    if (type !== '0' && type !== '7') throw new Unsafe('an entry of a kind it does not know');
    if (rel) out.push({ name: rel, data });
  }
  return out;
}

const extOf = name => (/\.([A-Za-z0-9]+)$/.exec(name) || [])[1]?.toLowerCase() || '';
const NAME_OK = /^[A-Za-z0-9._+@=,~ -]+(?:\/[A-Za-z0-9._+@=,~ -]+)*$/;
const hasNul = b => b.includes(0);
// a figure file must be what its name says, by its first bytes
function figureOk(ext, b) {
  const head = b.subarray(0, 8);
  if (ext === 'png') return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  if (ext === 'jpg' || ext === 'jpeg') return head[0] === 0xff && head[1] === 0xd8;
  if (ext === 'gif') return head.subarray(0, 3).toString('latin1') === 'GIF';
  if (ext === 'pdf') return head.subarray(0, 4).toString('latin1') === '%PDF';
  if (ext === 'eps') return head.subarray(0, 2).toString('latin1') === '%!' || (head[0] === 0xc5 && head[1] === 0xd0);
  return false;
}

/**
 * What arXiv sent, as the files worth keeping.
 * → {ok:true, files:[{name, data}], main, skipped:{reason: n}}
 *   {ok:false, kind:'pdf-only'|'unsafe'|'unreadable', reason}
 * Nothing is written and nothing is run.
 */
export function unpackEprint(buf) {
  if (!buf || !buf.length) return { ok: false, kind: 'unreadable', reason: 'an empty answer' };
  if (buf.subarray(0, 4).toString('latin1') === '%PDF') return { ok: false, kind: 'pdf-only', reason: 'arXiv has the PDF only' };
  let raw = buf;
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try { raw = zlib.gunzipSync(buf, { maxOutputLength: SOURCE_UNPACKED_MAX }); }
    catch (e) { return { ok: false, kind: /larger|range|limit/i.test(String(e && e.message)) || (e && e.code === 'ERR_BUFFER_TOO_LARGE') ? 'unsafe' : 'unreadable', reason: 'the archive would not unpack within its limits' }; }
  }
  const skipped = {};
  const skip = r => { skipped[r] = (skipped[r] || 0) + 1; };
  let members;
  if (raw.length > 262 && raw.subarray(257, 262).toString('latin1') === 'ustar') {
    try { members = tarMembers(raw); }
    catch (e) { if (e instanceof Unsafe) return { ok: false, kind: 'unsafe', reason: `refused: ${e.message}` }; throw e; }
  } else if (!hasNul(raw) && /\\(?:documentclass|begin|input|section|usepackage)/.test(raw.subarray(0, 200000).toString('utf8'))) {
    members = [{ name: 'source.tex', data: raw }];          // a single gzipped .tex, as older submissions are
  } else {
    return { ok: false, kind: 'unreadable', reason: 'neither a tar archive nor a TeX file' };
  }
  const files = [];
  let total = 0;
  for (const m of members) {
    const name = m.name;
    if (name.split('/').some(p => p.startsWith('.')) || !NAME_OK.test(name)) { skip('name'); continue; }
    const ext = extOf(name);
    const isText = SOURCE_TEXT_EXTS.includes(ext);
    const isFigure = SOURCE_FIGURE_EXTS.includes(ext);
    if (!isText && !isFigure) { skip('kind'); continue; }
    if (m.data.length > (isText ? SOURCE_TEXT_FILE_MAX : SOURCE_FIGURE_FILE_MAX)) { skip('size'); continue; }
    if (isText ? hasNul(m.data) : !figureOk(ext, m.data)) { skip('content'); continue; }
    if (files.length >= SOURCE_FILES_MAX) { skip('count'); continue; }
    if (total + m.data.length > SOURCE_KEPT_MAX) { skip('total'); continue; }
    total += m.data.length;
    files.push({ name, data: m.data });
  }
  if (!files.some(f => SOURCE_TEXT_EXTS.includes(extOf(f.name)))) return { ok: false, kind: 'unreadable', reason: 'no text source files in it' };
  return { ok: true, files, main: mainTexOf(files), skipped };
}

/** The .tex file that is the paper: has \documentclass and \begin{document}; a top-level one first, then the biggest. '' if none. */
export function mainTexOf(files) {
  const tex = files.filter(f => extOf(f.name) === 'tex').map(f => ({ name: f.name, text: f.data.toString('utf8'), size: f.data.length }));
  const whole = tex.filter(f => /\\documentclass/.test(f.text) && /\\begin\{document\}/.test(f.text));
  const pool = whole.length ? whole : tex.filter(f => /\\documentclass/.test(f.text));
  pool.sort((a, b) => (a.name.includes('/') - b.name.includes('/')) || (b.size - a.size) || a.name.localeCompare(b.name));
  return pool.length ? pool[0].name : '';
}

// ---- writing --------------------------------------------------------------
/** Put the kept files and manifest.json in `dir`, replacing what was there, never writing outside it. */
export function writeSource(dir, files, manifest) {
  const tmp = `${dir}.tmp.${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const base = path.resolve(tmp) + path.sep;
  for (const f of files) {
    const to = path.resolve(tmp, f.name);
    if (!to.startsWith(base)) throw new Unsafe('a path outside the folder');
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, f.data, { mode: 0o644 });
  }
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
}

// ---- asking ---------------------------------------------------------------
/**
 * One guarded GET of the e-print. → {kind:'got', buf} | {kind:'unavailable', reason} | {kind:'failed', reason}.
 * `get` is guardedGet in life and a fake in tests. Never retries.
 */
export async function fetchEprint(paper, { get = guardedGet } = {}) {
  const url = eprintUrl(paper);
  let res;
  try {
    res = await get(url, {
      maxBytes: SOURCE_DOWNLOAD_MAX, timeoutMs: SOURCE_TIMEOUT_MS, ua: userAgent(), tooBig: 'refuse',
      accept: 'application/x-eprint-tar, application/x-eprint, application/gzip, */*',
      allowHosts: ARXIV_HOSTS, redirects: 2,
    });
  } catch (e) {
    return { kind: 'failed', reason: e instanceof FetchTrouble ? `${e.kind}: ${e.message}`.slice(0, 160) : 'could not ask' };
  }
  if (res.status === 404 || res.status === 410) return { kind: 'unavailable', reason: `arXiv has no source (${res.status})` };
  if (res.status !== 200) return { kind: 'failed', reason: `arXiv answered ${res.status}` };
  if (/application\/pdf/i.test(res.contentType)) return { kind: 'unavailable', reason: 'arXiv has the PDF only' };
  return { kind: 'got', buf: res.body };
}

/** The whole job for one paper, without the state: ask, unpack, write. → {state:'held'|'unavailable'|'failed', note, manifest?} */
export async function getSource(url, paper, { get, now = () => new Date() } = {}) {
  const key = store.pageKey(url);
  const r = await fetchEprint(paper, { get });
  if (r.kind !== 'got') return { state: r.kind, note: r.reason };
  const u = unpackEprint(r.buf);
  if (!u.ok) return { state: u.kind === 'pdf-only' ? 'unavailable' : 'failed', note: u.reason };
  const manifest = {
    id: paper.id, version: Number(paper.version) || 0,
    from: 'arxiv.org/e-print', fetched_at: now().toISOString(),
    main: u.main, files: u.files.map(f => ({ name: f.name, bytes: f.data.length })),
    skipped: u.skipped,
  };
  try { writeSource(store.sourceDir(key), u.files, manifest); }
  catch (e) { return { state: 'failed', note: e instanceof Unsafe ? e.message : 'could not write the files' }; }
  return { state: 'held', note: u.main ? '' : 'no main .tex found', manifest };
}

// ---- the queue: one paper at a time, a gap between ---------------------------
export const QUEUE_MODES = Object.freeze(['idle', 'working']);
const QUEUE_MOVES = Object.freeze({ idle: ['working'], working: ['idle'] });

export function createSourceQueue({ get, gapMs = SOURCE_GAP_MS, sleep = ms => new Promise(r => setTimeout(r, ms)), clock = Date.now, now } = {}) {
  const waiting = [];                 // urls, in the order they were asked for
  const inFlight = new Set();         // urls this process is fetching right now
  let mode = 'idle';
  let lastAt = -Infinity;
  const move = next => {
    if (!QUEUE_MOVES[mode].includes(next)) throw new Error(`a queue ${mode} does not become ${next}`);
    mode = next;
  };
  async function one(url) {
    const page = store.readPage(url);
    if (!page || store.sourceStateOf(page) !== 'wanted' || !page.arxiv_id) return;
    const wait = lastAt + gapMs - clock();
    if (wait > 0) await sleep(wait);
    if (!store.setSourceState(url, 'fetching').ok) return;
    inFlight.add(url);
    lastAt = clock();
    let out;
    try { out = await getSource(url, { id: page.arxiv_id, version: page.arxiv_version || 0 }, { get, now }); }
    catch { out = { state: 'failed', note: 'unexpected error' }; }
    finally { inFlight.delete(url); }
    store.setSourceState(url, out.state, out.note);
  }
  async function pump() {
    if (mode === 'working') return;
    move('working');
    try { while (waiting.length) await one(waiting.shift()); }
    finally { move('idle'); }
  }
  return {
    /** Ask for a `wanted` paper's source. Idempotent; → the promise of the queue running dry. */
    enqueue(url) {
      const page = store.readPage(url);
      if (!page || inFlight.has(url) || waiting.includes(url)) return Promise.resolve();
      // a `fetching` that this process is not fetching is one a restart cut off: it failed, and is not tried again by itself
      if (store.sourceStateOf(page) === 'fetching') store.setSourceState(url, 'failed', 'interrupted');
      if (store.sourceStateOf(page) !== 'wanted') return Promise.resolve();
      waiting.push(url);
      return pump();
    },
    get mode() { return mode; },
    get pending() { return waiting.length + inFlight.size; },
  };
}

// ---- a paper was saved: what the companion makes of it ----------------------
/**
 * Called after a PDF's snapshot (or its absence, for a scan) is saved. Sets, each through its own function: the text layer, the arXiv id
 * and DOI, and — when an arXiv id is found and nothing was asked yet — the source as `wanted`.
 * `meta` is a short text from the PDF's own metadata. → {text_layer, arxiv_id, doi, source}
 */
export function notePaperSaved(url, { html = null, pages = 0, meta = '' } = {}) {
  const page = store.readPage(url);
  if (!page || store.kindOf(page) !== 'pdf') return null;
  const count = Math.max(0, Math.floor(Number(pages) || 0)) || page.page_count || 0;
  // html null: judge the snapshot already on disk (the backfill); '' is a scan's empty text, and is judged as it is
  const text = html == null ? store.readSnapshot(store.pageKey(url)) : html;
  const layer = classifyTextLayer(pageCharsOfSnapshot(text, count));
  if (layer) store.setTextLayer(url, layer, count);
  const first = store.snapshotPageText(text, 1);
  const found = arxivIdOf({ fileName: page.file_name, url: page.url, firstPage: first, meta });
  const doi = doiOf(`${first.slice(0, 4000)} ${meta}`);
  store.setPaperIds(url, { ...(found ? { arxiv_id: found.id, arxiv_version: found.version } : {}), ...(doi ? { doi } : {}) });
  if (found && store.sourceStateOf(store.readPage(url)) === 'none') store.setSourceState(url, 'wanted');
  const now = store.readPage(url);
  return { text_layer: now.text_layer || '', arxiv_id: now.arxiv_id || '', doi: now.doi || '', source: store.sourceStateOf(now) };
}
