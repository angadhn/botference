// library-cover.mjs — one cover picture for each saved book or paper, for the public shelf (hub-library.mjs, route `library-cover`).
//
// WHERE A PICTURE COMES FROM, by kind (and nothing else is used):
//   book   the EPUB's own cover image, from the first of two places. (1) The one the book's reader SENT when the book was opened
//          (`put`, route POST /book-cover): the reader already holds the file's bytes, so a book dragged in from anywhere, on any computer,
//          has its cover with no file copied. Kept as `library-covers/<key>.own`, as it was validated. (2) Otherwise the file itself: the
//          companion keeps a book's text and figures, not the file, so it is found by the
//          name the record remembers (`file_name`) in the books folder (config `library_books_dir`, default ~/Reading-Library/Books).
//          The EPUB is a zip; it is read here with node:zlib alone (no dependency): container.xml names the package file, whose
//          manifest names the cover (the EPUB 3 `cover-image` property, else the EPUB 2 `<meta name="cover">`, else an image called cover).
//   pdf    page 1 of the paper, which the PDF viewer already draws and sends when a paper is opened (store.savePageImage, `-p1`).
//          A paper saved before that, or never fully opened, has no picture and the shelf makes a cover for it.
//   link   (an essay: a saved web page, keyed by its 16-hex clipping id) the favicon of its site, fetched HERE through the guarded fetch
//          (library-favicon.mjs) and kept like the others. A fetched favicon is kept as it came (it is small already); a page with none is
//          remembered as having none and asked again only after FAVICON_RETRY_MS. The shelf makes a tile when there is none.
// A found picture is made smaller once (macOS `sips`, always there on the Mac this runs on; if it is missing or fails the original is
// used only if it is already small) and kept as ONE file per document in `library-covers/`, remade only when its source changed.
// A picture is only ever let through by its first bytes (PNG, JPEG, GIF, WebP): never SVG, never anything a browser could run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { faviconFor } from './library-favicon.mjs';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const COVER_LIMITS = Object.freeze({
  epubBytes: 200 * 1024 * 1024,   // an EPUB larger than this is not opened
  entryBytes: 20 * 1024 * 1024,   // one file inside it, uncompressed
  ownBytes: 4 * 1024 * 1024,      // a cover the reader sent (it is made smaller, then kept at keptBytes)
  keptBytes: 700 * 1024,          // a stored cover (the shelf shows it small)
  longSide: 760                   // pixels, the longer side after shrinking
});
const MIME = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' });
const KEY_RE = /^[0-9a-f]{40}$/;
const LINK_KEY_RE = /^[0-9a-f]{16}$/;
export const FAVICON_RETRY_MS = 7 * 24 * 3600 * 1000;

export function sniff(b) {
  if (!b || b.length < 12) return '';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return '';
}

/** The files of a zip, by name → a function that gives the bytes (or null). Stored and deflated entries only; zip64 and encrypted: none. */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), full = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { flags, method, size, full, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: () => [...entries.keys()],
    read(name) {
      const e = entries.get(name);
      if (!e || (e.flags & 1) || e.full > COVER_LIMITS.entryBytes || e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) return null;
      const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
      const data = buf.subarray(start, start + e.size);
      try {
        if (e.method === 0) return Buffer.from(data);
        if (e.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: COVER_LIMITS.entryBytes });
      } catch { /* a damaged entry is no entry */ }
      return null;
    }
  };
}

