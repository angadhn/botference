// library-favicon.mjs — the picture of an essay (a saved web page) on the public shelf: its site's favicon, fetched HERE, never by a visitor's browser.
//
// THE ONE WAY TO THE WEB is netguard.mjs's guardedGet (public hosts only: never this computer or its private network; every redirect hop judged
// again; a size cap; a timeout). Nothing else is fetched. The page's own address is fetched first (only its first bytes), to read which icon it
// declares; then at most FAVICON_LIMITS.icons candidate icons, the site's `/favicon.ico` last. A candidate is kept only if its first bytes are a
// raster (PNG, JPEG, GIF, WebP), or an ICO that holds a PNG (that PNG is taken out): never SVG, never anything a browser could run.
// No icon found: null, and the shelf makes a tile of its own in the page's style.
import { guardedGet } from './netguard.mjs';
import { webAddress } from './hub-library.mjs';

export const FAVICON_LIMITS = Object.freeze({
  pageBytes: 150 * 1024,   // how much of the page is read to find its icon links
  iconBytes: 120 * 1024,   // one icon file
  fetchMs: 3000,           // one request
  icons: 4                 // candidate icons tried
});

const sniff = b => {
  if (!b || b.length < 12) return '';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return '';
};

/** The raster inside a fetched icon: the bytes themselves if they are a raster; the largest PNG inside an ICO; else null. */
export function rasterOf(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (sniff(buf)) return buf;
  if (!(buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0)) return null;
  const n = buf.readUInt16LE(4);
  let best = null, bestSide = -1;
  for (let i = 0; i < Math.min(n, 32); i += 1) {
    const at = 6 + i * 16;
    if (at + 16 > buf.length) break;
    const side = buf[at] || 256, size = buf.readUInt32LE(at + 8), off = buf.readUInt32LE(at + 12);
    if (off + size > buf.length || size < 12) continue;
    const part = buf.subarray(off, off + size);
    if (sniff(part) === 'png' && side > bestSide) { best = part; bestSide = side; }
  }
  return best ? Buffer.from(best) : null;
}

const attrOf = (tag, name) => { const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag); return m ? (m[2] ?? m[3] ?? m[4] ?? '') : ''; };
const unescapeAttr = s => String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The icons a page declares, best first: an Apple touch icon, then the others by their declared size. [{ href }] (not yet resolved). */
export function declaredIcons(html) {
  const found = [];
  for (const m of String(html).matchAll(/<link\b[^>]*>/gi)) {
    const rel = attrOf(m[0], 'rel').toLowerCase().split(/\s+/);
    const href = unescapeAttr(attrOf(m[0], 'href')).trim();
    if (!href || !(rel.includes('icon') || rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed'))) continue;
    if (/svg/i.test(attrOf(m[0], 'type')) || /\.svg(?:[?#]|$)/i.test(href) || /^data:/i.test(href)) continue;
    const sizes = /(\d+)x(\d+)/.exec(attrOf(m[0], 'sizes'));
    const apple = rel.some(r => r.startsWith('apple-touch-icon'));
    found.push({ href, rank: (apple ? 10000 : 0) + (sizes ? Math.min(Number(sizes[1]), 512) : 0) });
  }
  return found.sort((a, b) => b.rank - a.rank).map(f => ({ href: f.href }));
}

/**
 * address: the saved page's own https address. get: the guarded fetch (tests give their own, with guardedGet's answer shape).
 * → { bytes: Buffer, from: 'https://…' } | null. Never throws.
 */
export async function faviconFor(address, { get = guardedGet } = {}) {
  const page = webAddress(address);
  if (!page) return null;
  const fetchOne = (url, maxBytes, accept) => get(url, { maxBytes, timeoutMs: FAVICON_LIMITS.fetchMs, accept, tooBig: 'refuse' });
  const candidates = [];
  let base = page;
  try {
    const r = await get(page, { maxBytes: FAVICON_LIMITS.pageBytes, timeoutMs: FAVICON_LIMITS.fetchMs, accept: 'text/html,application/xhtml+xml;q=0.9', tooBig: 'cut' });
    if (r.status === 200 && /html/i.test(r.contentType)) {
      base = webAddress(r.url) || page;
      for (const d of declaredIcons(r.text)) { try { const u = webAddress(new URL(d.href, base).href); if (u) candidates.push(u); } catch { /* not an address */ } }
    }
  } catch { /* the page could not be read: /favicon.ico below */ }
  candidates.push(new URL('/favicon.ico', base).href);
  for (const url of [...new Set(candidates)].slice(0, FAVICON_LIMITS.icons)) {
    try {
      const r = await fetchOne(url, FAVICON_LIMITS.iconBytes, 'image/png,image/*;q=0.8');
      if (r.status !== 200) continue;
      const bytes = rasterOf(r.body);
      if (bytes && bytes.length <= FAVICON_LIMITS.iconBytes) return { bytes, from: url };
    } catch { /* the next one */ }
  }
  return null;
}
