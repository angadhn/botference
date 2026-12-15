// epub.js — everything about an EPUB that needs no browser page: the zip's
// entries, container.xml → the OPF → the spine and the table of contents, the
// book's identity, the sanitiser that turns one chapter of XHTML into safe
// DOM, and the viewer's modes.
//
// viewer.js is the only thing that touches the page. This file takes a
// DOMParser and a `document` as arguments (the real ones in the viewer,
// linkedom's in test/epub.test.mjs), so every decision a book makes can be
// asked in node, against a tiny synthetic EPUB built inside the test.
//
// UMD-lite, exactly like pdfrules.js and config.js: `module.exports` under
// CommonJS (node tests), `self.BFPEpub` in a page.
(function (root) {
  'use strict';

  // ---- the viewer's modes: ONE list, ONE field, ONE move ------------------
  //
  // A book's viewer is in exactly one of these. They are not flags: "is it
  // loading?" and "did it fail?" are one question with six answers, and the
  // only way to change the answer is move(), which refuses a move that is not
  // in the table. (House rule: no implicit state machines.)
  //
  //   choose     no book yet: the picker / drop zone is showing
  //   opening    the bytes are being read (a file: or http(s) source, or a File)
  //   parsing    unzipping, container.xml → OPF → spine and contents
  //   rendering  chapters are being sanitised into the page
  //   ready      the book is on screen and the annotator is running
  //   failed     it would not open; the way back is choose
  //
  // `ready` has no way out: the identity is decided once per page load (see
  // viewer.js), so another book is another tab.
  const MODES = Object.freeze(['choose', 'opening', 'parsing', 'rendering', 'ready', 'failed']);
  const MOVES = Object.freeze({
    choose: ['opening'],
    opening: ['parsing', 'failed'],
    parsing: ['rendering', 'failed'],
    rendering: ['ready', 'failed'],
    ready: [],
    failed: ['choose'],
  });
  function createModes(onChange) {
    let mode = 'choose';
    return {
      get mode() { return mode; },
      is: m => mode === m,
      move(to) {
        if (!MODES.includes(to)) throw new Error('unknown mode ' + JSON.stringify(to));
        if (!MOVES[mode].includes(to)) throw new Error('illegal move ' + mode + ' → ' + to);
        const from = mode;
        mode = to;
        if (onChange) { try { onChange(to, from); } catch (_) { /* the page's drawing is not the mode's business */ } }
        return to;
      },
    };
  }

  // ---- paths ---------------------------------------------------------------
  const dirOf = p => { const i = String(p).lastIndexOf('/'); return i < 0 ? '' : String(p).slice(0, i + 1); };

  // `href` as found in the file at `base`, → {path, frag} (path inside the
  // zip, no leading slash, `..` resolved) or null for anything that is not a
  // path inside the book (an absolute url of any scheme).
  function resolvePath(base, href) {
    let h = String(href == null ? '' : href).trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith('//')) return null;
    let frag = '';
    const hash = h.indexOf('#');
    if (hash >= 0) { frag = h.slice(hash + 1); h = h.slice(0, hash); }
    h = h.split('?')[0];
    try { h = decodeURIComponent(h); } catch (_) { /* keep it as written */ }
    try { frag = decodeURIComponent(frag); } catch (_) { /* keep it as written */ }
    const parts = h.startsWith('/') ? [] : dirOf(base).split('/').filter(Boolean);
    for (const seg of h.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') { parts.pop(); continue; }
      parts.push(seg);
    }
    return { path: parts.join('/'), frag };
  }

  // A zip's entries by name, with the two forgiving lookups real books need
  // (percent-encoding and letter case disagree between the OPF and the zip).
  function entryIndex(entries) {
    const exact = entries instanceof Map ? entries : new Map(Object.entries(entries || {}));
    let lower = null;
    return {
      names: () => [...exact.keys()],
      get(path) {
        const p = String(path || '');
        if (exact.has(p)) return exact.get(p);
        let dec = p;
        try { dec = decodeURIComponent(p); } catch (_) { /* as is */ }
        if (exact.has(dec)) return exact.get(dec);
        if (!lower) { lower = new Map(); for (const [k, v] of exact) lower.set(k.toLowerCase(), v); }
        return lower.get(p.toLowerCase()) || lower.get(dec.toLowerCase());
      },
    };
  }

  // ---- unzip ---------------------------------------------------------------
  // `fflate` is the vendored library (a global in the viewer, injected in the
  // test). A book is a zip of a few hundred files; the two guards are for the
  // file that is not a book: a zip bomb is refused by its declared sizes
  // before anything is inflated, and fonts (which are never read) are skipped
  // so a 40 MB embedded typeface costs nothing.
  const MAX_ENTRY = 40 * 1024 * 1024;
  const MAX_TOTAL = 400 * 1024 * 1024;
  function unzip(bytes, fflate) {
    if (!fflate || typeof fflate.unzipSync !== 'function') throw new Error('the unzip library is missing');
    let total = 0;
    const out = fflate.unzipSync(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {
      filter(f) {
        if (/\/$/.test(f.name)) return false;
        if (/\.(?:ttf|otf|woff2?|eot)$/i.test(f.name)) return false;
        if (f.originalSize > MAX_ENTRY) return false;
        total += f.originalSize;
        if (total > MAX_TOTAL) throw new Error('this archive expands to far more than a book should');
        return true;
      },
    });
    return new Map(Object.entries(out));
  }

  // ---- XML -----------------------------------------------------------------
  function decodeText(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let enc = 'utf-8';
    if (b.length > 1 && b[0] === 0xff && b[1] === 0xfe) enc = 'utf-16le';
    else if (b.length > 1 && b[0] === 0xfe && b[1] === 0xff) enc = 'utf-16be';
    let s;
    try { s = new TextDecoder(enc).decode(b); } catch (_) { s = ''; }
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  }
  const lname = el => String((el && (el.localName || el.nodeName)) || '').toLowerCase().replace(/^.*:/, '');
  const kids = el => Array.from((el && el.childNodes) || []).filter(n => n.nodeType === 1);
  // every element below `el` (querySelectorAll first: linkedom's XML documents answer
  // getElementsByTagName('*') with nothing)
  const every = el => Array.from(el.querySelectorAll ? el.querySelectorAll('*') : el.getElementsByTagName('*'));
  const all = (el, name) => every(el).filter(n => lname(n) === name);
  const textOf = el => String((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  const hasParserError = doc => !doc || !doc.documentElement ||
    all(doc, 'parsererror').length > 0;

  function parseXml(text, DP) {
    const doc = new DP().parseFromString(String(text), 'application/xml');
    if (hasParserError(doc)) throw new Error('not well-formed XML');
    return doc;
  }
  // A chapter is XHTML, which a browser parses strictly; real books are not
  // always strict (an `&nbsp;` with no DTD, a stray tag), so a failed strict
  // parse falls back to the lenient HTML parser rather than losing the chapter.
  function parseChapter(text, DP) {
    try {
      const doc = new DP().parseFromString(String(text), 'application/xhtml+xml');
      if (!hasParserError(doc) && every(doc).length) return doc;
    } catch (_) { /* fall through */ }
    return new DP().parseFromString(String(text), 'text/html');
  }

  // ---- container.xml → OPF → spine ----------------------------------------
  function parseContainer(xml, DP) {
    const doc = parseXml(xml, DP);
    const rf = all(doc, 'rootfile').find(r => /oebps-package/i.test(r.getAttribute('media-type') || '') || r.getAttribute('full-path'));
    const p = rf && rf.getAttribute('full-path');
    if (!p) throw new Error('container.xml names no package document');
    return resolvePath('', p).path;
  }

  const personName = s => {
    const m = /^([^,]+),\s*([^,]+)$/.exec(String(s).trim());
    return m && !/^(?:jr|sr|ii|iii|iv|phd|md)\b/i.test(m[2]) ? m[2].trim() + ' ' + m[1].trim() : String(s).trim();
  };

  // The manifest item the OPF declares as the book's cover picture, or null. ONE answer, by this order and no other: the EPUB 3
  // `cover-image` property; else the EPUB 2 `<meta name="cover" content="id">`; else, when the book declares neither, the first
  // picture item whose id or file name says "cover". The FIRST declaration found decides: if it is not a raster (an SVG), there is no
  // cover, never a second guess. (The bytes are judged later, by their own first bytes: coverOf.)
  const isPicture = it => /^image\//i.test(it.type);
  function coverItem(manifest, inMeta) {
    const items = [...manifest.values()];
    const byProp = items.find(i => i.props.includes('cover-image'));
    if (byProp) return byProp;
    const m = inMeta('meta').find(e => String(e.getAttribute('name') || '').toLowerCase() === 'cover');
    const byMeta = m ? manifest.get(m.getAttribute('content')) : null;
    if (byMeta) return byMeta;
    return items.find(i => isPicture(i) && /cover/i.test(i.id + ' ' + i.path.split('/').pop())) || null;
  }

  function parseOpf(xml, opfPath, DP) {
    const doc = parseXml(xml, DP);
    const pkg = doc.documentElement;
    if (lname(pkg) !== 'package') throw new Error('the package document is not an OPF');
    const meta = all(pkg, 'metadata')[0];
    const inMeta = name => (meta ? all(meta, name) : []);
    const dir = opfPath;
    const manifest = new Map();
    for (const it of all(pkg, 'item')) {
      const id = it.getAttribute('id');
      const r = resolvePath(dir, it.getAttribute('href') || '');
      if (!id || !r) continue;
      manifest.set(id, { id, path: r.path, type: String(it.getAttribute('media-type') || ''),
        props: String(it.getAttribute('properties') || '').split(/\s+/).filter(Boolean) });
    }
    const isDoc = it => /xhtml|html/i.test(it.type);
    const spine = [];
    const spineEl = all(pkg, 'spine')[0];
    for (const ref of spineEl ? all(spineEl, 'itemref') : []) {
      const it = manifest.get(ref.getAttribute('idref'));
      if (!it || !isDoc(it)) continue;
      spine.push({ idref: it.id, href: it.path, linear: ref.getAttribute('linear') !== 'no' });
    }
    const authors = inMeta('creator').map(textOf).filter(Boolean);
    const identifiers = inMeta('identifier').map(e => ({
      id: e.getAttribute('id') || '',
      scheme: e.getAttribute('opf:scheme') || e.getAttribute('scheme') || '',
      value: textOf(e),
    })).filter(i => i.value);
    const navItem = [...manifest.values()].find(i => i.props.includes('nav'));
    const ncxId = spineEl && spineEl.getAttribute('toc');
    const ncxItem = (ncxId && manifest.get(ncxId)) || [...manifest.values()].find(i => /dtbncx/i.test(i.type));
    return {
      cover: coverItem(manifest, inMeta),
      title: textOf(inMeta('title')[0]),
      authors,
      authorLine: authors.map(personName).join(', '),
      identifiers,
      uniqueId: pkg.getAttribute('unique-identifier') || '',
      language: textOf(inMeta('language')[0]),
      published: textOf(inMeta('date')[0]),
      spine,
      navPath: navItem ? navItem.path : '',
      ncxPath: ncxItem ? ncxItem.path : '',
    };
  }

  // ---- the table of contents: nav.xhtml, else toc.ncx ----------------------
  // → [{title, path, frag, level}] in reading order, `path` inside the zip.
  function parseNav(xhtml, navPath, DP) {
    const doc = parseChapter(xhtml, DP);
    const navs = all(doc, 'nav');
    const typeOf = n => String(n.getAttribute('epub:type') || n.getAttribute('type') || '');
    const nav = navs.find(n => /\btoc\b/.test(typeOf(n))) || navs[0];
    if (!nav) return [];
    const out = [];
    (function walk(list, level) {
      for (const li of kids(list).filter(k => lname(k) === 'li')) {
        const label = kids(li).find(k => ['a', 'span'].includes(lname(k)));
        if (label) {
          const r = lname(label) === 'a' ? resolvePath(navPath, label.getAttribute('href') || '') : null;
          const title = textOf(label);
          if (title && r && r.path) out.push({ title, path: r.path, frag: r.frag, level });
        }
        for (const sub of kids(li).filter(k => lname(k) === 'ol' || lname(k) === 'ul')) walk(sub, level + 1);
      }
    })(kids(nav).find(k => lname(k) === 'ol' || lname(k) === 'ul') || nav, 0);
    return out;
  }
  function parseNcx(xml, ncxPath, DP) {
    const doc = parseXml(xml, DP);
    const map = all(doc, 'navmap')[0];
    const out = [];
    (function walk(parent, level) {
      for (const np of kids(parent).filter(k => lname(k) === 'navpoint')) {
        const label = kids(np).find(k => lname(k) === 'navlabel');
        const content = kids(np).find(k => lname(k) === 'content');
        const r = content ? resolvePath(ncxPath, content.getAttribute('src') || '') : null;
        const title = textOf(label);
        if (title && r && r.path) out.push({ title, path: r.path, frag: r.frag, level });
        walk(np, level + 1);
      }
    })(map || doc.documentElement, 0);
    return out;
  }

  // ---- chapters ------------------------------------------------------------
  // One chapter per spine document. Its title is, in order: the contents'
  // entry for that file (the shallowest, then the first); the document's first
  // heading; the previous chapter's title (a chapter split over two files is
  // still that chapter); "Section N".
  function chapterList(spine, toc, headingOf) {
    const byFile = new Map();
    for (const e of toc || []) {
      const cur = byFile.get(e.path);
      if (!cur || e.level < cur.level) byFile.set(e.path, e);
    }
    const out = [];
    spine.forEach((s, i) => {
      const t = byFile.get(s.href);
      const head = headingOf ? String(headingOf(i) || '').replace(/\s+/g, ' ').trim() : '';
      const title = (t && t.title) || head || (out.length ? out[out.length - 1].title : '') || 'Section ' + (i + 1);
      out.push({ index: i, href: s.href, title, listed: !!t });
    });
    return out;
  }
  // Where a spine file has several contents entries at its own level (a
  // single-file book, a collection in one file), the passage's "chapter" is
  // the last of those entries above it, so they are returned per file.
  function marksByFile(toc) {
    const per = new Map();
    for (const e of toc || []) { if (!per.has(e.path)) per.set(e.path, []); per.get(e.path).push(e); }
    const out = new Map();
    for (const [path, list] of per) {
      const top = Math.min(...list.map(e => e.level));
      const marks = list.filter(e => e.level === top && e.frag);
      if (marks.length >= 2) out.set(path, marks.map(e => ({ frag: e.frag, title: e.title })));
    }
    return out;
  }

  // ---- identity ------------------------------------------------------------
  //
  // One stable record per BOOK. Where the file is, what it is called and which
  // copy it is must not matter, so the identity is the book's own identifier:
  //
  //     bfp-book://isbn/<10 or 13 digits>       a valid ISBN among its dc:identifiers
  //     bfp-book://id/<sha256 of "doi:…" etc.>   else a DOI, a UUID or another
  //                                              identifier long enough to mean something
  //     bfp-book://text/<sha256 of the text>    else the book's own words
  //
  // (The PDF path hashes a local file's TEXT, because a PDF has no identifier;
  // an EPUB has one, and it survives a re-export that reflows the words.) A
  // short or placeholder identifier ("1", "book", "calibre") is not an
  // identity — two different books would share it — so it falls through to
  // the text. adapters.js holds the matching shape check (isBookIdentUrl).
  const isbnOk = d => {
    if (/^\d{13}$/.test(d)) {
      let s = 0;
      for (let i = 0; i < 12; i++) s += Number(d[i]) * (i % 2 ? 3 : 1);
      return (10 - (s % 10)) % 10 === Number(d[12]);
    }
    if (/^\d{9}[\dX]$/.test(d)) {
      let s = 0;
      for (let i = 0; i < 9; i++) s += Number(d[i]) * (10 - i);
      s += d[9] === 'X' ? 10 : Number(d[9]);
      return s % 11 === 0;
    }
    return false;
  };
  const UUID = /^(?:urn:uuid:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  function identifierKey(meta) {
    const ids = (meta && meta.identifiers) || [];
    const first = ids.filter(i => i.id && i.id === meta.uniqueId).concat(ids.filter(i => !(i.id && i.id === meta.uniqueId)));
    for (const i of first) {
      const d = String(i.value).replace(/^urn:isbn:/i, '').replace(/^isbn:?\s*/i, '').replace(/[-\s]/g, '').toUpperCase();
      if (isbnOk(d)) return { kind: 'isbn', value: d };
    }
    for (const i of first) {
      const v = String(i.value).trim();
      const doi = /^(?:urn:)?(?:doi:)?\s*(10\.\d{4,9}\/\S+)$/i.exec(v);
      if (doi) return { kind: 'id', value: 'doi:' + doi[1].toLowerCase() };
    }
    for (const i of first) {
      const u = UUID.exec(String(i.value).trim());
      if (u && !/^(.)\1*$/.test(u[1].replace(/-/g, ''))) return { kind: 'id', value: 'uuid:' + u[1].toLowerCase() };
    }
    for (const i of first) {
      const v = String(i.value).trim().toLowerCase();
      if (UUID.test(v) || /^(.)\1+$/.test(v)) continue;     // a placeholder uuid, or 0000000000…
      if (v.length >= 12 && /[a-z0-9]{6}/.test(v) && !/^(?:urn:)?(?:calibre|unknown|none|book|isbn)\b/.test(v)) return { kind: 'id', value: 'id:' + v };
    }
    return null;
  }
  const BOOK_IDENT_RE = /^bfp-book:\/\/(?:isbn\/(?:\d{13}|\d{9}[0-9X])|(?:id|text)\/[0-9a-f]{64})$/;
  const isBookIdentUrl = u => BOOK_IDENT_RE.test(String(u == null ? '' : u).trim());
  // → {ident, how: 'isbn'|'id'|'text'}. `sha256Hex(string)` → Promise<hex>;
  // `textOf()` → the book's whole text, asked only when the identifiers say nothing.
  async function bookIdentity(meta, { sha256Hex, textOf: text }) {
    const key = identifierKey(meta);
    if (key && key.kind === 'isbn') return { ident: 'bfp-book://isbn/' + key.value, how: 'isbn', key: key.value };
    if (key) return { ident: 'bfp-book://id/' + await sha256Hex(key.value), how: 'id', key: key.value };
    const norm = String((text && text()) || '').replace(/\s+/g, ' ').trim();
    if (!norm) return { ident: '', how: '', key: '' };
    return { ident: 'bfp-book://text/' + await sha256Hex(norm), how: 'text', key: '' };
  }

  // ---- the sanitiser -------------------------------------------------------
  //
  // A chapter is untrusted markup. This does not strip the bad parts out of
  // the string; it BUILDS a new tree, with createElement, out of the elements
  // and attributes named below — so nothing it does not know can come through:
  //   · scripts, styles, frames, forms, media, MathML and every on* handler
  //     are simply never copied (a whole dropped subtree for the dangerous
  //     elements, an unwrap — tag gone, words kept — for the merely unknown);
  //   · the publisher's CSS is dropped with its <link>/<style>/style="" — the
  //     viewer's own typography is the one that applies;
  //   · an <a> keeps its href only for http(s)/mailto (opened in a new tab,
  //     noopener) or for a place inside this book (rewritten to an in-page
  //     #bk… link); anything else (javascript:, data:, file:…) loses the link
  //     and keeps the words;
  //   · an <img> keeps its src only when it is a picture INSIDE the zip (the
  //     caller turns it into a blob: URL) or a small base64 raster; a remote
  //     picture is an external load and is dropped;
  //   · every id is prefixed with its chapter's number so two chapters that
  //     both say id="note1" do not collide in the one page.
  const KILL = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'canvas',
    'audio', 'video', 'source', 'track', 'form', 'input', 'select', 'textarea', 'button', 'label', 'fieldset',
    'link', 'meta', 'base', 'head', 'title', 'applet', 'frame', 'frameset', 'param', 'map', 'area', 'dialog',
    'slot', 'portal', 'math', 'foreignobject']);
  const KEEP = new Set(['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'blockquote', 'pre', 'code', 'kbd', 'samp', 'em', 'strong', 'i', 'b', 'u', 's', 'strike', 'del', 'ins', 'sub',
    'sup', 'small', 'mark', 'span', 'div', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th',
    'td', 'caption', 'colgroup', 'col', 'time', 'abbr', 'cite', 'q', 'section', 'aside', 'header', 'footer',
    'address', 'ruby', 'rt', 'rp', 'bdi', 'bdo', 'wbr', 'dfn', 'var', 'details', 'summary']);
  // containers that become a plain <div> (an <article> or <main> in a chapter
  // would be a second one on the page, and content.js looks for the first)
  const AS_DIV = new Set(['article', 'main', 'nav', 'body', 'center']);
  const MAX_DEPTH = 200;
  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp' };
  const mimeOf = p => {
    const m = /\.([a-z0-9]+)$/i.exec(String(p));
    return (m && MIME[m[1].toLowerCase()]) || '';
  };
  const DATA_IMG = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
  const safeId = s => String(s).replace(/\s+/g, '_');

  // opts: {document, index, path, assetUrl(path) → url|'', spineIndex(path) → i|-1}
  // → {root: <section>, heading, text}
  function sanitizeChapter(srcDoc, opts) {
    const D = opts.document;
    const idx = opts.index;
    const body = all(srcDoc, 'body')[0] || srcDoc.documentElement;
    const root = D.createElement('section');
    root.setAttribute('id', 'bk' + idx);
    root.setAttribute('data-bfp-chapter', String(idx));
    root.setAttribute('data-bfp-href', String(opts.path || ''));
    root.setAttribute('class', 'bfp-chapter');

    const imgFor = (src, alt) => {
      let url = '';
      const s = String(src || '').trim();
      if (DATA_IMG.test(s)) url = s;
      else {
        const r = resolvePath(opts.path, s);
        if (r && r.path && mimeOf(r.path)) url = opts.assetUrl(r.path) || '';
      }
      if (!url) return null;
      const img = D.createElement('img');
      img.setAttribute('src', url);
      img.setAttribute('alt', String(alt || '').slice(0, 300));
      img.setAttribute('loading', 'lazy');
      // which file of the zip it is (not for a data: picture): how the viewer
      // finds the figures to save and how the snapshot names them
      if (!DATA_IMG.test(s)) { const r = resolvePath(opts.path, s); if (r && r.path) img.setAttribute('data-bfp-asset', r.path); }
      return img;
    };
    const svgImage = svg => {
      const im = all(svg, 'image')[0];
      if (!im) return null;
      return imgFor(im.getAttribute('xlink:href') || im.getAttribute('href'), '');
    };
    const copyCommon = (n, el) => {
      const id = n.getAttribute('id');
      if (id) el.setAttribute('id', 'bk' + idx + '-' + safeId(id));
      const lang = n.getAttribute('lang') || n.getAttribute('xml:lang');
      if (lang && /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i.test(lang)) el.setAttribute('lang', lang);
      const dir = n.getAttribute('dir');
      if (dir === 'rtl' || dir === 'ltr') el.setAttribute('dir', dir);
      const title = n.getAttribute('title');
      if (title) el.setAttribute('title', String(title).slice(0, 300));
    };
    const linkFor = (n, el) => {
      const href = String(n.getAttribute('href') || '').trim();
      if (!href) return false;
      if (/^(?:https?:|mailto:)/i.test(href)) {
        el.setAttribute('href', href);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
        return true;
      }
      if (href.startsWith('#')) {
        el.setAttribute('href', '#bk' + idx + '-' + safeId(decodeURIComponentSafe(href.slice(1))));
        return true;
      }
      const r = resolvePath(opts.path, href);
      const j = r ? opts.spineIndex(r.path) : -1;
      if (j < 0) return false;
      el.setAttribute('href', '#bk' + j + (r.frag ? '-' + safeId(r.frag) : ''));
      return true;
    };

    (function walk(src, out, depth) {
      for (const n of Array.from(src.childNodes)) {
        if (n.nodeType === 3) { out.appendChild(D.createTextNode(n.data)); continue; }
        if (n.nodeType !== 1) continue;
        const tag = lname(n);
        if (n.hasAttribute('hidden') || KILL.has(tag)) continue;
        if (tag === 'svg') { const im = svgImage(n); if (im) out.appendChild(im); continue; }
        if (depth > MAX_DEPTH) { out.appendChild(D.createTextNode(textOf(n))); continue; }
        if (tag === 'img') {
          const im = imgFor(n.getAttribute('src'), n.getAttribute('alt'));
          if (im) { copyCommon(n, im); out.appendChild(im); }
          continue;
        }
        if (tag === 'a') {
          const linked = D.createElement('a');
          if (linkFor(n, linked)) { copyCommon(n, linked); walk(n, linked, depth + 1); out.appendChild(linked); continue; }
          // no usable href: an anchor target (a footnote's id) or just words
          const span = D.createElement('span');
          copyCommon(n, span);
          walk(n, span, depth + 1);
          out.appendChild(span);
          continue;
        }
        if (KEEP.has(tag) || AS_DIV.has(tag)) {
          const el = D.createElement(AS_DIV.has(tag) ? 'div' : tag);
          copyCommon(n, el);
          if (tag === 'td' || tag === 'th') {
            for (const a of ['colspan', 'rowspan']) if (/^\d{1,3}$/.test(n.getAttribute(a) || '')) el.setAttribute(a, n.getAttribute(a));
          }
          if (tag === 'ol' && /^-?\d{1,5}$/.test(n.getAttribute('start') || '')) el.setAttribute('start', n.getAttribute('start'));
          if (tag === 'time' && n.getAttribute('datetime')) el.setAttribute('datetime', String(n.getAttribute('datetime')).slice(0, 40));
          walk(n, el, depth + 1);
          out.appendChild(el);
          continue;
        }
        walk(n, out, depth + 1);   // unknown: the tag goes, the words stay
      }
    })(body, root, 0);

    const h = every(root).find(e => /^h[1-6]$/i.test(e.tagName));
    return { root, heading: h ? textOf(h) : '', text: root.textContent || '' };
  }
  function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch (_) { return s; } }

  // ---- reading position, per book ------------------------------------------
  // One object, keyed by the book's identity, capped (oldest touched dropped).
  // `pos` = {chapter: spine index, frac: 0..1 down that chapter}.
  const POS_MAX = 300;
  function rememberPosition(map, ident, pos, now, max) {
    const m = map && typeof map === 'object' ? { ...map } : {};
    if (!ident || !pos) return m;
    const chapter = Math.max(0, Math.floor(Number(pos.chapter) || 0));
    const frac = Math.min(1, Math.max(0, Number(pos.frac) || 0));
    m[ident] = { chapter, frac, at: Number(now) || 0 };
    const keys = Object.keys(m);
    const cap = max || POS_MAX;
    if (keys.length > cap) {
      keys.sort((a, b) => (m[a].at || 0) - (m[b].at || 0));
      for (const k of keys.slice(0, keys.length - cap)) delete m[k];
    }
    return m;
  }
  function savedPosition(map, ident, chapterCount) {
    const p = map && ident ? map[ident] : null;
    if (!p || !(p.chapter >= 0) || p.chapter >= chapterCount) return null;
    return { chapter: p.chapter, frac: Math.min(1, Math.max(0, Number(p.frac) || 0)) };
  }

  // ---- ONE place across devices: which of two places a book opens at ------------------------------
  // `local` is this browser's own ({chapter, frac, at: ms}); `shared` is the companion's (GET /library-place: {section (1-based), frac, at: ISO}, the
  // place any device last wrote). The NEWER write wins; a place only one side has is that one; a place outside this book's chapters is none.
  // This is the only function that decides it. → {chapter, frac, at, from: 'local'|'shared'} | null
  function placeWins(local, shared, chapterCount) {
    const l = local && local.chapter >= 0 && local.chapter < chapterCount
      ? { chapter: local.chapter, frac: Math.min(1, Math.max(0, Number(local.frac) || 0)), at: Number(local.at) || 0 } : null;
    const sAt = shared ? Date.parse(shared.at) : NaN;
    const s = shared && Number.isInteger(shared.section) && shared.section >= 1 && shared.section <= chapterCount && Number.isFinite(sAt)
      ? { chapter: shared.section - 1, frac: Math.min(1, Math.max(0, Number(shared.frac) || 0)), at: sAt } : null;
    if (!l && !s) return null;
    if (!l) return { ...s, from: 'shared' };
    if (!s) return { ...l, from: 'local' };
    return s.at > l.at ? { ...s, from: 'shared' } : { ...l, from: 'local' };
  }

  // ---- one call: bytes → a parsed book (no page, no render) ----------------
  // → {meta, chapters, toc, marks, entries, doc(i) → the parsed XHTML of chapter i}
  function readBook(bytes, { fflate, DOMParser: DP }) {
    const entries = unzip(bytes, fflate);
    const files = entryIndex(entries);
    const containerBytes = files.get('META-INF/container.xml');
    if (!containerBytes) throw new Error('this is not an EPUB (no META-INF/container.xml)');
    if (files.get('META-INF/encryption.xml') && /EncryptedData/.test(decodeText(files.get('META-INF/encryption.xml')) )
      && /(?:adobe\.com\/adept|ns\.adobe\.com\/digitaleditions|apple\.com\/fairplay)/i.test(decodeText(files.get('META-INF/rights.xml') || new Uint8Array()) + decodeText(files.get('META-INF/encryption.xml')))) {
      const e = new Error('this book is protected by DRM and cannot be opened here');
      e.drm = true;
      throw e;
    }
    const opfPath = parseContainer(decodeText(containerBytes), DP);
    const opfBytes = files.get(opfPath);
    if (!opfBytes) throw new Error('the package document ' + opfPath + ' is missing');
    const meta = parseOpf(decodeText(opfBytes), opfPath, DP);
    if (!meta.spine.length) throw new Error('this book has no readable chapters');
    let toc = [];
    try {
      if (meta.navPath && files.get(meta.navPath)) toc = parseNav(decodeText(files.get(meta.navPath)), meta.navPath, DP);
    } catch (_) { toc = []; }
    if (!toc.length) {
      try { if (meta.ncxPath && files.get(meta.ncxPath)) toc = parseNcx(decodeText(files.get(meta.ncxPath)), meta.ncxPath, DP); }
      catch (_) { toc = []; }
    }
    const docs = new Map();
    const doc = i => {
      if (!docs.has(i)) {
        const b = files.get(meta.spine[i].href);
        docs.set(i, b ? parseChapter(decodeText(b), DP) : null);
      }
      return docs.get(i);
    };
    return { meta, toc, files, doc, cover: meta.cover, marks: marksByFile(toc), spineIndex: p => meta.spine.findIndex(s => s.href === p) };
  }

  // The pictures inside the book that are worth saving for an agent, in reading
  // order. `items` is [{path, bytes}] (the <img data-bfp-asset> of every chapter,
  // as the viewer found them); `sha256Bytes(bytes)` → hex; `limits` are the
  // adapter's BOOK_FIGURE_* (types, min/max bytes, count, total). → [{path,
  // name, mime, bytes}] with `name` = fig-<first 12 hex of the bytes' hash>.<ext>:
  // the same picture used twice is one entry. Anything over a limit is left out
  // and the rest still goes: a figure the book has too many of is not a reason
  // to save none.
  async function chooseFigures(items, sha256Bytes, limits) {
    const L = limits || {};
    const types = L.types || [];
    const out = [];
    const seen = new Set();
    let total = 0;
    for (const it of items || []) {
      if (out.length >= (L.count || 0)) break;
      if (!it || !it.bytes || seen.has(it.path)) continue;
      seen.add(it.path);
      const m = /\.([a-z0-9]+)$/i.exec(String(it.path));
      let ext = m ? m[1].toLowerCase() : '';
      if (ext === 'jpeg') ext = 'jpg';
      if (!types.map(t => (t === 'jpeg' ? 'jpg' : t)).includes(ext)) continue;
      const n = it.bytes.length;
      if (n < (L.min || 0) || n > (L.max || 0) || total + n > (L.total || 0)) continue;
      const name = 'fig-' + (await sha256Bytes(it.bytes)).slice(0, 12) + '.' + ext;
      if (out.some(f => f.name === name)) { out.push({ path: it.path, name, mime: mimeOf(it.path), bytes: null, dup: true }); continue; }
      total += n;
      out.push({ path: it.path, name, mime: mimeOf(it.path), bytes: it.bytes });
    }
    return out;
  }

  // The book's own cover picture for the Library: {mime, bytes} or null. Raster only, judged by the bytes' own first bytes (never by
  // the name or the declared type, so an SVG, which a browser could run, never passes), and not over `max` bytes.
  function sniffRaster(b) {
    if (!b || b.length < 12) return '';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    const at = (i, s) => String.fromCharCode.apply(null, Array.from(b.slice(i, i + s.length))) === s;
    if (at(0, 'GIF8')) return 'image/gif';
    if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
    return '';
  }
  function coverOf(book, { max = 4 * 1024 * 1024 } = {}) {
    const it = book && book.cover;
    const bytes = it && book.files ? book.files.get(it.path) : null;
    if (!bytes || bytes.length > max) return null;
    const mime = sniffRaster(bytes);
    return mime ? { mime, bytes } : null;
  }

  const api = {
    coverOf, sniffRaster,
    chooseFigures,
    MODES, MOVES, createModes,
    resolvePath, entryIndex, unzip, decodeText, parseXml, parseChapter,
    parseContainer, parseOpf, parseNav, parseNcx, chapterList, marksByFile,
    identifierKey, isBookIdentUrl, bookIdentity, BOOK_IDENT_RE,
    sanitizeChapter, mimeOf, personName,
    rememberPosition, savedPosition, placeWins, readBook,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BFPEpub = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : globalThis));