const attr = (tag, name) => { const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag); return m ? (m[2] ?? m[3]) : ''; };
const unescapeXml = s => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
const joinPath = (dir, href) => {
  const out = [];
  for (const part of (dir ? `${dir}/${decodeURIComponent(href)}` : decodeURIComponent(href)).split('/')) {
    if (part === '..') out.pop(); else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
};

/** The cover image of an EPUB (its bytes in a Buffer), or null. */
export function epubCover(buf) {
  const zip = readZip(buf);
  if (!zip) return null;
  try {
    const container = zip.read('META-INF/container.xml');
    const opfPath = container ? unescapeXml(attr((/<rootfile\b[^>]*>/i.exec(container.toString('utf8')) || [''])[0], 'full-path')) : '';
    const opf = opfPath ? zip.read(joinPath('', opfPath)) : null;
    if (!opf) return null;
    const xml = opf.toString('utf8');
    const dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
    const items = [...xml.matchAll(/<item\b[^>]*>/gi)].map(m => ({ id: attr(m[0], 'id'), href: unescapeXml(attr(m[0], 'href')), type: attr(m[0], 'media-type'), props: attr(m[0], 'properties') }));
    const image = it => it && /^image\//i.test(it.type);
    const metaCover = ((/<meta\b[^>]*\bname\s*=\s*["']cover["'][^>]*>/i.exec(xml) || [''])[0]);
    const byId = metaCover ? items.find(it => it.id === attr(metaCover, 'content')) : null;
    const pick = items.find(it => image(it) && /(^|\s)cover-image(\s|$)/.test(it.props))
      || (image(byId) ? byId : null)
      || items.find(it => image(it) && /cover/i.test(`${it.id} ${it.href}`));
    if (!pick || !pick.href) return null;
    const img = zip.read(joinPath(dir, pick.href));
    return img && sniff(img) ? img : null;
  } catch { return null; }
}

/** Make a picture smaller with macOS `sips`; the original bytes when that is not possible (null if they are then too big to keep). */
export async function shrinkWithSips(bytes, { tmp = os.tmpdir(), long = COVER_LIMITS.longSide } = {}) {
  const ext = sniff(bytes);
  if (!ext) return null;
  const id = crypto.randomBytes(6).toString('hex');
  const from = path.join(tmp, `library-cover-${id}.${ext}`), to = path.join(tmp, `library-cover-${id}.out.jpg`);
  try {
    fs.writeFileSync(from, bytes, { mode: 0o600 });
    await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', String(long), from, '--out', to], { timeout: 15_000 });
    const out = fs.readFileSync(to);
    if (sniff(out) === 'jpg' && out.length <= COVER_LIMITS.keptBytes) return out;
  } catch { /* no sips, or it failed: below */ } finally {
    for (const f of [from, to]) { try { fs.unlinkSync(f); } catch { /* none */ } }
  }
  return bytes.length <= COVER_LIMITS.keptBytes ? bytes : null;
}

/**
 * store: the companion's store (readPageByKey, findPageImage). dir: where `library-covers/` lives. booksDir: () => the folder EPUBs are in.
 * shrink: (bytes) => Promise<Buffer|null>, injected by tests. addressOf: (id) => the saved page's public https address or '' (an essay's favicon
 * is made only when it has one). favicon: (address) => Promise<{ bytes }|null>, injected by tests. now: () => ms.
 * → { cover(key) → Promise<{ id, type, bytes } | null>, knownId(key) → string | null }; `id` names the stored bytes (sha-256, 16 hex).
 */
export function createCovers({ store, dir = store.DIR, booksDir = () => '', shrink = shrinkWithSips, addressOf = () => '', favicon = faviconFor, now = Date.now }) {
  const folder = path.join(dir, 'library-covers');
  const pending = new Map();
  const ownFile = key => path.join(folder, `${key}.own`);
  const stamp = f => { try { const s = fs.statSync(f); return s.isFile() ? `${s.size}:${Math.round(s.mtimeMs)}` : ''; } catch { return ''; } };
  // the file a record's picture comes from, with a stamp that changes when the file does
  function sourceOf(key) {
    if (LINK_KEY_RE.test(String(key))) {
      const address = String(addressOf(key) || '');
      let origin = '';
      try { origin = address ? new URL(address).origin : ''; } catch { origin = ''; }
      return origin ? { address, kind: 'link', stamp: address } : null;
    }
    const page = store.readPageByKey(key);
    if (!page) return null;
    const kind = store.kindOf(page);
    if (kind === 'pdf') { const f = store.findPageImage(key, 1); return f ? { file: f, kind, stamp: stamp(f) } : null; }
    if (kind === 'book') {
      // two places, in this order (never a third): the cover the reader sent, then the EPUB in the books folder
      const own = ownFile(key), ownStamp = stamp(own);
      const name = String(page.file_name || '');
      const root = booksDir();
      const f = root && /^[^/\\]+\.epub$/i.test(name) && !name.startsWith('.') ? path.join(root, name) : '';
      const st = f ? stamp(f) : '';
      if (!ownStamp && !st) return null;
      return { file: st ? f : '', own: ownStamp ? own : '', kind, stamp: ownStamp ? `own:${ownStamp}|${st}` : st };
    }
    return null;
  }
  async function make(key) {
    const src = sourceOf(key);
    const meta = path.join(folder, `${key}.json`), data = path.join(folder, `${key}.img`);
    if (!src) { for (const f of [meta, data, ...(store.readPageByKey(key) ? [] : [ownFile(key)])]) { try { fs.unlinkSync(f); } catch { /* none */ } } return null; }
    try {
      const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
      // (the same source as last time: the same answer, a picture, or `id: null`, "this source has none")
      if (m && m.stamp === src.stamp && m.id === null && !(src.kind === 'link' && now() - (Number(m.at) || 0) > FAVICON_RETRY_MS)) return null;
      if (m && m.stamp === src.stamp && typeof m.id === 'string') { const b = fs.readFileSync(data); if (sniff(b)) return { id: m.id, type: MIME[sniff(b)], bytes: b }; }
    } catch { /* not made yet */ }
    let raw = null;
    if (src.kind === 'link') {
      let got = null;
      try { got = await favicon(src.address); } catch { got = null; }
      fs.mkdirSync(folder, { recursive: true });
      const bytes = got && got.bytes && got.bytes.length <= COVER_LIMITS.keptBytes && sniff(got.bytes) ? got.bytes : null;
      if (!bytes) { fs.writeFileSync(meta, JSON.stringify({ stamp: src.stamp, id: null, at: now() })); try { fs.unlinkSync(data); } catch { /* none */ } return null; }
      const id = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      fs.writeFileSync(data, bytes, { mode: 0o600 });
      fs.writeFileSync(meta, JSON.stringify({ stamp: src.stamp, id }));
      return { id, type: MIME[sniff(bytes)], bytes };
    }
    // the places to look, in order; the first that gives a picture wins (a book: the reader's own copy, then the EPUB file)
    const tries = src.kind === 'pdf'
      ? [() => (fs.statSync(src.file).size <= COVER_LIMITS.entryBytes ? fs.readFileSync(src.file) : null)]
      : [() => { if (!src.own) return null; const b = fs.readFileSync(src.own); return b.length <= COVER_LIMITS.ownBytes && sniff(b) ? b : null; },
        () => (src.file && fs.statSync(src.file).size <= COVER_LIMITS.epubBytes ? epubCover(fs.readFileSync(src.file)) : null)];
    let bytes = null;
    for (const t of tries) {
      let raw = null;
      try { raw = t(); } catch { raw = null; }
      const got = raw ? await shrink(raw) : null;
      if (got && sniff(got)) { bytes = got; break; }
    }
    fs.mkdirSync(folder, { recursive: true });
    if (!bytes) { fs.writeFileSync(meta, JSON.stringify({ stamp: src.stamp, id: null })); try { fs.unlinkSync(data); } catch { /* none */ } return null; }
    const id = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    fs.writeFileSync(data, bytes, { mode: 0o600 });
    fs.writeFileSync(meta, JSON.stringify({ stamp: src.stamp, id }));
    return { id, type: MIME[sniff(bytes)], bytes };
  }
  /**
   * Keep the cover a book's reader sent, for the book `key`. Judged here again, never trusted: the key must be a saved BOOK, the bytes
   * must be a PNG, JPEG, GIF or WebP by their first bytes (never SVG), and not over COVER_LIMITS.ownBytes.
   * → { ok: true, stored: boolean } | { ok: false, reason }. The same bytes again store nothing.
   */
  function put(key, bytes) {
    if (!KEY_RE.test(String(key))) return { ok: false, reason: 'not a book' };
    const page = store.readPageByKey(key);
    if (!page || store.kindOf(page) !== 'book') return { ok: false, reason: 'not a book' };
    if (!Buffer.isBuffer(bytes) || !bytes.length) return { ok: false, reason: 'image data required' };
    if (bytes.length > COVER_LIMITS.ownBytes) return { ok: false, reason: 'cover too large' };
    if (!sniff(bytes)) return { ok: false, reason: 'not a PNG, JPEG, GIF or WebP' };
    try { if (fs.readFileSync(ownFile(key)).equals(bytes)) return { ok: true, stored: false }; } catch { /* none yet */ }
    fs.mkdirSync(folder, { recursive: true });
    const tmp = `${ownFile(key)}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, ownFile(key));
    return { ok: true, stored: true };
  }
  /** Whether the reader's own cover for this book is kept (what the reader asks before it sends one). */
  function hasOwn(key) {
    if (!KEY_RE.test(String(key))) return false;
    try { return sniff(fs.readFileSync(ownFile(key))) !== ''; } catch { return false; }
  }
  /** The id of the picture already made for this document, when its source is as it was then; else null (nothing is made here). */
  function knownId(key) {
    if (!(KEY_RE.test(String(key)) || LINK_KEY_RE.test(String(key)))) return null;
    const src = sourceOf(key);
    if (!src) return null;
    try { const m = JSON.parse(fs.readFileSync(path.join(folder, `${key}.json`), 'utf8')); return m && m.stamp === src.stamp && typeof m.id === 'string' ? m.id : null; } catch { return null; }
  }
  /** Whether a picture (or the knowledge that there is none) still has to be made for this document: the caller bounds how many it asks for at once. */
  function needs(key) {
    if (!(KEY_RE.test(String(key)) || LINK_KEY_RE.test(String(key)))) return false;
    const src = sourceOf(key);
    if (!src) return false;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(folder, `${key}.json`), 'utf8'));
      if (!m || m.stamp !== src.stamp) return true;
      return m.id === null && src.kind === 'link' && now() - (Number(m.at) || 0) > FAVICON_RETRY_MS;
    } catch { return true; }
  }
  async function cover(key) {
    if (!(KEY_RE.test(String(key)) || LINK_KEY_RE.test(String(key)))) return null;
    // two asks for one document at once share one making
    if (!pending.has(key)) pending.set(key, make(key).finally(() => pending.delete(key)));
    return pending.get(key);
  }
  return { cover, knownId, needs, put, hasOwn };
}
