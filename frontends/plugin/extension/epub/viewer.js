// viewer.js — open a book, lay it out, and get out of the way.
//
// Five jobs, in this order (the order is the contract):
//
//   1. get the bytes: a ?src= / #raw= url (http(s), or file: — needs "Allow
//      access to file URLs"), or a file picked or dropped on this page;
//   2. parse and sanitise EVERY chapter (epub.js) and lay them out in one
//      continuous scroll;
//   3. decide WHAT BOOK THIS IS (its ISBN or other identifier — epub.js) and
//      publish it on window.__BFP_BOOK_IDENT, THEN inject the annotator.
//      content.js decides which page it is once, at parse time, so it cannot
//      be loaded before the identity exists;
//   4. restore where the reader was, and keep track of it;
//   5. save the book to the companion (record, text, figures) — content.js
//      saveBook — so it is in the reader's library without a comment first.
//
// The viewer's modes are epub.js's one list (choose → opening → parsing →
// rendering → ready, or failed → choose); `modes.move()` is the only thing
// that changes them and it refuses an illegal move. document.body's data-mode
// is a DRAWING of the mode, written from the change callback, never read back.
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const docEl = $('doc');
  const base = new URL('.', document.currentScript.src).href;     // …/epub/
  const asset = rel => new URL(rel, base).href;

  const POS_KEY = 'bfp:book-pos';
  const SIZE_KEY = 'bfp:book-size';

  let Adapters = null;
  let Epub = null;
  let modes = null;
  let SRC = '';
  let FILE_NAME = '';
  let book = null;           // epub.readBook()'s answer
  let chapters = [];         // [{index, href, title, listed}]
  let sections = [];         // the <section> of each chapter, in order
  let ident = '';
  const blobUrls = new Map();  // zip path → blob: url

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.async = false;
      s.onload = () => resolve(true);
      s.onerror = () => reject(new Error('could not load ' + url));
      document.head.appendChild(s);
    });
  }
  async function loadScripts(list) { for (const u of list) await loadScript(u); }

  function notice(html) { $('notice').innerHTML = html; $('notice').hidden = false; }
  const clearNotice = () => { $('notice').hidden = true; };
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // ---- the title (as the PDF viewer has it: two names kept apart) -----------
  // ownName is what the BOOK calls itself; shownName is what the READER calls
  // the page (a rename made in the drawer arrives as a `page` event).
  let ownName = '';
  let shownName = '';
  function paintTitle() {
    const name = shownName || ownName || FILE_NAME || 'Book';
    document.title = name;
    $('doc-title').textContent = name;
  }
  function watchTitle() {
    try {
      if (window.__bfp && window.__bfp.onTitle) {
        window.__bfp.onTitle(t => { shownName = String(t || '').trim(); paintTitle(); });
        return;
      }
    } catch (_) { /* try again */ }
    setTimeout(watchTitle, 300);
  }
  let refreshTimer = null;
  function tellAnnotator() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      try { window.__bfp && window.__bfp.refresh && window.__bfp.refresh(); } catch (_) { /* not the render's business */ }
    }, 250);
  }

  // ---- storage (best effort: a hint, never a state) ---------------------------
  const store = {
    get(key) {
      return new Promise(resolve => {
        try { chrome.storage.local.get(key, r => resolve(r ? r[key] : undefined)); } catch (_) { resolve(undefined); }
      });
    },
    set(key, val) { try { chrome.storage.local.set({ [key]: val }); } catch (_) { /* a hint */ } },
  };

  // ---- the place, shared with the companion (and so with every other device) -------------------------
  // The companion keeps ONE place per book (GET/POST /library-place); this browser's own remembers it too, and Epub.placeWins decides which a
  // book opens at. Best effort: reading never waits for the companion for long, and a failure is simply no shared place.
  const SHARED_WAIT_MS = 1500, SHARED_SAVE_MS = 2000;
  const ask = msg => new Promise(resolve => {
    let done = false; const fin = v => { if (!done) { done = true; resolve(v); } };
    try { chrome.runtime.sendMessage({ ...msg, page_url: ident }, r => { void chrome.runtime.lastError; fin(r || null); }); } catch (_) { fin(null); }
    setTimeout(() => fin(null), SHARED_WAIT_MS);
  });
  async function sharedGet() {
    const r = await ask({ t: 'api', method: 'GET', path: '/library-place?url=' + encodeURIComponent(ident) });
    return r && r.ok && r.data && r.data.place ? r.data.place : (r && r.place ? r.place : null);
  }
  let sharedTimer = null, moved = false;
  function sharedSave() {
    if (sharedTimer) { clearTimeout(sharedTimer); sharedTimer = null; }
    if (!moved || !sections.length) return;
    const p = positionNow();
    ask({ t: 'api', method: 'POST', path: '/library-place', body: { url: ident, section: p.chapter + 1, frac: Math.round(p.frac * 10000) / 10000 } });
  }

  // ---- bytes ------------------------------------------------------------------
  function readLocalFile(url) {
    return new Promise(resolve => {
      let xhr;
      try { xhr = new XMLHttpRequest(); } catch (_) { resolve(null); return; }
      xhr.open('GET', url);
      xhr.responseType = 'arraybuffer';
      xhr.onload = () => resolve(xhr.response && xhr.response.byteLength ? xhr.response : null);
      xhr.onerror = () => resolve(null);
      try { xhr.send(); } catch (_) { resolve(null); }
    });
  }
  async function fetchBytes(url) {
    if (/^file:/i.test(url)) {
      const allowed = await new Promise(resolve => {
        try { chrome.extension.isAllowedFileSchemeAccess(a => resolve(!!a)); } catch (_) { resolve(null); }
      });
      if (allowed !== null) store.set('bfp:file-access', !!allowed);
      if (allowed === false) throw new Error('Local books at a file address need “Allow access to file URLs” — brave://extensions → Botference Discuss → Details → toggle it on. (Or choose the file here instead: that needs no permission.)');
      const b = await readLocalFile(url);
      if (!b) throw new Error('That file could not be read. If it is still there, “Allow access to file URLs” may be off.');
      return b;
    }
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error('The server answered ' + r.status + '.');
    return r.arrayBuffer();
  }

  // ---- the flow ---------------------------------------------------------------
  function fail(msg) {
    if (modes.mode !== 'failed') modes.move('failed');
    delete docEl.dataset.progress;
    $('doc-title').textContent = FILE_NAME || 'Could not open';
    notice(esc(msg));
  }

  async function open(source, name) {
    FILE_NAME = name || FILE_NAME;
    modes.move('opening');
    clearNotice();
    docEl.dataset.progress = 'Reading the file…';
    let bytes;
    try { bytes = typeof source === 'string' ? await fetchBytes(source) : await source.arrayBuffer(); }
    catch (e) { fail((e && e.message) || 'The file could not be read.'); return; }
    modes.move('parsing');
    docEl.dataset.progress = 'Opening the book…';
    await new Promise(r => setTimeout(r, 0));
    try { book = Epub.readBook(new Uint8Array(bytes), { fflate: window.fflate, DOMParser }); }
    catch (e) { fail(e && e.drm ? e.message : 'This does not look like a readable EPUB (' + ((e && e.message) || 'unknown error') + ').'); return; }
    if (SRC && /^https?:/i.test(SRC)) {
      const a = $('save');
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/epub+zip' }));
      a.download = (FILE_NAME || 'book').replace(/\.epub$/i, '') + '.epub';
      a.hidden = false;
    }
    modes.move('rendering');
    try { await render(); } catch (e) { fail('The book opened but could not be laid out (' + ((e && e.message) || 'error') + ').'); return; }
    await finish();
  }

  function assetUrl(path) {
    if (blobUrls.has(path)) return blobUrls.get(path);
    const bytes = book.files.get(path);
    const type = Epub.mimeOf(path);
    let url = '';
    if (bytes && type) url = URL.createObjectURL(new Blob([bytes], { type }));
    blobUrls.set(path, url);
    return url;
  }

  async function render() {
    const n = book.meta.spine.length;
    const done = [];
    for (let i = 0; i < n; i++) {
      docEl.dataset.progress = 'Laying out the book… ' + (i + 1) + ' of ' + n;
      const d = book.doc(i);
      done.push(d ? Epub.sanitizeChapter(d, { document, index: i, path: book.meta.spine[i].href,
        assetUrl, spineIndex: book.spineIndex }) : null);
      if (i % 4 === 3) await new Promise(r => setTimeout(r, 0));
    }
    chapters = Epub.chapterList(book.meta.spine, book.toc, i => done[i] && done[i].heading);
    docEl.textContent = '';
    delete docEl.dataset.progress;
    sections = done.map((c, i) => {
      let el = c && c.root;
      if (!el) {
        el = document.createElement('section');
        el.id = 'bk' + i;
        el.setAttribute('data-bfp-chapter', String(i));
        el.setAttribute('data-bfp-href', book.meta.spine[i].href);
        el.className = 'bfp-chapter';
      }
      docEl.appendChild(el);
      return el;
    });
    window.__BFP_BOOK_TEXT = () => done.map(c => (c ? c.text : '')).join(' ');
  }

  async function sha256Hex(s) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
    return Array.from(new Uint8Array(d)).map(b => (b < 16 ? '0' : '') + b.toString(16)).join('');
  }

  // The pictures inside the book that agents may be shown (epub.js chooseFigures,
  // under the adapter's BOOK_FIGURE_* limits): the map the snapshot names them
  // by (zip path → file name) and the list the companion is sent.
  async function pickFigures() {
    const A = Adapters || {};
    const items = Array.from(docEl.querySelectorAll('img[data-bfp-asset]'))
      .map(im => ({ path: im.getAttribute('data-bfp-asset'), bytes: book.files.get(im.getAttribute('data-bfp-asset')) }));
    const chosen = await Epub.chooseFigures(items, async b => {
      const d = await crypto.subtle.digest('SHA-256', b);
      return Array.from(new Uint8Array(d)).map(x => (x < 16 ? '0' : '') + x.toString(16)).join('');
    }, { types: A.BOOK_FIGURE_TYPES, min: A.BOOK_FIGURE_MIN_BYTES, max: A.BOOK_FIGURE_MAX_BYTES,
      count: A.BOOK_FIGURES_MAX_COUNT, total: A.BOOK_FIGURES_MAX_TOTAL });
    const map = {};
    chosen.forEach(f => { map[f.path] = f.name; });
    return { map, list: chosen.filter(f => f.bytes) };
  }

  // The book's own cover picture, sent with the save so the Library has it without the file being copied anywhere (epub.js coverOf).
  function bookCover() {
    try { return Epub.coverOf(book, { max: (Adapters || {}).BOOK_COVER_MAX_BYTES }); } catch (_) { return null; }
  }

  async function finish() {
    const m = book.meta;
    ownName = m.title || (FILE_NAME || '').replace(/\.epub$/i, '').replace(/[_+]+/g, ' ').trim();
    paintTitle();
    const id = await Epub.bookIdentity(m, { sha256Hex, textOf: window.__BFP_BOOK_TEXT });
    if (!id.ident) { fail('This book has no text to read, so it cannot be filed.'); return; }
    ident = id.ident;
    // marks: where a file holds several contents entries, the ids to tell them apart
    const marks = {};
    chapters.forEach(c => {
      const list = book.marks.get(c.href);
      if (!list) return;
      const ok = list.map(e => ({ id: 'bk' + c.index + '-' + e.frag.replace(/\s+/g, '_'), title: e.title }))
        .filter(e => document.getElementById(e.id));
      if (ok.length) marks[c.index] = ok;
    });
    let figs = { map: {}, list: [] };
    try { figs = await pickFigures(); } catch (e) { console.warn('[botference] the figures were not read:', (e && e.message) || e); }
    window.__BFP_BOOK = { title: m.title || ownName, authors: m.authors, authorLine: m.authorLine, identifier: id.key || '',
      published: m.published, file: FILE_NAME, figures: figs.map,
      chapters: chapters.map(c => ({ index: c.index, href: c.href, title: c.title })), marks };
    window.__BFP_BOOK_TITLE = m.title || ownName;
    window.__BFP_BOOK_IDENT = ident;
    window.__BFP_BOOK_CURRENT = 0;
    buildToc();
    wireReading();
    modes.move('ready');
    $('doc-meta').textContent = (m.authorLine ? m.authorLine + ' · ' : '') + chapters.length + ' chapters';
    try { await loadScripts(['../vendor/katex/katex.min.js', '../anchor.js', '../config.js', '../tkgrammar.js', '../docnotes.js', '../drawer.js', '../content.js'].map(asset)); }
    catch (e) { console.warn('[botference] the annotator did not load:', (e && e.message) || e); }
    watchTitle();
    await restore();
    tellAnnotator();
    // The book is saved (record, figures, text) because it was OPENED, not
    // because the reader commented: agents asked about it later find it in the
    // library. Not awaited — reading never waits on the companion — and a
    // failure is the next opening's retry (content.js saveBook).
    try {
      if (window.__bfp && window.__bfp.saveBook) {
        window.__BFP_BOOK_SAVED = window.__bfp.saveBook(figs.list, bookCover())
          .catch(e => ({ saved: false, reason: String((e && e.message) || e) }));
      }
    } catch (_) { /* the book is still readable */ }
  }

  // ---- contents, prev/next, position -----------------------------------------
  const targetOf = e => {
    const j = book.spineIndex(e.path);
    if (j < 0) return '';
    return 'bk' + j + (e.frag ? '-' + e.frag.replace(/\s+/g, '_') : '');
  };
  function buildToc() {
    const list = $('toc-list');
    list.textContent = '';
    const entries = book.toc.length
      ? book.toc.map(e => ({ title: e.title, level: e.level, id: targetOf(e), chapter: book.spineIndex(e.path) }))
      : chapters.map(c => ({ title: c.title, level: 0, id: 'bk' + c.index, chapter: c.index }));
    for (const e of entries) {
      if (!e.id) continue;
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = e.title;
      b.style.setProperty('--lvl', String(Math.min(e.level, 4)));
      b.dataset.chapter = String(e.chapter);
      b.addEventListener('click', () => { closeToc(); goTo(e.id); });
      li.appendChild(b);
      list.appendChild(li);
    }
    $('toc-open').hidden = false;
    $('prev').hidden = false;
    $('next').hidden = false;
  }
  function openToc() { $('toc').hidden = false; $('scrim').hidden = false; }
  function closeToc() { $('toc').hidden = true; $('scrim').hidden = true; }
  function goTo(id) {
    const el = document.getElementById(id) || document.getElementById(String(id).replace(/-.*$/, ''));
    if (el) el.scrollIntoView({ block: 'start' });
  }

  const sectionTop = el => el.getBoundingClientRect().top + window.scrollY;
  function currentChapter() {
    const y = window.scrollY + window.innerHeight * 0.3;
    let cur = 0;
    for (let i = 0; i < sections.length; i++) { if (sectionTop(sections[i]) <= y) cur = i; else break; }
    return cur;
  }
  function positionNow() {
    const i = currentChapter();
    const el = sections[i];
    const h = Math.max(1, el.offsetHeight);
    return { chapter: i, frac: Math.min(1, Math.max(0, (window.scrollY + window.innerHeight * 0.3 - sectionTop(el)) / h)) };
  }
  let saveTimer = null;
  let ticking = false;
  function onScroll() {
    if (!sections.length) return;
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        const i = currentChapter();
        window.__BFP_BOOK_CURRENT = i;
        const c = chapters[i];
        $('doc-meta').textContent = (book.meta.authorLine ? book.meta.authorLine + ' · ' : '') +
          'chapter ' + (i + 1) + ' of ' + chapters.length + (c ? ' · ' + c.title : '');
        document.querySelectorAll('#toc-list button').forEach(b => {
          if (b.dataset.chapter === String(i)) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
        });
      });
    }
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const map = await store.get(POS_KEY);
      store.set(POS_KEY, Epub.rememberPosition(map, ident, positionNow(), Date.now()));
      // (the shared place is written only after the reader has moved it themselves: opening a book must not make its place "newest")
      if (moved) { if (sharedTimer) clearTimeout(sharedTimer); sharedTimer = setTimeout(sharedSave, SHARED_SAVE_MS); }
    }, 500);
  }
  function step(by) {
    const i = Math.max(0, Math.min(sections.length - 1, currentChapter() + by));
    sections[i].scrollIntoView({ block: 'start' });
  }
  async function restore() {
    const map = await store.get(POS_KEY);
    const local = map && ident ? map[ident] : null;
    const p = Epub.placeWins(local, await sharedGet(), sections.length);
    if (!p) { onScroll(); return; }
    const apply = () => {
      const el = sections[p.chapter];
      window.scrollTo(0, Math.max(0, sectionTop(el) + p.frac * el.offsetHeight - window.innerHeight * 0.3));
    };
    apply();
    const placed = window.scrollY;
    onScroll();
    // images above lazily change heights: once more, but only if the reader
    // has not moved in the meantime
    setTimeout(() => { if (Math.abs(window.scrollY - placed) < 3) apply(); }, 700);
  }
  function wireReading() {
    window.addEventListener('scroll', onScroll, { passive: true });
    for (const ev of ['pointerdown', 'touchstart', 'wheel', 'keydown']) window.addEventListener(ev, () => { moved = true; }, { passive: true, capture: true });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') sharedSave(); });
    window.addEventListener('pagehide', sharedSave);
    $('toc-open').addEventListener('click', openToc);
    $('scrim').addEventListener('click', closeToc);
    $('prev').addEventListener('click', () => step(-1));
    $('next').addEventListener('click', () => step(1));
    window.addEventListener('keydown', e => { if (e.key === 'Escape') closeToc(); });
    // links inside the book: the page already has every chapter, so a link is a scroll
    docEl.addEventListener('click', e => {
      const a = e.target && e.target.closest && e.target.closest('a[href^="#bk"]');
      if (!a) return;
      e.preventDefault();
      goTo(decodeURIComponent(a.getAttribute('href').slice(1)));
    });
  }

  // ---- type size --------------------------------------------------------------
  function setSize(px) {
    const v = Math.max(14, Math.min(30, px));
    document.documentElement.style.setProperty('--fs', v + 'px');
    try { localStorage.setItem(SIZE_KEY, String(v)); } catch (_) { /* a hint */ }
    return v;
  }
  function wireSize() {
    let v = 0;
    try { v = Number(localStorage.getItem(SIZE_KEY)) || 0; } catch (_) { v = 0; }
    if (v) setSize(v);
    const cur = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--fs')) || 19;
    $('size-down').addEventListener('click', () => setSize(cur() - 1));
    $('size-up').addEventListener('click', () => setSize(cur() + 1));
  }

  // ---- the chooser ------------------------------------------------------------
  function wireChooser() {
    const take = file => {
      if (!file) return;
      // `ready` has no way out (the identity is decided once per page load):
      // another book is another tab. Anything but choose or ready is busy.
      if (modes.is('ready')) { window.open(location.pathname, '_blank'); return; }
      if (modes.is('failed')) modes.move('choose');
      if (modes.is('choose')) open(file, file.name);
    };
    $('file').addEventListener('change', e => take(e.target.files && e.target.files[0]));
    window.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
    window.addEventListener('dragleave', () => document.body.classList.remove('dragging'));
    window.addEventListener('drop', e => {
      e.preventDefault();
      document.body.classList.remove('dragging');
      take(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
    });
    $('url-form').addEventListener('submit', e => {
      e.preventDefault();
      const u = $('url').value.trim();
      if (/^(?:https?|file):\/\/\S/i.test(u)) location.href = location.pathname + '?src=' + encodeURIComponent(u);
      else notice('Type an address that starts with https:// or file:///.');
    });
  }

  // ---- boot -------------------------------------------------------------------
  async function boot() {
    wireSize();
    try { await loadScripts([asset('../adapters.js'), asset('../vendor/fflate/fflate.min.js'), asset('epub.js')]); }
    catch (e) { $('doc-title').textContent = 'Could not start the viewer'; notice('Part of the extension failed to load (reload it, then try again).'); return; }
    Adapters = window.BFPAdapters;
    Epub = window.BFPEpub;
    modes = Epub.createModes(m => { document.body.dataset.mode = m; });
    document.body.dataset.mode = modes.mode;
    wireChooser();
    const hit = Adapters.bookViewerSrc(location.href);
    SRC = (hit && hit.src) || '';
    if (!SRC) return;                                        // choose: waiting for a file
    try { FILE_NAME = decodeURIComponent(new URL(SRC).pathname.split('/').filter(Boolean).pop() || ''); } catch (_) { FILE_NAME = ''; }
    paintTitle();
    await open(SRC, FILE_NAME);
  }
  // for the tests: which mode, and where the reader is
  window.__BFP_EPUB = {
    get mode() { return modes && modes.mode; },
    get ready() { return !!modes && modes.is('ready'); },
    goTo,
    position: () => (sections.length ? positionNow() : null),
    get ident() { return ident; },
  };
  boot();
})();
