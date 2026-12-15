// adapters.js — site adapters for the Botference Web Annotator.
//
// The extension assumes a static article: real text nodes to extract, real
// text nodes to wrap in <mark>. Some sites are not that. Google Docs paints
// its document to a <canvas>, so there is nothing to extract and nothing to
// highlight — and the bots cannot fetch the url themselves either (auth + an
// app shell rather than the document).
//
// An adapter is the per-site answer to those two questions:
//
//   { name,                         // for logs/tests only
//     capabilities: { highlights,   // false ⇒ no selection pill, no painting
//                     strike,       // true ⇒ the pill gets Adobe's second tool
//                                   //   (a strikeout). PDFs only.
//                     textFallback,// false ⇒ '' from articleText() means "no
//                                   //   text", never "scrape the DOM instead"
//                     reportOrphans },// false ⇒ a lost anchor is badged here
//                                   //   and never POSTed to /orphan
//     identityHref,                 // WHICH PAGE this is, when the address bar
//                                   //   is not it (the PDF viewer). '' ⇒ the
//                                   //   ordinary rule (canonical, else location)
//     site,                         // where it files, when the identity has no
//                                   //   hostname worth the name (a local PDF is
//                                   //   'local pdf', never 'sha256'). '' ⇒ the
//                                   //   identity's hostname, as always
//     fileName,                     // the file on disk this came out of, if any
//                                   //   — recorded for the reader, never a path
//     title(),                      // '' ⇒ fall back to the generic headline
//     articleText(),                // Promise<string>; '' ⇒ generic extraction
//     snapshotHtml(),               // string or Promise<string>; '' ⇒ content.js
//                                   //   clones the article itself — UNLESS the
//                                   //   adapter defines this at all, in which
//                                   //   case '' means "no snapshot" (gdocs: the
//                                   //   DOM is menus, never the document)
//     pageOf(node),                 // 0 ⇒ this anchor has no page number
//     docx() }                      // Promise<base64>; optional attachment
//                                   // ('' = nothing to attach, never an error)
//
// `pick(url, env)` walks the registry and returns the first adapter whose
// match hits, or null for "this is an ordinary page" — content.js then uses
// its own extraction with { highlights: true }. Adding Notion or Office later
// means one entry in REGISTRY and nothing else.
//
// Not every adapter replaces the page. The preloaded-state adapters (Condé
// Nast, the New York Times) keep highlights on and only answer "what is the
// whole text": the site draws part of the article and keeps all of it in an
// inline script, which they parse. Their '' always means "do the ordinary
// thing" — for the snapshot too (see SPEC, 2026-10-15).
//
// The hard parts are deliberately pure so they run in node:
// gdocsId · gdocsScope · gdocsExportUrl · gdocsExportUrls · accountFromUrls ·
// stripDocsSuffix · cleanExport · looksHtml · looksZip · bytesToBase64 ·
// b64Size (see test/adapters.test.mjs).
// Everything that touches the world arrives through `env`
// ({request, send, fetch, documentTitle, accountUrls}), which defaults to the
// real globals.
//
// ── WHO ACTUALLY MAKES THE REQUEST ─────────────────────────────────────────
// The background service worker, not this script. A content script's fetch is
// issued in the PAGE's context in Chromium: it rides the page's
// `connect-src`, and Google Docs ships a strict CSP that blocks
// docs.google.com/…/export outright — silently, as a network error. The worker
// has host_permissions for docs.google.com, no page CSP, and the user's
// cookies, so the export goes out from there via {t:'gdocs-export', url}
// (see background.js's contract block). A direct fetch() stays as the
// fallback for any world without the worker — the harness, and node.
//
// An adapter that fails says why on `lastError` (every attempt: status code
// and a peek at the body, joined). content.js logs it and — on a site whose
// text is not in the DOM at all — warns the user, because scraping the app's
// chrome instead would send menu bars to the bots as "the document".
//
// UMD-lite, exactly like anchor.js: `module.exports` under CommonJS (node
// tests), `window.BFPAdapters` in the page. Loaded before content.js in the
// manifest and in test/harness.html.
(function (root) {
  'use strict';

  // ---- pure core ---------------------------------------------------------

  // https://docs.google.com/document/d/<id>/edit?tab=t.0#heading=h.x
  // …and BOTH account-scoped forms a second signed-in profile produces:
  //   docs.google.com/document/u/1/d/<id>/edit   (the Docs app's own links)
  //   docs.google.com/u/1/document/d/<id>/edit   (links out of Drive)
  const GDOCS_URL = /^https?:\/\/docs\.google\.com\/(?:u\/(\d+)\/)?document\/(?:u\/(\d+)\/)?d\/([A-Za-z0-9_-]{8,})(?:[/?#]|$)/;

  const gdocsMatch = url => GDOCS_URL.exec(String(url == null ? '' : url).trim());

  // The document id, or null when this is not a Google Doc (a Sheet, a Drive
  // folder, any other site).
  function gdocsId(url) {
    const m = gdocsMatch(url);
    return m ? m[3] : null;
  }

  // Which signed-in account this tab is scoped to — and where the /u/<n>/ sat,
  // because both spellings above are real and each is one Google itself
  // served. {n:'1', where:'pre'|'post'}, or null for an unscoped url.
  function gdocsScope(url) {
    const m = gdocsMatch(url);
    if (!m) return null;
    if (m[1] != null) return { n: m[1], where: 'pre' };
    if (m[2] != null) return { n: m[2], where: 'post' };
    return null;
  }

  // The plain-text export of a doc, ON THE SAME ACCOUNT AS THE PAGE — fetched
  // with the user's own session, which is the whole point: the bots never can.
  //
  // The account prefix is not cosmetic. The bare /document/d/<id>/export is
  // served by the DEFAULT account (u/0); when the doc belongs to a second
  // profile that url does not 404, it answers 200 with an account chooser —
  // the silent failure that put Docs UI junk in the bots' context. Echoing the
  // page's own /u/<n>/ back keeps the request on the session that can read it.
  //
  // No `&id=` rider: on this route the id is already in the path (the `?id=`
  // form belongs to the older /document/export endpoint), and one url is one
  // fewer thing to be wrong.
  //
  // `format` is 'txt' (the prose the bots read) or 'docx' (the same document as
  // a zip, which is the ONLY way the doc's own comment threads travel — a txt
  // export drops them entirely). Anything else is treated as txt rather than
  // put on the wire: this url is validated again in background.js and a typo
  // must not become a request.
  const FORMATS = { txt: 1, docx: 1 };
  function gdocsExportUrl(id, scope, format) {
    const eid = encodeURIComponent(String(id));
    const fmt = FORMATS[format] ? format : 'txt';
    const n = scope && /^\d+$/.test(String(scope.n)) ? String(scope.n) : null;
    if (n === null) return 'https://docs.google.com/document/d/' + eid + '/export?format=' + fmt;
    if (scope.where === 'pre') return 'https://docs.google.com/u/' + n + '/document/d/' + eid + '/export?format=' + fmt;
    return 'https://docs.google.com/document/u/' + n + '/d/' + eid + '/export?format=' + fmt;
  }

  // ---- which account, when the url does not say --------------------------
  //
  // The live failure after the scoping fix: page urls with NO /u/<n>/ in them
  // at all, on a machine with several signed-in Google accounts. The account
  // there is chosen by COOKIE, not by url, so the doc can belong to a
  // non-default account while every url on screen looks unscoped. `authuser=N`
  // is the query-string equivalent of /u/N/ and overrides that cookie.
  //
  // Two ways to find N, cheapest first:
  //   1. ask the page. Docs writes its own account into its own chrome: the
  //      home button links to /document/u/<n>/, and the account widgets carry
  //      ?authuser=<n>. Those are written by the app for the account it is
  //      signed in as — exactly the number the bare export url is missing.
  //   2. failing that, cascade 0..4 and keep the first answer that is a
  //      document rather than a chooser.
  const AUTHUSER_IN_QUERY = /[?&]authuser=(\d{1,3})(?:&|$)/;
  const ACCOUNT_IN_PATH = /^(?:https?:\/\/docs\.google\.com)?\/(?:u\/(\d{1,3})\/|document\/u\/(\d{1,3})\/)/;

  // First account index any of these urls admits to, or null. Pure: the DOM
  // walk that collects the urls lives in `env.accountUrls`.
  function accountFromUrls(urls) {
    for (const raw of urls || []) {
      const s = String(raw == null ? '' : raw);
      const q = AUTHUSER_IN_QUERY.exec(s);
      if (q) return q[1];
      const p = ACCOUNT_IN_PATH.exec(s);
      if (p) return p[1] != null ? p[1] : p[2];
    }
    return null;
  }

  // 0..4 covers every account a person is plausibly signed into at once; each
  // attempt is one cheap GET on a route the background worker validates.
  const AUTHUSER_MAX = 4;
  // the primary (what the page url itself says) plus that cascade
  const EXPORT_URL_MAX = 2 + AUTHUSER_MAX;

  const withAuthuser = (id, n, format) =>
    gdocsExportUrl(id, null, format) + '&authuser=' + encodeURIComponent(String(n));

  // Every export url worth trying, in the order to try them: what the page url
  // says first (it is the only one that can be RIGHT rather than guessed),
  // then the page's own hint, then the cascade. Deduped, capped, deterministic.
  function gdocsExportUrls(id, scope, hint, format) {
    const out = [];
    const push = u => { if (u && out.indexOf(u) === -1 && out.length < EXPORT_URL_MAX) out.push(u); };
    push(gdocsExportUrl(id, scope, format));
    if (hint != null && /^\d{1,3}$/.test(String(hint))) push(withAuthuser(id, hint, format));
    for (let n = 0; n <= AUTHUSER_MAX; n++) push(withAuthuser(id, n, format));
    return out;
  }

  // "Q3 narrative - Google Docs" → "Q3 narrative". Only a real trailing
  // suffix is removed; a document actually called "Notes on Google Docs"
  // keeps its name.
  const DOCS_SUFFIX = /\s*[-–—]\s*Google\s+Docs\s*$/i;
  function stripDocsSuffix(title) {
    return String(title == null ? '' : title).replace(DOCS_SUFFIX, '').trim();
  }

  // The companion caps the first-turn context at 6000 chars server-side; we
  // send up to this and let it cap, so a longer window costs no client change.
  const TEXT_LIMIT = 12000;

  // Export bodies arrive with a UTF-8 BOM and CRLF line endings; blank runs
  // are the doc's own paragraph spacing and are worth keeping (the text is
  // read by a model, not laid out), but three or more do nothing.
  function cleanExport(text, limit) {
    let s = String(text == null ? '' : text);
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    s = s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    // the cut itself can land on a paragraph break — never send the dangle
    return s.slice(0, limit || TEXT_LIMIT).trimEnd();
  }

  // How much of the export the SNAPSHOT keeps. TEXT_LIMIT is the inline slice a
  // turn carries; the snapshot is the file the bots are told to read for the
  // rest, so it must be the whole document, not the same slice again. Bounded
  // only by what the wire and the companion's sanitizer accept (background.js
  // caps the export at 300k chars; sanitize.mjs at 2MB of HTML).
  const FULL_LIMIT = 300000;

  // What a phone reads at /a/<pageKey>, and what the bots READ for the parts of
  // a long doc the inline slice stopped short of. The DOM of a Docs tab is
  // menus over a canvas, so content.js's clone-the-article snapshot would be —
  // and until this existed, was — a copy of "File Edit View Insert…" handed to
  // the bots as "the full text of this page". The export is the document; one
  // <p> per line, because the txt export puts each paragraph on its own line.
  const escDoc = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  function gdocsSnapshotHtml(text) {
    const lines = String(text == null ? '' : text).split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return '';
    return '<section>' + lines.map(l => '<p>' + escDoc(l) + '</p>').join('') + '</section>';
  }
  // A snapshot asked for within this window of a successful export reuses it
  // rather than fetching the same document twice in one breath (the first
  // mention snapshots, then reads the text, then snapshots again).
  const SNAPSHOT_REUSE_MS = 5000;

  // A signed-out, permission-denied or WRONG-ACCOUNT export comes back 200
  // with a page in it: a login form, an account chooser, an error shell. The
  // export of a real document is text/plain and never opens with a tag, so
  // anything that does is a failure whatever the status line claimed.
  //
  // Deliberately blunt — a leading '<' anywhere is enough, and <html appearing
  // early is enough — because the cost of misreading a doc that genuinely
  // starts with '<' is one visible warning, while the cost of missing a
  // chooser is a burned first turn nobody was told about.
  const OPENS_AS_MARKUP = /^\s*</;
  const HAS_HTML_TAG = /<html[\s>/]|<!doctype\s+html/i;
  function looksHtml(body) {
    let s = String(body == null ? '' : body);
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return OPENS_AS_MARKUP.test(s) || HAS_HTML_TAG.test(s.slice(0, 4096));
  }

  // ---- the .docx export (the doc's own comment threads) -------------------
  //
  // A txt export is prose only: every comment, reply and suggestion in the
  // document is dropped. The .docx of the same document is a zip that carries
  // them, so a mention on a Google Doc sends BOTH — the text for reading and
  // the zip for the companion to pull comments out of. Bytes, not text: the
  // body is binary and any string round-trip would corrupt it.
  //
  // 6MB of zip is already an enormous document; past that the attachment is
  // dropped silently rather than made into the reason a message would not send.
  const DOCX_MAX = 6 * 1024 * 1024;

  // A zip — and therefore plausibly a .docx — always opens "PK\x03\x04".
  // A chooser or a sign-in page opens '<', which is exactly what this rejects.
  function looksZip(bytes) {
    if (!bytes || bytes.length < 4) return false;
    return bytes[0] === 0x50 && bytes[1] === 0x4b &&
      (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
  }
  // …and the same test on an already-encoded body: 'UEsD' is the base64 of
  // "PK\x03", so the signature survives the encoding the background hands back.
  const B64_ZIP = /^UEsD/;
  // how many bytes a base64 string stands for, without decoding it
  function b64Size(s) {
    const t = String(s == null ? '' : s).replace(/[\r\n]/g, '');
    if (!t) return 0;
    let pad = 0;
    if (t.endsWith('==')) pad = 2; else if (t.endsWith('=')) pad = 1;
    return Math.max(0, Math.floor(t.length * 3 / 4) - pad);
  }

  // Chunked so a multi-megabyte document cannot blow the argument limit of
  // String.fromCharCode (the naive apply(...bytes) dies around 100k).
  const B64_CHUNK = 0x8000;
  function bytesToBase64(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let s = '';
    for (let i = 0; i < b.length; i += B64_CHUNK) {
      s += String.fromCharCode.apply(null, b.subarray(i, i + B64_CHUNK));
    }
    // btoa is present in browsers, in MV3 workers and in node ≥16
    return typeof btoa === 'function' ? btoa(s) : Buffer.from(b).toString('base64');
  }

  // enough of a failed body to recognise it in a console line, on one line
  const peek = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 80);
  // …and enough of a url: the ids are 40+ chars of noise in a log line
  const shortUrl = u => String(u == null ? '' : u).replace(/\/d\/[^/]+\//, '/d/…/');

  // ---- transport ----------------------------------------------------------
  // One attempt, normalised to {ok, status, contentType, text, error, via}
  // whatever carried it. Two transports, tried in this order:
  //
  //   'page'  fetch() from the content script with credentials:'same-origin'.
  //           THE ONE THAT WORKS, and the mode matters more than anything else
  //           in this file. /export does not serve the document itself: it
  //           302s to doc-XX-XX-docstext.googleusercontent.com with a `dat=`
  //           auth token in the query, and THAT response carries
  //           `Access-Control-Allow-Origin: *`. A wildcard ACAO is illegal for
  //           a credentialed request, so credentials:'include' made the browser
  //           reject the redirect and the fetch threw "Failed to fetch" —
  //           which is precisely how a private doc silently produced no text.
  //           'same-origin' still sends cookies on the FIRST hop
  //           (docs.google.com — same origin as the page, and that is what
  //           authorises minting the tokened url), and omits them on the
  //           cross-origin hop, where the `dat=` token is the authorisation
  //           and the wildcard is then perfectly legal.
  //
  //   'background'  {t:'gdocs-export'} to the service worker (contract in
  //           background.js). Cookies must be 'include' there — the worker's
  //           origin is the extension, so 'same-origin' would send none at all
  //           — and CORS is satisfied by host_permissions, which is why they
  //           list googleusercontent.com as well as docs.google.com. Kept as
  //           the fallback for any environment where the page fetch cannot
  //           run at all (a strict page CSP: a content script's requests ride
  //           the page's connect-src in Chromium).
  //
  // `env.request` overrides both outright — that is how the tests drive it.
  const hasRuntime = () => {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime && typeof chrome.runtime.sendMessage === 'function';
    } catch { return false; }
  };

  function sendMessage(send, msg) {
    return new Promise((resolve, reject) => {
      try {
        const r = send(msg, reply => {
          const err = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) || null;
          if (err) return reject(new Error(err.message || 'sendMessage failed'));
          resolve(reply);
        });
        // a promise-returning sendMessage (some shims, and MV3 without a
        // callback) resolves through here instead
        if (r && typeof r.then === 'function') r.then(resolve, reject);
      } catch (e) { reject(e); }
    });
  }

  // an answer that means "this world has no worker for it", not "the fetch
  // failed" — the only case that may fall through to a direct fetch
  const noSuchMessage = r => !r || (r.ok === false && /unknown message|no response/i.test(String(r.error || '')));

  // The credentials mode is load-bearing on the page transport — see above.
  const PAGE_CREDENTIALS = 'same-origin';

  // an attempt that asked for BYTES rather than text — same shape, with `b64`
  // (and `size`) where `text` would be. The two lanes below produce it
  // differently: a page fetch has the ArrayBuffer, the background worker has
  // already encoded it (a service worker cannot hand a Uint8Array across
  // sendMessage without it arriving as a plain object).
  const noBytes = async () => ({ ok: false, error: 'no binary transport in this context', gone: true });

  // The transports this world actually has, in the order to try them.
  function transports(env) {
    if (env && typeof env.request === 'function') {
      return [{ name: 'given', run: env.request, bytes: env.requestBytes || noBytes }];
    }
    const out = [];
    const f = (env && env.fetch) || (typeof fetch === 'function' ? fetch : null);
    if (f) {
      out.push({ name: 'page', async bytes(url) {
        let res;
        try { res = await f(url, { credentials: PAGE_CREDENTIALS }); }
        catch (e) { return { ok: false, error: 'fetch threw: ' + peek((e && e.message) || e), gone: true }; }
        if (!res) return { ok: false, error: 'no response', gone: true };
        const contentType = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
        if (!res.ok) return { ok: false, status: res.status, contentType, error: 'HTTP ' + (res.status == null ? '?' : res.status) };
        if (typeof res.arrayBuffer !== 'function') {
          return { ok: false, status: res.status, contentType, error: 'this response cannot give bytes', gone: true };
        }
        let buf;
        try { buf = await res.arrayBuffer(); }
        catch (e) { return { ok: false, status: res.status, contentType, error: 'the body did not read: ' + peek((e && e.message) || e) }; }
        const bytes = new Uint8Array(buf || 0);
        return { ok: true, status: res.status == null ? 200 : res.status, contentType, bytes, size: bytes.length };
      }, async run(url) {
        let res;
        try { res = await f(url, { credentials: PAGE_CREDENTIALS }); }
        catch (e) { return { ok: false, error: 'fetch threw: ' + peek((e && e.message) || e) }; }
        if (!res) return { ok: false, error: 'no response' };
        const contentType = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
        let text = '';
        try { text = await res.text(); }
        catch (e) { return { ok: false, status: res.status, contentType, error: 'the body did not read: ' + peek((e && e.message) || e) }; }
        if (!res.ok) return { ok: false, status: res.status, contentType, text, error: 'HTTP ' + (res.status == null ? '?' : res.status) };
        return { ok: true, status: res.status == null ? 200 : res.status, contentType, text };
      } });
    }
    const send = (env && env.send) || (hasRuntime() ? chrome.runtime.sendMessage.bind(chrome.runtime) : null);
    if (send) {
      out.push({ name: 'background', async bytes(url) {
        let r = null;
        try { r = await sendMessage(send, { t: 'gdocs-export', url, want: 'bytes' }); }
        catch (e) { return { ok: false, error: 'the background did not answer: ' + peek((e && e.message) || e), gone: true }; }
        if (noSuchMessage(r)) return { ok: false, error: 'this build has no gdocs-export worker', gone: true };
        if (r.ok && r.b64) return { ok: true, status: r.status || 200, contentType: r.contentType || '', b64: String(r.b64), size: b64Size(r.b64) };
        if (r.ok) return { ok: false, status: r.status, contentType: r.contentType || '', error: 'the worker returned no bytes', gone: true };
        return { ok: false, status: r.status, contentType: r.contentType || '',
                 error: r.error || 'the background could not fetch it' };
      }, async run(url) {
        let r = null;
        try { r = await sendMessage(send, { t: 'gdocs-export', url }); }
        catch (e) { return { ok: false, error: 'the background did not answer: ' + peek((e && e.message) || e), gone: true }; }
        if (noSuchMessage(r)) return { ok: false, error: 'this build has no gdocs-export worker', gone: true };
        if (r.ok) return { ok: true, status: r.status || 200, contentType: r.contentType || '', text: String(r.text || '') };
        return { ok: false, status: r.status, contentType: r.contentType || '',
                 text: r.text || r.peek || '', error: r.error || 'the background could not fetch it' };
      } });
    }
    if (!out.length) {
      out.push({ name: 'none', run: async () => ({ ok: false, error: 'no transport in this context' }), bytes: noBytes });
    }
    for (const lane of out) if (!lane.bytes) lane.bytes = noBytes;
    return out;
  }

  // Failures worth trying another account for. A chooser (HTML) is the obvious
  // one; 401/403/404 are the same story told with a status line — this account
  // cannot see this document. Anything else (a 500, a dead network) is not
  // about WHICH account, so cascading would only make five of the same
  // mistake.
  function authShaped(r) {
    if (!r) return false;
    if (r.ok) return true;                      // ok-but-HTML is decided by the caller
    return r.status === 401 || r.status === 403 || r.status === 404;
  }

  // ---- google docs --------------------------------------------------------

  const GDOCS = {
    name: 'gdocs',
    match(url) {
      const m = gdocsMatch(url);
      return m ? { id: m[3], scope: gdocsScope(url) } : null;
    },
    create(hit, env) {
      const id = hit && hit.id !== undefined ? hit.id : hit;   // tolerate a bare id
      const scope = (hit && hit.scope) || null;
      const lanes = transports(env);
      const docTitle = (env && env.documentTitle) ||
        (() => (typeof document !== 'undefined' ? document.title : ''));
      // The page's own links, for the account hint. Capped and attribute-only:
      // this runs on every first mention and must never be a DOM crawl.
      const accountUrls = (env && env.accountUrls) || function () {
        if (typeof document === 'undefined' || !document.querySelectorAll) return [];
        const out = [];
        const nodes = document.querySelectorAll('a[href], link[href], img[src], iframe[src]');
        for (let i = 0; i < nodes.length && out.length < 40; i++) {
          const v = nodes[i].getAttribute('href') || nodes[i].getAttribute('src') || '';
          if (v && /authuser=\d|\/u\/\d{1,3}\//.test(v)) out.push(v);
        }
        return out;
      };

      const ad = {
        name: 'gdocs',
        // what sort of document a record made here IS — the companion stores it
        // and the pages list filters by it. The adapter is the only thing that
        // knows for certain, which is why it says so rather than being guessed
        // from the url afterwards.
        kind: 'gdocs',
        id,
        scope,
        // what the page url itself says — the first url tried, and the one
        // quoted in logs
        exportUrl: gdocsExportUrl(id, scope),
        usedUrl: '',      // the one that actually answered with a document
        attempts: [],     // [{url, status, why}] for the last articleText()
        // why the last articleText() came back empty — read by content.js for
        // the console line and the user-facing warning
        lastError: '',
        fullText: '',     // the whole export from the last successful read
        fullTextAt: 0,    // …and when
        // Nothing on the page is a text node, so nothing can be wrapped.
        capabilities: { highlights: false },
        title: () => stripDocsSuffix(docTitle()),
        // The snapshot is the export, never the DOM (see gdocsSnapshotHtml).
        // Async because the first snapshot of a page is asked for BEFORE its
        // first mention reads the text; a read that fails leaves '' and no
        // snapshot at all, which is honest — the turn then carries only the
        // inline slice and says nothing about a file.
        async snapshotHtml() {
          if (!ad.fullText || Date.now() - ad.fullTextAt > SNAPSHOT_REUSE_MS) {
            try { await ad.articleText(); } catch (_) { /* lastError says why */ }
          }
          return gdocsSnapshotHtml(ad.fullText);
        },
        // The ladder, in full:
        //
        //   page fetch, the url the page url implies
        //     └ HTML back? → the authuser cascade, same transport
        //   background fetch, the same ladder again
        //     └ …only reached when the page transport could not run at all
        //       (a CSP-blocked request, a fetch that threw)
        //   '' + every attempt on lastError → content.js warns the user
        //
        // Every failure still resolves to '' — but it also SAYS SO on
        // lastError, and content.js no longer papers over it with a scrape of
        // the Docs UI. On this site '' means "no context", not "use the DOM".
        // The same ladder, asking for the .docx instead — the document's own
        // comment threads, which the txt export throws away. Every failure is
        // silent by design: this is an ATTACHMENT to a message the user has
        // already hit send on, and no comment in a doc is worth refusing to
        // deliver their question over. It says why on docxError, and that is
        // the whole of its complaint.
        //
        // Fresh on every mention: comments are the fastest-moving thing on a
        // doc, and a cached zip would answer yesterday's question.
        async docx() {
          ad.docxError = '';
          ad.docxUrl = '';
          ad.docxAttempts = [];

          let hint = null;
          try { hint = accountFromUrls(accountUrls()); } catch { hint = null; }
          const urls = gdocsExportUrls(id, scope, hint, 'docx');
          ad.docxUrls = urls;

          for (const lane of lanes) {
            for (const url of urls) {
              const r = await lane.bytes(url);
              const status = r && r.status != null ? r.status : '?';
              let why = '';
              if (!r || (!r.ok && !r.error)) why = 'no response';
              else if (!r.ok) why = r.error;
              else if (r.size > DOCX_MAX) {
                // a real document, simply too big to carry — trying another
                // account would only find the same file again
                why = 'the export is ' + Math.round(r.size / 1048576) + 'MB, over the ' +
                  Math.round(DOCX_MAX / 1048576) + 'MB cap';
                ad.docxAttempts.push({ url, status, why, via: lane.name });
                break;
              } else if (!r.size) why = 'HTTP ' + status + ' with an empty body';
              else if (r.b64 ? !B64_ZIP.test(r.b64) : !looksZip(r.bytes)) {
                // the account chooser / sign-in page again, served 200
                why = 'HTTP ' + status + ' but the body is not a .docx zip — signed out, ' +
                  'or this doc belongs to another signed-in account';
              } else {
                const b64 = r.b64 || bytesToBase64(r.bytes);
                ad.docxUrl = url;
                ad.docxVia = lane.name;
                ad.docxBytes = r.size;
                return b64;
              }
              ad.docxAttempts.push({ url, status, why, via: lane.name });
              if (!authShaped(r)) break;
            }
            if (ad.docxUrl) break;
          }
          ad.docxError = ad.docxAttempts.map(a => a.via + ' ' + shortUrl(a.url) + ' → ' + a.why).join(' · ') ||
            'no export url to try';
          return '';
        },
        async articleText() {
          ad.lastError = '';
          ad.usedUrl = '';
          ad.attempts = [];

          // the page's own links know which account it is signed in as, when
          // no url on screen has a /u/<n>/ in it
          let hint = null;
          try { hint = accountFromUrls(accountUrls()); } catch { hint = null; }
          ad.hintedAccount = hint;

          const urls = gdocsExportUrls(id, scope, hint, 'txt');
          ad.exportUrls = urls;

          for (const lane of lanes) {
            for (const url of urls) {
              const r = await lane.run(url);
              const status = r && r.status != null ? r.status : '?';
              let why = '';
              if (!r || (!r.ok && !r.error)) why = 'no response';
              else if (!r.ok) why = r.error;
              else if (/text\/html/i.test(r.contentType || '') || looksHtml(r.text)) {
                // the account chooser / sign-in page, served 200
                why = 'HTTP ' + status + ' but the body is HTML — signed out, or this ' +
                  'doc belongs to another signed-in account: ' + peek(r.text);
              } else {
                const full = cleanExport(r.text, FULL_LIMIT);
                if (full) {
                  ad.usedUrl = url; ad.usedVia = lane.name;
                  ad.fullText = full; ad.fullTextAt = Date.now();
                  return full.slice(0, TEXT_LIMIT).trimEnd();
                }
                why = 'HTTP ' + status + ' with an empty body';
              }
              ad.attempts.push({ url, status, why, via: lane.name });
              // another account is only worth trying when THIS one was refused;
              // a 500 or a dead network is not a question of which account, and
              // cascading would just make the same mistake five times
              if (!authShaped(r)) break;
            }
            if (ad.usedUrl) break;
          }
          ad.lastError = ad.attempts.map(a => a.via + ' ' + shortUrl(a.url) + ' → ' + a.why).join(' · ') ||
            'no export url to try';
          return '';
        },
      };
      return ad;
    },
  };

  // ---- web PDFs -----------------------------------------------------------
  //
  // A PDF opened from the web is not a page the extension can annotate: Chrome
  // hands it to its own built-in viewer, which is another extension's document,
  // and no content script of ours will ever run there. So the extension brings
  // its own viewer (pdf/viewer.html + Mozilla PDF.js, vendored) and the
  // navigation is redirected into it — see background.js for the interception
  // and SPEC.md for what it can and cannot catch.
  //
  // That makes this adapter's FIRST job an identity one. The address bar now
  // says chrome-extension://<id>/pdf/viewer.html…, and that address is not the
  // document: it changes with the extension id, it is not what anyone would
  // share, and two machines reading the same PDF would file it twice. The
  // identity is, and stays, the ORIGINAL http(s) url — everything downstream
  // (hello, /page, /thread, /snapshot, the worker's routing table) is given it
  // by `identityHref`, exactly as gdocs owns its own identity rules.
  //
  // Its second job is text. PDF.js paints the page to a canvas and lays a
  // TEXT LAYER of absolutely-positioned spans over it — real text nodes, which
  // is what makes selection, <mark> painting and quote anchoring work
  // unchanged. This adapter reads that layer back out of the DOM (never
  // getTextContent() a second time) so that the article text, the phone
  // snapshot and the anchors are all derived from ONE string. A quote captured
  // here therefore re-locates in the snapshot on a phone, which is the only
  // reason /a/<pageKey> is worth serving for a PDF at all.
  const PDF_VIEWER_PATH = 'pdf/viewer.html';
  const PDF_PAGE_ATTR = 'data-bfp-pdf-page';
  // the marker text the viewer prints above each page, repeated verbatim in the
  // snapshot so both sides read the same string
  const pdfPageLabel = n => 'Page ' + n;

  const httpOnly = u => {
    const s = String(u == null ? '' : u).trim();
    return /^https?:\/\/[^\s]/i.test(s) ? s : null;
  };
  // A local PDF is a source too. `file:` is a document the viewer can render
  // exactly as it renders a web one — what differs is the IDENTITY, and that is
  // the next block's job, not this one's.
  const isFileUrl = u => /^file:\/\/\S/i.test(String(u == null ? '' : u).trim());
  const pdfSrcOk = u => {
    const s = String(u == null ? '' : u).trim();
    return (httpOnly(s) || (isFileUrl(s) ? s : null));
  };

  // ---- the identity of a LOCAL pdf ----------------------------------------
  //
  // A web PDF's identity is its url, and that is the whole of it. A file on
  // this disk has no such thing: `file:///Users/me/Downloads/paper.pdf` is a
  // location, not a name — move it to a shelf, rename it after reading it, sync
  // it to another Mac under a different home directory, and every comment made
  // on it is filed against an address that no longer exists.
  //
  // So a local PDF is identified by WHAT IT IS rather than where it is: the
  // SHA-256 of its bytes, written as a url-shaped pseudo-scheme
  //
  //     bfp-pdf://sha256/<64 lowercase hex>
  //
  // …which every layer already handles, because it is a url. normUrl leaves it
  // byte-identical (no query, no hash, no trailing slash), pageKey is the sha1
  // of that, and store/server/export treat identity as a string and always did.
  // `bfp:` set the precedent (store.LIBRARY_URL); this is the same trick with a
  // scheme of its own so the two can never be confused.
  //
  // What it buys, and what it costs, both stated plainly:
  //   · the same bytes anywhere on any disk are the same page — move it, rename
  //     it, keep two copies;
  //   · EDIT the file (annotate it in Preview, re-download a v2) and the bytes
  //     change, so it is a new page. The old one keeps its comments under the
  //     old hash;
  //   · the same paper read from the web and from disk are two pages, because
  //     one is identified by a url and the other by its bytes.
  // The FILE ITSELF is never read by the companion, never uploaded and never
  // stored: the snapshot a phone reads is the text extract, exactly as it is
  // for a web PDF.
  const PDF_HASH_SCHEME = 'bfp-pdf://sha256/';
  const PDF_HASH_RE = /^bfp-pdf:\/\/sha256\/[0-9a-f]{64}$/;
  const isPdfHashUrl = u => PDF_HASH_RE.test(String(u == null ? '' : u).trim());

  // ---- …and the DURABLE identity: the document's words ---------------------
  //
  // The byte hash met Adobe Acrobat and lost: Acrobat rewrites the file on
  // every save, so one sticky-note annotation re-keyed the page and orphaned
  // its chat. What the reader means by "this paper" is its TEXT — annotations,
  // form fills and metadata edits leave the page text alone — so the durable
  // identity is the SHA-256 of the extracted text, normalized:
  //
  //     bfp-pdf://text/<64 lowercase hex>
  //
  // A scan has no text to hash and keeps the byte-hash identity above. A
  // document whose text actually changed is a NEW page with a fresh chat —
  // deliberately, and with no fuzzy matching. Both spellings are legal
  // local-PDF identities everywhere (isPdfIdentUrl).
  const PDF_TEXT_SCHEME = 'bfp-pdf://text/';
  const PDF_TEXT_RE = /^bfp-pdf:\/\/text\/[0-9a-f]{64}$/;
  const isPdfTextUrl = u => PDF_TEXT_RE.test(String(u == null ? '' : u).trim());
  const isPdfIdentUrl = u => isPdfHashUrl(u) || isPdfTextUrl(u);
  const pdfTextUrl = hex => {
    const h = String(hex == null ? '' : hex).trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(h) ? PDF_TEXT_SCHEME + h : '';
  };

  // The one string the durable identity is a digest of. Built from the SAME
  // lines the snapshot and the anchors are built from (pdfLayerLines: folded,
  // trimmed, empties dropped), which is what lets the companion recompute this
  // hash from a stored snapshot and adopt an old byte-hash record. Page
  // boundaries are deliberately not part of it — the words are the identity,
  // not the pagination — and the final collapse makes the join order the only
  // thing that could vary, which the DOM walk fixes.
  function pdfNormalizedText(pages) {
    const parts = [];
    for (const p of pages || []) {
      for (const l of (p && p.lines) || []) parts.push(l);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }
  // How many words the document has, counted the way the reading log's
  // Obsidian plugin counts them (read-links-thread's countWords, and
  // export.mjs's): a run of letters or digits, with apostrophes and hyphens
  // inside it. Over the same normalized text the identity is a digest of, so
  // it is the whole document's count once every page's text layer is laid out.
  function pdfWordCount(pages) {
    return (pdfNormalizedText(pages).match(/[\p{L}\p{N}][\p{L}\p{N}'’\-]*/gu) || []).length;
  }

  // A PDF date string — `D:YYYYMMDDHHmmSS+HH'mm'`, every part after the year
  // optional — as YYYY-MM-DD (or YYYY-MM, or YYYY, as far as it goes). '' for
  // anything that is not one. This is the file's CreationDate, the nearest
  // thing a PDF has to a publication date; the reading log calls it Published.
  function pdfDate(raw) {
    const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?/.exec(String(raw == null ? '' : raw).trim());
    if (!m) return '';
    const y = Number(m[1]), mo = m[2] ? Number(m[2]) : 0, d = m[3] ? Number(m[3]) : 0;
    if (y < 1900 || y > 2999) return '';
    if (!mo || mo > 12) return m[1];
    const ym = m[1] + '-' + m[2];
    return d && d <= 31 ? ym + '-' + m[3] : ym;
  }

  // the site a local PDF files under: 'sha256' is what siteOf() would say about
  // the pseudo-url's hostname, and that is a number, not a place
  const LOCAL_PDF_SITE = 'local pdf';

  // Bytes → lowercase hex. crypto.subtle.digest hands back an ArrayBuffer and
  // there is no hex in the platform, so it is written here — pure, and tested
  // against known vectors, because a hex formatter that drops a leading zero
  // produces a DIFFERENT identity for one file in sixteen.
  function bytesToHex(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let out = '';
    for (let i = 0; i < b.length; i++) out += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return out;
  }
  const pdfHashUrl = hex => {
    const h = String(hex == null ? '' : hex).trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(h) ? PDF_HASH_SCHEME + h : '';
  };

  // WHICH PAGE this viewer is showing, given the source it was opened on and
  // whatever identity the viewer published (`window.__BFP_PDF_IDENT`, computed
  // from the bytes before any of the annotator was loaded — see pdf/viewer.js).
  //
  //   http(s) source            → the url, unchanged, exactly as it always was
  //   file: source + a hash     → the pseudo-url (bfp-pdf://text/… for a
  //                               document with words, bfp-pdf://sha256/… for
  //                               a scan — the viewer decided which)
  //   file: source, no hash     → '' — the bytes could not be read, so there is
  //                               NO identity, and the honest thing is to file
  //                               nothing rather than file it under a path or
  //                               under the extension's own address.
  function pdfIdentity(src, published) {
    const web = httpOnly(src);
    if (web) return web;                       // a url identifies itself
    if (isFileUrl(src) && isPdfIdentUrl(published)) return String(published).trim();
    return '';
  }

  // The name of the file on disk, for a local PDF — the one thing about its
  // location worth keeping, because "which of my PDFs is this" is a question
  // the hash cannot answer. Extension included: it is a file name, not a title.
  function pdfFileName(url) {
    if (!isFileUrl(url)) return '';
    let u;
    try { u = new URL(String(url)); } catch { return ''; }
    let last = (u.pathname || '').split('/').filter(Boolean).pop() || '';
    try { last = decodeURIComponent(last); } catch { /* keep it as it came */ }
    return last.replace(/\s+/g, ' ').trim();
  }

  // A url that a plain .pdf link is behind. Extension-only knowledge: the
  // interception rule keys off exactly this shape, and the toolbar fallback
  // uses it to decide whether to say "this does not look like a PDF".
  const PDF_URL = /^https?:\/\/[^?#]*\.pdf(?:[?#]|$)/i;
  const looksPdfUrl = u => PDF_URL.test(String(u == null ? '' : u).trim());

  // The viewer's own address for a given PDF. Encoded, because this is the one
  // we build ourselves and can afford to.
  function pdfViewerUrl(base, src) {
    return String(base == null ? '' : base) + '?src=' + encodeURIComponent(String(src == null ? '' : src));
  }

  // …and the inverse: which PDF a viewer address is showing, or null for "this
  // is not our viewer".
  //
  // TWO spellings, and the reason is the redirect. declarativeNetRequest
  // substitutes the matched url into the target VERBATIM — it cannot
  // percent-encode — so a PDF url with a `&` in its query would be truncated by
  // any `?src=` parse. The rule therefore writes `#raw=<url>` where nothing
  // follows and no decoding is owed. `?src=` stays for the paths that build the
  // url in JavaScript (the toolbar fallback, the tests), where encoding is free.
  function pdfViewerSrc(href) {
    let u;
    try { u = new URL(String(href == null ? '' : href)); } catch { return null; }
    if (!new RegExp('(?:^|/)' + PDF_VIEWER_PATH.replace('.', '\\.') + '$').test(u.pathname)) return null;
    const hash = u.hash ? u.hash.slice(1) : '';
    if (hash.indexOf('raw=') === 0) return pdfSrcOk(hash.slice(4));
    const q = u.search ? u.search.slice(1) : '';
    const at = q.indexOf('src=');
    if (at === -1) return null;
    // everything after the FIRST src= is the url, ampersands and all
    const raw = q.slice(at + 4);
    let dec = raw;
    try { dec = decodeURIComponent(raw); } catch { dec = raw; }
    return pdfSrcOk(dec);
  }

  // The name of the file, for a PDF that carries no /Title of its own —
  // 'https://arxiv.org/pdf/2401.01234v2.pdf' → '2401.01234v2'. Never a guess
  // dressed up as a title: the viewer prefers the document's own metadata and
  // only falls back to this.
  function pdfNameFromUrl(url) {
    let u;
    try { u = new URL(String(url == null ? '' : url)); } catch { return ''; }
    let last = (u.pathname || '').split('/').filter(Boolean).pop() || '';
    try { last = decodeURIComponent(last); } catch { /* keep it as it came */ }
    return last.replace(/\.pdf$/i, '').replace(/[_+]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // ---- reading the text layer back out ------------------------------------
  // PDF.js emits one <span> per text run and a <br> at every end of line.
  // anchor.js reads the same DOM and folds a <br> to '\n', so lines are the
  // unit both sides agree on: split here, and the snapshot can put the same
  // lines back with <br> and produce a byte-identical normalized string.
  function pdfLayerLines(el) {
    let raw = '';
    (function walk(node) {
      for (let n = node.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) { raw += n.data; continue; }
        if (n.nodeType !== 1) continue;
        if (n.nodeName.toUpperCase() === 'BR') { raw += '\n'; continue; }
        walk(n);
      }
    })(el);
    return raw.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  }

  // [{page, lines}] for every page whose text layer exists, in document order.
  // A page still rendering simply is not here yet — the viewer re-asks as each
  // one lands.
  function pdfPagesFromDom(doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !d.querySelectorAll) return [];
    const out = [];
    const nodes = d.querySelectorAll('[' + PDF_PAGE_ATTR + ']');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const n = parseInt(el.getAttribute(PDF_PAGE_ATTR), 10);
      if (!(n > 0)) continue;
      const layer = el.querySelector('.textLayer');
      out.push({ page: n, lines: layer ? pdfLayerLines(layer) : [] });
    }
    return out;
  }

  // What the bots read. Page markers are not decoration: a reply that says
  // "page 4 contradicts page 2" is only possible if the numbers travelled.
  function pdfContextText(pages, limit) {
    const cap = limit || TEXT_LIMIT;
    const parts = [];
    let size = 0;
    for (const p of pages || []) {
      if (!p || !p.lines || !p.lines.length) continue;
      const block = '[' + pdfPageLabel(p.page).toLowerCase() + ']\n' + p.lines.join('\n');
      size += block.length + 2;
      parts.push(block);
      if (size > cap) break;
    }
    return parts.join('\n\n').slice(0, cap).trimEnd();
  }

  // What a phone reads at /a/<pageKey>. Text only — a snapshot of a PDF is its
  // words, not its typesetting — but the words in the order and the line breaks
  // the viewer showed, under the same page markers, so an anchor made on the
  // Mac is findable on the phone and vice versa. The sanitizer on the way in
  // keeps section/h2/p/br and drops everything else, which is exactly this.
  const escPdf = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  function pdfSnapshotHtml(pages) {
    const parts = [];
    for (const p of pages || []) {
      if (!p || !p.lines || !p.lines.length) continue;
      parts.push('<section><h2>' + escPdf(pdfPageLabel(p.page)) + '</h2><p>' +
        p.lines.map(escPdf).join('<br>') + '</p></section>');
    }
    return parts.join('\n');
  }

  // Which page a DOM node sits on (1-based), or 0 for "not on a page".
  function pdfPageOfNode(node) {
    for (let n = node; n; n = n.parentNode || n.host) {
      if (n.nodeType === 1 && n.hasAttribute && n.hasAttribute(PDF_PAGE_ATTR)) {
        const v = parseInt(n.getAttribute(PDF_PAGE_ATTR), 10);
        return v > 0 ? v : 0;
      }
    }
    return 0;
  }

  const PDF = {
    name: 'pdf',
    match(url) {
      const src = pdfViewerSrc(url);
      return src ? { src } : null;
    },
    create(hit, env) {
      const src = (hit && hit.src) || String(hit || '');
      const docTitle = (env && env.documentTitle) ||
        (() => (typeof document !== 'undefined' ? document.title : ''));
      const dom = (env && env.doc) || null;
      const pages = () => pdfPagesFromDom(dom);
      // The identity was decided BEFORE any of this was loaded: pdf/viewer.js
      // hashes a local file's bytes and publishes the answer, then injects the
      // annotator. This adapter only ever READS that decision — one place makes
      // it, one place reports it (see pdfIdentity).
      const published = (env && env.identity) ||
        (typeof window !== 'undefined' ? window.__BFP_PDF_IDENT : '') || '';
      const ident = pdfIdentity(src, published);
      const local = isPdfIdentUrl(ident);
      const fileName = pdfFileName(src);

      const ad = {
        name: 'pdf',
        // …and this one is a PDF wherever it came from: the viewer's own url
        // says nothing about it (see `identityHref` below), so the adapter is
        // the only honest source for the record's kind
        kind: 'pdf',
        // the whole point: the record is the DOCUMENT's, not the viewer's —
        // the original url for a web PDF, the hash of the bytes for a local one
        identityHref: ident,
        // …and the site is the identity's, which for a hash is not a place at
        // all: siteOf() would read the pseudo-url's hostname and file the page
        // under "sha256". '' means "use the hostname", exactly as before.
        site: local ? LOCAL_PDF_SITE : '',
        // the one thing about a local file's LOCATION worth keeping: what it is
        // called. It rides POST /page and comes out in the Obsidian note, so a
        // reader can find the file again; the path never leaves this machine.
        fileName: local ? fileName : '',
        local,
        src,
        // the text layer is real text nodes, so everything the extension does
        // to an article works here unchanged
        // …and an orphan here is a local verdict, never a report. A PDF's
        // pages arrive one at a time (and a scan's never do), so "I cannot
        // find it" means "not yet" far more often than it means "gone".
        // …and this is the one document kind with a SECOND tool. A PDF is what
        // gets marked up — Acrobat's highlight and Acrobat's strikeout — and
        // the file can carry both back out as real annotations. An article has
        // nowhere to put a strikeout and nobody expecting one, so its pill
        // keeps the single comment button it has always had.
        capabilities: { highlights: true, strike: true, textFallback: false, reportOrphans: false },
        lastError: '',
        // what the reader is told when there is no text to send — the same
        // sentence the viewer prints over the page itself
        contextNote: 'this PDF has no selectable text (it looks like a scan), so the bots cannot read it',
        // The DOCUMENT's own name — its /Title, else the file name — which the
        // viewer publishes on `window.__BFP_PDF_TITLE`. Deliberately not
        // document.title: once a page can be RENAMED, the tab shows the
        // reader's name for it, and this must keep reporting the scraped one or
        // a rename would be written back as the page's own name and could never
        // be cleared. (document.title is still the fallback, which is what the
        // harness and any future viewer-less caller use.)
        title: () => String(
          (typeof window !== 'undefined' && window.__BFP_PDF_TITLE) || docTitle() || ''
        ).trim() || pdfNameFromUrl(src),
        pageOf(node) { try { return pdfPageOfNode(node); } catch { return 0; } },
        snapshotHtml() { return pdfSnapshotHtml(pages()); },
        // What the Obsidian export sends beside the url, for the reading log
        // (export.mjs, logExportedPaper): the word count of the text layer as
        // it stands, and the document's own date, which the viewer publishes
        // from its metadata. Either may be missing; the companion copes.
        exportFacts() {
          let words = 0;
          try { words = pdfWordCount(pages()); } catch { words = 0; }
          const published = String(
            (typeof window !== 'undefined' && window.__BFP_PDF_DATE) || '').trim();
          return { ...(words > 0 ? { words } : {}), ...(published ? { published } : {}) };
        },
        async articleText() {
          ad.lastError = '';
          const text = pdfContextText(pages(), TEXT_LIMIT);
          if (text) return text;
          ad.lastError = 'this PDF has no selectable text — it is a scan, and there is no OCR here';
          return '';
        },
      };
      return ad;
    },
  };

  // ---- books (EPUB) -------------------------------------------------------
  //
  // An EPUB is read in the extension's own viewer (epub/viewer.html), which
  // renders the WHOLE book into the page as one <section data-bfp-chapter> per
  // spine document, in reading order. Every highlight, anchor and snapshot
  // therefore works on ordinary DOM text exactly as on an article, and this
  // adapter's jobs are the three things an article does not have:
  //
  //   identity  the record is the BOOK's, not the file's: epub/epub.js decides
  //             `bfp-book://isbn/<isbn>` (or `id/<sha256>` for a DOI/UUID, or
  //             `text/<sha256>` for a book with no usable identifier) BEFORE
  //             the annotator is loaded and publishes it on
  //             window.__BFP_BOOK_IDENT, as the PDF viewer does for a local
  //             file. A path is never an identity.
  //   chapter   whereOf(node) → the chapter's title (the drawer's "§" line),
  //             its 1-based place in the reading order and its spine href.
  //   text      the snapshot is one <section data-bfp-n="N"><h2>title</h2><p>…</p>…</section>
  //             per chapter or contents entry (N is the chapter's place in the
  //             reading order; the title is the book's own contents entry, numbered
  //             "…, part 2" where files share one), a <p> per paragraph; capped
  //             (BOOK_SNAPSHOT_MAX) so a long book cannot exceed what the companion
  //             accepts, and a closing section says so if it ever is; the
  //             inline first-turn context is the chapter in view.
  //   figures   a picture inside the book is one line in its chapter,
  //             `[figure fig-<hash>.png: alt]`, where the file is one the viewer
  //             has posted to the companion (the viewer's `figures` map, zip
  //             path → name); the companion turns the bare name into the
  //             folder-relative path. A picture it did not post is no line.
  const BOOK_VIEWER_PATH = 'epub/viewer.html';
  const BOOK_CH_ATTR = 'data-bfp-chapter';
  // the shape of a book identity; epub/epub.js (BOOK_IDENT_RE) holds the twin
  const BOOK_IDENT_RE = /^bfp-book:\/\/(?:isbn\/(?:\d{13}|\d{9}[0-9X])|(?:id|text)\/[0-9a-f]{64})$/;
  const isBookIdentUrl = u => BOOK_IDENT_RE.test(String(u == null ? '' : u).trim());
  // UTF-8 bytes of HTML a book's snapshot may be; the companion accepts 24 MiB of a book's (sanitize.mjs BOOK_SNAPSHOT_MAX), so this
  // is under it with room for what its sanitiser re-escapes. (It was 1.2 MB, which a novel does not fit.)
  const BOOK_SNAPSHOT_MAX = 20000000;
  // Bump when the SHAPE of the snapshot changes (headings, figure lines): a book
  // saved under an older shape is then saved again on its next opening.
  const BOOK_SNAPSHOT_VERSION = 'b3';
  // …and a paper's (a PDF's): bump when pdfSnapshotHtml's shape changes, so a saved paper is saved again
  const PDF_SNAPSHOT_VERSION = 'p1';
  // The figure limits the viewer applies BEFORE sending (the companion holds its
  // own, store.mjs BOOK_FIGURE_*, and they are the ones that bind): raster types
  // only — never SVG or anything a browser could run — and no icons or rules.
  const BOOK_FIGURE_TYPES = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
  const BOOK_FIGURE_MIN_BYTES = 2048;
  const BOOK_FIGURE_MAX_BYTES = 2 * 1024 * 1024;
  const BOOK_FIGURES_MAX_COUNT = 300;
  const BOOK_FIGURES_MAX_TOTAL = 40 * 1024 * 1024;
  // a book's own cover picture, sent once with its save (the companion holds its own cap, library-cover.mjs COVER_LIMITS.ownBytes)
  const BOOK_COVER_MAX_BYTES = 4 * 1024 * 1024;

  // → null when `href` is not the book viewer; else {src} where src is the
  // http(s)/file url it was opened on, or '' (a book picked or dropped in).
  function bookViewerSrc(href) {
    let u;
    try { u = new URL(String(href == null ? '' : href)); } catch { return null; }
    if (!new RegExp('(?:^|/)' + BOOK_VIEWER_PATH.replace('.', '\\.') + '$').test(u.pathname)) return null;
    const hash = u.hash ? u.hash.slice(1) : '';
    if (hash.indexOf('raw=') === 0) return { src: pdfSrcOk(hash.slice(4)) || '' };
    const q = u.search ? u.search.slice(1) : '';
    const at = q.indexOf('src=');
    if (at === -1) return { src: '' };
    let dec = q.slice(at + 4);
    try { dec = decodeURIComponent(dec); } catch { /* as written */ }
    return { src: pdfSrcOk(dec) || '' };
  }

  // The chapter a DOM node is in: the nearest [data-bfp-chapter] ancestor.
  function bookChapterEl(node) {
    for (let n = node; n; n = n.parentNode || n.host) {
      if (n.nodeType === 1 && n.hasAttribute && n.hasAttribute(BOOK_CH_ATTR)) return n;
    }
    return null;
  }
  // → {index (0-based), href, title} for the chapter holding `node`, or null.
  // `book` is the viewer's published {chapters:[{index,href,title}], marks:{index:[{id,title}]}}.
  function bookWhere(node, book) {
    const el = bookChapterEl(node);
    if (!el) return null;
    const index = parseInt(el.getAttribute(BOOK_CH_ATTR), 10);
    const ch = book && Array.isArray(book.chapters) ? book.chapters[index] : null;
    let title = (ch && ch.title) || '';
    // a file holding several contents entries: the last one above the passage
    const marks = book && book.marks && book.marks[index];
    if (marks && marks.length && node && node.nodeType) {
      // document order, by position in this chapter's own element list
      const els = Array.from(el.querySelectorAll('*'));
      const at = els.indexOf(node.nodeType === 1 ? node : node.parentNode);
      for (const m of marks) {
        const t = el.ownerDocument && el.ownerDocument.getElementById(m.id);
        const ti = t ? els.indexOf(t) : -1;
        if (ti >= 0 && at >= ti) title = m.title;
      }
    }
    return { index, href: (ch && ch.href) || el.getAttribute('data-bfp-href') || '', title: String(title || '').trim() };
  }

  // [{index, title, lines, cuts}] for every chapter in the DOM, in order. `lines` are BLOCKS: one per paragraph, heading, list item,
  // quotation or figure, in the words a browser would lay out. Whitespace in a block is collapsed exactly as a browser collapses it
  // (the newlines an editor soft-wrapped the source at are spaces, not breaks); only a real <br>, or text that is truly
  // preformatted (a <pre>, or computed `white-space: pre*`), keeps its line breaks, as "\n" inside the block.
  // `cuts` are the places in the chapter where the book's own contents list starts a new entry: [{at (a block number), title}].
  const BOOK_BLOCK = /^(?:ADDRESS|ASIDE|BLOCKQUOTE|CAPTION|DD|DETAILS|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|OL|P|PRE|SECTION|SUMMARY|TABLE|TR|UL)$/;
  const BOOK_PRE_TAG = /^(?:PRE|LISTING|XMP|TEXTAREA|PLAINTEXT)$/;
  // is this element laid out with preformatted white-space? The computed style where the page has one to ask (the viewer's own
  // stylesheet and the browser's defaults decide), else what an element is by name or says inline.
  function bookIsPre(n) {
    try {
      const v = n.ownerDocument && n.ownerDocument.defaultView;
      const w = v && typeof v.getComputedStyle === 'function' ? v.getComputedStyle(n).whiteSpace : '';
      if (w) return /^(?:pre|break-spaces)/.test(w);
    } catch (_) { /* ask the markup */ }
    if (BOOK_PRE_TAG.test(String(n.nodeName).toUpperCase())) return true;
    const st = n.getAttribute && n.getAttribute('style');
    return !!st && /white-space\s*:\s*(?:pre|break-spaces)/i.test(st);
  }
  function bookWalk(el, figures, markTitles) {
    const lines = [];
    const cuts = [];
    let cur = '';
    const flush = () => {
      if (!cur) return;
      const pieces = cur.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
      cur = '';
      if (pieces.length) lines.push(pieces.join('\n'));
    };
    (function walk(node, pre) {
      for (let n = node.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          // a soft hyphen is shown only at a line end, and there is none here
          const t = String(n.data).replace(/­/g, '');
          cur += pre ? t.replace(/\r\n?/g, '\n') : t.replace(/[ \t\r\n\f]+/g, ' ');
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = n.nodeName.toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE') continue;
        if (tag === 'BR') { cur += '\n'; continue; }
        if (tag === 'IMG') {
          flush();
          const name = figures && figures[n.getAttribute('data-bfp-asset') || ''];
          if (name) {
            const alt = String(n.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 200);
            lines.push('[figure ' + name + (alt ? ': ' + alt : '') + ']');
          }
          continue;
        }
        const mark = markTitles && n.getAttribute ? markTitles.get(n.getAttribute('id') || '') : undefined;
        if (mark !== undefined) { flush(); cuts.push({ at: lines.length, title: mark }); }
        const block = BOOK_BLOCK.test(tag);
        if (block) flush();
        walk(n, pre || bookIsPre(n));
        if (block) flush();
        else if (tag === 'TD' || tag === 'TH') cur += ' ';
      }
    })(el, false);
    flush();
    return { lines, cuts };
  }
  function bookLines(el, figures) { return bookWalk(el, figures, null).lines; }
  function bookChaptersFromDom(doc, book) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !d.querySelectorAll) return [];
    return Array.from(d.querySelectorAll('[' + BOOK_CH_ATTR + ']')).map(el => {
      const index = parseInt(el.getAttribute(BOOK_CH_ATTR), 10);
      const ch = book && Array.isArray(book.chapters) ? book.chapters[index] : null;
      const marks = book && book.marks && book.marks[index];
      const w = bookWalk(el, book && book.figures, marks && marks.length ? new Map(marks.map(m => [m.id, m.title])) : null);
      return { index, title: (ch && ch.title) || 'Section ' + (index + 1), lines: w.lines, cuts: w.cuts };
    }).filter(c => c.index >= 0);
  }

  // The saved sections: one per chapter, or per contents entry where a file holds several, each {ch (the chapter's number in the
  // reading order), title, lines}. A title several consecutive sections share (one "Book" over three files) is numbered: "Book 1, part 2".
  function bookSections(chapters) {
    const out = [];
    for (const c of chapters || []) {
      if (!c || !c.lines || !c.lines.length) continue;
      const base = String(c.title || '').replace(/\s+/g, ' ').trim() || 'Section ' + (Number(c.index) + 1);
      const at = [];
      for (const k of (c.cuts || []).slice().sort((x, y) => x.at - y.at)) {
        if (k.at >= c.lines.length) continue;
        if (at.length && at[at.length - 1].at === k.at) at[at.length - 1] = k;
        else at.push(k);
      }
      if (!at.length || at[0].at > 0) at.unshift({ at: 0, title: base });
      at.forEach((k, i) => {
        const lines = c.lines.slice(k.at, i + 1 < at.length ? at[i + 1].at : c.lines.length);
        if (lines.length) out.push({ ch: Number(c.index) + 1, title: String(k.title || '').replace(/\s+/g, ' ').trim() || base, lines });
      });
    }
    for (let i = 0; i < out.length;) {
      let j = i + 1;
      while (j < out.length && out[j].title === out[i].title) j++;
      if (j - i > 1) for (let k = i; k < j; k++) out[k].title += ', part ' + (k - i + 1);
      i = j;
    }
    return out;
  }
  // UTF-8 bytes of a string, counted without making a copy (the cap is in bytes: it is the companion's)
  function utf8Len(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : (c >= 0xd800 && c <= 0xdbff) ? (i++, 4) : 3;
    }
    return n;
  }
  // The snapshot: one <section data-bfp-n="chapter"> per saved section, one <p> per block (a real <br> stays a <br>). Whole, unless
  // it cannot be: a book past the cap is cut at a block, and a closing section says plainly that the copy stops there.
  function bookSnapshotHtml(chapters, max) {
    const cap = max || BOOK_SNAPSHOT_MAX;
    const mb = Math.round(cap / 1048576 * 10) / 10;
    const notice = '<section><h2>Truncated</h2><p>The saved copy of this book stops here: the book is longer than the largest copy that can be saved (about '
      + mb + ' MB of text), so everything after this point is NOT in this copy.</p></section>';
    const reserve = notice.length + 8;
    const parts = [];
    let size = 0;
    let cut = false;
    for (const s of bookSections(chapters)) {
      const head = '<section data-bfp-n="' + s.ch + '"><h2>' + escPdf(s.title) + '</h2>';
      const body = [];
      let used = size + utf8Len(head) + 12 + reserve;
      for (const l of s.lines) {
        const p = '<p>' + escPdf(l).replace(/\n/g, '<br>') + '</p>';
        const n = utf8Len(p);
        if (used + n > cap) { cut = true; break; }
        body.push(p);
        used += n;
      }
      if (body.length) { parts.push(head + body.join('') + '</section>'); size = used - reserve; }
      if (cut) break;
    }
    if (cut) parts.push(notice);
    return parts.join('\n');
  }
  // What the bots read inline on a first turn: the chapter in view, labelled.
  function bookContextText(chapter, limit) {
    if (!chapter || !chapter.lines || !chapter.lines.length) return '';
    return ('[chapter: ' + chapter.title + ']\n' + chapter.lines.join('\n')).slice(0, limit || TEXT_LIMIT).trimEnd();
  }

  const BOOK = {
    name: 'book',
    match(url) {
      const hit = bookViewerSrc(url);
      return hit ? { src: hit.src } : null;
    },
    create(hit, env) {
      const src = (hit && hit.src) || '';
      // read at the moment of asking: the viewer publishes these before the annotator loads, but the current chapter changes as the reader scrolls
      const W = () => (typeof window !== 'undefined' ? window : {});
      const published = (env && env.identity) || W().__BFP_BOOK_IDENT || '';
      const ident = isBookIdentUrl(published) ? String(published).trim() : '';
      const info = () => (env && env.book) || W().__BFP_BOOK || null;
      const dom = (env && env.doc) || null;
      const ad = {
        name: 'book',
        kind: 'book',
        identityHref: ident,
        // 'isbn' and 'sha256' are not places; the record files under "book"
        site: 'book',
        // only the NAME of the file it was read from, never a path
        fileName: (info() && info().file) || pdfFileName(src),
        local: true,
        src,
        // the whole book is in the DOM, so a lost anchor is real — but it is
        // only ever badged here, as for a PDF, never reported
        capabilities: { highlights: true, strike: false, textFallback: false, reportOrphans: false },
        lastError: '',
        contextNote: 'this book has no readable text, so the bots cannot read it',
        title: () => String((info() && info().title) || W().__BFP_BOOK_TITLE ||
          (typeof document !== 'undefined' ? document.title : '') || '').trim(),
        // what the record keeps beside the title (POST /page)
        articleMeta() {
          const i = info() || {};
          return { title: String(i.title || '').slice(0, 300), author: String(i.authorLine || '').slice(0, 300),
            published: String(i.published || '').slice(0, 80) };
        },
        pageExtras() {
          const i = info() || {};
          return { book: { authors: i.authors || [], identifier: i.identifier || '' } };
        },
        // where a passage is: the chapter, for the drawer's "§" line and the record
        whereOf(node) {
          const w = bookWhere(node, info());
          return w ? { section: w.title, chapter_no: w.index + 1, chapter_href: w.href } : null;
        },
        // the book's cap is its own: the generic one (content.js SNAP_MAX) is for an article
        snapshotMax: BOOK_SNAPSHOT_MAX,
        snapshotHtml() { return bookSnapshotHtml(bookChaptersFromDom(dom, info())); },
        async articleText() {
          ad.lastError = '';
          const chs = bookChaptersFromDom(dom, info());
          if (!chs.length) { ad.lastError = 'this book has no readable text'; return ''; }
          // the chapter in view, as the viewer reports it
          const cur = Number(W().__BFP_BOOK_CURRENT) || 0;
          const text = bookContextText(chs.find(c => c.index === cur) || chs[0], TEXT_LIMIT);
          if (!text) ad.lastError = 'this book has no readable text';
          return text;
        },
      };
      return ad;
    },
  };

  // ---- Condé Nast (preloaded-state sites) ---------------------------------
  //
  // The New Yorker, Wired, Vanity Fair and the rest of the Condé Nast stable
  // serve an <article> holding the headline and a ~300-character stub of the
  // body, then fill the body in from script AFTER deciding whether the reader
  // may see it. A capture made at load — or ever, for a reader who is not
  // subscribed — is a headline and a "Save this story" button, and the bots
  // said so: "the saved copy cuts off after the headline".
  //
  // The whole piece is in the page all along, though: the server writes it into
  // an inline script as `window.__PRELOADED_STATE__ = {…};`, plain JSON after
  // the `=`. A content script cannot read the page's window (it runs in an
  // isolated world), but it can read the script's TEXT and parse it, which is
  // what this does — no injected script, no page-world bridge.
  //
  // The body is `transformed.article.body`, a JSON-ML tree: every element is
  // `[tag, attrs?, ...children]`, where attrs is a plain object (absent when
  // the second slot is already a child) and a child is a string or another
  // element. Paragraphs are `["p", {…}, "text", ["a", {href}, "link"], …]`.
  //
  // Everything here fails to '' — no script, unparseable JSON, a body of the
  // wrong shape, a state left over from the previous article after an in-site
  // navigation — and '' sends content.js down its ordinary path, because these
  // are ordinary pages: highlights stay on, and anchoring is by quoted words,
  // which are the same words the site renders.
  const CONDE_NAST_HOSTS = [
    'newyorker.com', 'wired.com', 'vanityfair.com', 'vogue.com', 'gq.com',
    'bonappetit.com', 'architecturaldigest.com', 'cntraveler.com', 'allure.com',
    'epicurious.com',
  ];
  function condeNastHost(url) {
    let h = '';
    try { h = new URL(String(url)).hostname.toLowerCase(); } catch { return ''; }
    for (const d of CONDE_NAST_HOSTS) if (h === d || h.endsWith('.' + d)) return d;
    return '';
  }

  const PRELOAD_MARK = '__PRELOADED_STATE__';
  const PRELOAD_HEAD = /^\s*window\.__PRELOADED_STATE__\s*=\s*/;
  // The state object, from the TEXT of the page's inline scripts, or null.
  function preloadedState(scriptTexts) {
    for (const t of scriptTexts || []) {
      const s = String(t == null ? '' : t);
      if (!s.includes(PRELOAD_MARK)) continue;
      const m = PRELOAD_HEAD.exec(s);
      if (!m) continue;
      const json = s.slice(m[0].length).trim().replace(/;\s*$/, '');
      try {
        const o = JSON.parse(json);
        if (o && typeof o === 'object') return o;
      } catch { /* not plain JSON: the generic path it is */ }
    }
    return null;
  }

  const isAttrs = x => !!x && typeof x === 'object' && !Array.isArray(x);
  const kidsOf = n => (Array.isArray(n) ? n.slice(isAttrs(n[1]) ? 2 : 1) : []);
  const attrsOf = n => (Array.isArray(n) && isAttrs(n[1]) ? n[1] : {});
  const tagOf = n => (Array.isArray(n) ? String(n[0] || '').toLowerCase() : '');

  // What is never the prose: ads, sign-up boxes, pictures, and the embeds
  // that are not text. A "callout" embed is a drop-cap paragraph and IS prose.
  const CN_SKIP = new Set(['ad', 'cm-unit', 'figure', 'figcaption', 'img', 'picture',
    'video', 'audio', 'iframe', 'aside', 'script', 'style', 'svg', 'button', 'form']);
  function cnSkip(n) {
    const t = tagOf(n);
    if (CN_SKIP.has(t) || t.includes('newsletter')) return true;
    if (t === 'inline-embed') return !/^callout/i.test(String(attrsOf(n).type || ''));
    return false;
  }
  const CN_BLOCK = new Set(['p', 'h2', 'h3', 'h4', 'h5', 'h6', 'li']);
  const CN_INLINE_KEEP = { em: 'em', i: 'em', strong: 'strong', b: 'strong' };

  const escCn = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tidy = s => String(s || '').replace(/[ \t\r\f\v ]+/g, ' ').replace(/ *\n */g, '\n').trim();

  // One block's words, as text and as HTML. A block nested in a block (a <p>
  // inside an <li>) is flattened into it: the words matter, the nesting not.
  function cnInline(n, out) {
    if (typeof n === 'string' || typeof n === 'number') {
      out.text += String(n); out.html += escCn(String(n)); return;
    }
    if (!Array.isArray(n) || cnSkip(n)) return;
    const t = tagOf(n);
    if (t === 'br') { out.text += '\n'; out.html += '<br>'; return; }
    let open = '', close = '';
    if (t === 'a') {
      const href = String(attrsOf(n).href || '');
      if (/^https?:\/\//i.test(href)) { open = '<a href="' + escCn(href) + '">'; close = '</a>'; }
    } else if (CN_INLINE_KEEP[t]) {
      open = '<' + CN_INLINE_KEEP[t] + '>'; close = '</' + CN_INLINE_KEEP[t] + '>';
    }
    out.html += open;
    for (const c of kidsOf(n)) cnInline(c, out);
    out.html += close;
  }

  // The body as a list of blocks: [{tag, text, html}], in reading order.
  function cnBlocks(body) {
    const blocks = [];
    function walk(n) {
      if (!Array.isArray(n) || cnSkip(n)) return;
      const t = tagOf(n);
      if (CN_BLOCK.has(t)) {
        const o = { text: '', html: '' };
        for (const c of kidsOf(n)) cnInline(c, o);
        const text = tidy(o.text);
        if (text) blocks.push({ tag: t === 'li' ? 'p' : t, text, html: o.html.trim() });
        return;
      }
      if (t === 'blockquote') {
        const before = blocks.length;
        const kids = kidsOf(n);
        // a quotation of bare words, with no <p> in it, is one paragraph
        if (kids.some(c => typeof c === 'string')) walk(['p', ...kids]);
        else for (const c of kids) walk(c);
        const inner = blocks.splice(before);
        if (inner.length) {
          blocks.push({ tag: 'blockquote', text: inner.map(b => b.text).join('\n\n'),
            html: inner.map(b => '<' + b.tag + '>' + b.html + '</' + b.tag + '>').join('') });
        }
        return;
      }
      for (const c of kidsOf(n)) walk(c);   // div, section, a callout embed…
    }
    walk(body);
    return blocks;
  }

  // The parts of a piece that are not its body, from the header the site drew
  // from. "dangerous" is Condé Nast's word for "may hold markup": stripped.
  const stripTags = s => tidy(String(s == null ? '' : s).replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&rsquo;/g, '’').replace(/&lsquo;/g, '‘')
    .replace(/&ldquo;/g, '“').replace(/&rdquo;/g, '”').replace(/&mdash;/g, '—'));

  // {hed, dek, byline, blocks} for the piece in `state`, or null when the
  // state is not a Condé Nast article (or is one for some OTHER page: an
  // in-site navigation leaves the first article's script in the document).
  function cnPiece(state, locationHref) {
    const art = state && state.transformed && state.transformed.article;
    if (!art || !Array.isArray(art.body)) return null;
    const canon = state.transformed.head && state.transformed.head.canonicalUrl;
    if (canon && locationHref) {
      try {
        const a = new URL(String(canon), String(locationHref)).pathname.replace(/\/+$/, '');
        const b = new URL(String(locationHref)).pathname.replace(/\/+$/, '');
        if (a !== b) return null;
      } catch { /* an unreadable canonical decides nothing */ }
    }
    const blocks = cnBlocks(art.body);
    if (!blocks.length) return null;
    const hp = isAttrs(art.headerProps) ? art.headerProps : {};
    const authors = ((hp.contributors && hp.contributors.author && hp.contributors.author.items) || [])
      .map(a => stripTags(a && a.name)).filter(Boolean);
    return {
      hed: stripTags(hp.dangerousHed),
      dek: stripTags(hp.dangerousDek),
      byline: authors.length ? 'By ' + authors.join(', ') : '',
      blocks,
    };
  }

  function pieceText(piece, limit) {
    if (!piece) return '';
    const head = [piece.hed, piece.dek, piece.byline].filter(Boolean);
    const all = head.concat(piece.blocks.map(b => b.text)).join('\n\n');
    return all.slice(0, limit || TEXT_LIMIT).trimEnd();
  }

  function pieceHtml(piece) {
    if (!piece) return '';
    const out = [];
    if (piece.hed) out.push('<h1>' + escCn(piece.hed) + '</h1>');
    if (piece.dek) out.push('<p><em>' + escCn(piece.dek) + '</em></p>');
    if (piece.byline) out.push('<p>' + escCn(piece.byline) + '</p>');
    for (const b of piece.blocks) {
      out.push(b.tag === 'blockquote'
        ? '<blockquote>' + b.html + '</blockquote>'
        : '<' + b.tag + '>' + b.html + '</' + b.tag + '>');
    }
    return '<article>' + out.join('\n') + '</article>';
  }

  // the page's inline scripts, as text — only the one that can hold the state
  function inlineScriptTexts(mark) {
    if (typeof document === 'undefined' || !document.querySelectorAll) return [];
    const out = [];
    for (const s of document.querySelectorAll('script:not([src])')) {
      const t = s.textContent || '';
      if (t.includes(mark)) out.push(t);
    }
    return out;
  }

  // One factory for every preloaded-state site: how to find the site, which
  // script to read, how to parse it and how to turn it into a piece.
  function preloadAdapter(spec) {
    return {
      name: spec.name,
      match(url) {
        const host = spec.host(url);
        return host ? { host } : null;
      },
      create(hit, env) {
        const scripts = (env && env.scripts) || (() => inlineScriptTexts(spec.mark));
        const href = (env && env.locationHref) ||
          (() => (typeof location !== 'undefined' ? location.href : ''));
        // Parsed once per (address, script text): the state is a few hundred
        // KB of JSON and the headline is asked for often. The key is the
        // address plus the scripts' lengths, so an in-site navigation — which
        // the canonical check exists to catch — is never served the old piece.
        let memo = { key: null, piece: null, err: '' };
        const piece = () => {
          let texts = [];
          try { texts = scripts() || []; } catch { texts = []; }
          const key = href() + '|' + texts.map(t => String(t).length).join(',');
          if (memo.key !== key) {
            let st = null, p = null;
            try { st = spec.parse(texts); p = st ? spec.piece(st, href()) : null; } catch { p = null; }
            memo = { key, piece: p, err: !st ? 'no ' + spec.mark + ' script on this page'
              : (!p ? 'the preloaded state holds no article body for this page' : '') };
          }
          if (memo.err) ad.lastError = memo.err;
          return memo.piece;
        };
        const ad = {
          name: spec.name,
          kind: 'article',
          host: hit && hit.host,
          // an ordinary page: real text nodes, real highlights, and '' from
          // either reader below means "do what you would have done anyway"
          capabilities: { highlights: true },
          lastError: '',
          title() { const p = piece(); return (p && p.hed) || ''; },
          async articleText() { ad.lastError = ''; return pieceText(piece(), TEXT_LIMIT); },
          snapshotHtml() { ad.lastError = ''; return pieceHtml(piece()); },
        };
        return ad;
      },
    };
  }

  const CONDE_NAST = preloadAdapter({
    name: 'condenast', host: condeNastHost, mark: PRELOAD_MARK,
    parse: preloadedState, piece: cnPiece,
  });

  // ---- The New York Times (the same idea, a different tree) ---------------
  //
  // A metered or gated NYT article renders a handful of paragraphs into
  // `section[name="articleBody"]` and stops; the rest of the piece sits in
  // the page as `window.__preloadedData = {…};`. Two differences from Condé
  // Nast: the script is NOT quite JSON (bare `undefined` values appear in it,
  // which JSON.parse refuses, so they are read as null), and the body is a
  // list of typed blocks rather than JSON-ML:
  //
  //   loaderData.data.article = { headline: {default}, summary, url,
  //     bylines: [{renderedRepresentation: "By …"}],
  //     sprinkledBody: { content: [ {__typename: 'ParagraphBlock',
  //       content: [ {__typename: 'TextInline', text, formats: [
  //         {__typename: 'LinkFormat', url} | 'BoldFormat' | 'ItalicFormat' ]},
  //         {__typename: 'LineBreakInline'} ]}, 'Heading2Block', 'BlockquoteBlock'
  //       (paragraphs inside), and the rest — Dropzone (ads), ImageBlock,
  //       HeaderBasicBlock (the header, read from the fields above) — skipped ] } }
  //
  // It produces the same {hed, dek, byline, blocks} a Condé Nast piece does,
  // so the text and the snapshot are written by the same two functions.
  const NYT_HOSTS = ['nytimes.com'];
  function nytHost(url) {
    let h = '';
    try { h = new URL(String(url)).hostname.toLowerCase(); } catch { return ''; }
    for (const d of NYT_HOSTS) if (h === d || h.endsWith('.' + d)) return d;
    return '';
  }
  const NYT_MARK = '__preloadedData';
  const NYT_HEAD = /^\s*window\.__preloadedData\s*=\s*/;
  // `undefined` is only ever a VALUE here; read it as null wherever it stands
  // OUTSIDE a string. A scan, not a regex: the prose itself can say
  // "x: undefined," and the words must arrive as written.
  function nullUndefined(src) {
    const s = String(src);
    let out = '', i = 0, from = 0, inStr = false;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (inStr) {
        if (c === 92) { i += 2; continue; }          // backslash: skip the escaped char
        if (c === 34) inStr = false;                 // closing quote
        i++; continue;
      }
      if (c === 34) { inStr = true; i++; continue; }
      if (c === 117 && s.startsWith('undefined', i)) {  // 'u'
        out += s.slice(from, i) + 'null';
        i += 9; from = i; continue;
      }
      i++;
    }
    return out + s.slice(from);
  }
  function nytPreloaded(scriptTexts) {
    for (const t of scriptTexts || []) {
      const s = String(t == null ? '' : t);
      if (!s.includes(NYT_MARK)) continue;
      const m = NYT_HEAD.exec(s);
      if (!m) continue;
      const json = s.slice(m[0].length).trim().replace(/;\s*$/, '');
      for (const attempt of [json, () => nullUndefined(json)]) {
        try {
          const o = JSON.parse(typeof attempt === 'function' ? attempt() : attempt);
          if (o && typeof o === 'object') return o;
        } catch { /* next attempt, then the generic path */ }
      }
    }
    return null;
  }

  // one inline run, as text and html
  function nytInline(n, out) {
    if (!n || typeof n !== 'object') return;
    if (n.__typename === 'LineBreakInline') { out.text += '\n'; out.html += '<br>'; return; }
    if (typeof n.text !== 'string') {
      // a nested run (rare), read through
      for (const c of Array.isArray(n.content) ? n.content : []) nytInline(c, out);
      return;
    }
    let open = '', close = '';
    for (const f of Array.isArray(n.formats) ? n.formats : []) {
      const k = f && f.__typename;
      if (k === 'LinkFormat' && /^https?:\/\//i.test(String(f.url || ''))) {
        open = '<a href="' + escCn(f.url) + '">' + open; close = close + '</a>';
      } else if (k === 'BoldFormat') { open += '<strong>'; close = '</strong>' + close; }
      else if (k === 'ItalicFormat') { open += '<em>'; close = '</em>' + close; }
    }
    out.text += n.text;
    out.html += open + escCn(n.text) + close;
  }
  const NYT_BLOCK = { ParagraphBlock: 'p', Heading2Block: 'h2', Heading3Block: 'h3', Heading4Block: 'h4',
    DetailBlock: 'p' };
  function nytBlock(b) {
    const o = { text: '', html: '' };
    for (const c of Array.isArray(b.content) ? b.content : []) nytInline(c, o);
    return o;
  }
  function nytBlocks(content) {
    const blocks = [];
    for (const b of Array.isArray(content) ? content : []) {
      if (!b || typeof b !== 'object') continue;
      const kind = b.__typename;
      if (NYT_BLOCK[kind]) {
        const o = nytBlock(b);
        const text = tidy(o.text);
        if (text) blocks.push({ tag: NYT_BLOCK[kind], text, html: o.html.trim() });
      } else if (kind === 'BlockquoteBlock' || kind === 'PullquoteBlock') {
        if (kind === 'PullquoteBlock') continue;    // a repeat of the prose, for show
        const inner = nytBlocks((b.content || []).map(c => (c && c.__typename ? c : Object.assign({ __typename: 'ParagraphBlock' }, c))));
        if (inner.length) {
          blocks.push({ tag: 'blockquote', text: inner.map(x => x.text).join('\n\n'),
            html: inner.map(x => '<' + x.tag + '>' + x.html + '</' + x.tag + '>').join('') });
        }
      }
      // everything else — Dropzone (ads), ImageBlock, HeaderBasicBlock … — is not prose
    }
    return blocks;
  }
  function nytPiece(state, locationHref) {
    const art = state && state.loaderData && state.loaderData.data && state.loaderData.data.article;
    const body = art && art.sprinkledBody && art.sprinkledBody.content;
    if (!art || !Array.isArray(body)) return null;
    if (art.url && locationHref) {
      try {
        const a = new URL(String(art.url), String(locationHref)).pathname.replace(/\/+$/, '');
        const b = new URL(String(locationHref)).pathname.replace(/\/+$/, '');
        if (a !== b) return null;
      } catch { /* an unreadable url decides nothing */ }
    }
    const blocks = nytBlocks(body);
    if (!blocks.length) return null;
    const by = (Array.isArray(art.bylines) ? art.bylines : [])
      .map(b => stripTags(b && b.renderedRepresentation)).filter(Boolean);
    return {
      hed: stripTags(art.headline && (art.headline.default || art.headline.seo)),
      dek: stripTags(art.summary),
      byline: by.join(', '),
      blocks,
    };
  }

  const NYT = preloadAdapter({
    name: 'nyt', host: nytHost, mark: NYT_MARK,
    parse: nytPreloaded, piece: nytPiece,
  });

  // ---- page identity ------------------------------------------------------
  // WHICH page a document is, when the address bar and the document disagree.
  //
  // A site that rewrites its path with history.pushState as you move through a
  // long article (a section per URL) hands the extension a different address
  // every time you land, and every one of those becomes a page of its own with
  // its own annotations. `<link rel="canonical">` is the document's own answer
  // to "what am I", so prefer it — but only where believing it can merge a
  // splinter back into its parent, and never where it could merge two genuinely
  // different articles.
  //
  // Hence the guards, all of them refusals:
  //   • same origin, http(s) only          — a canonical is not a redirect
  //   • never the bare site root           — "/" is a claim about the site
  //   • the location path must be the canonical path with extra characters
  //     glued onto its LAST segment (/post-slug ← /post-slug-section-3), or
  //     exactly equal to it. A canonical that drops whole path segments
  //     (/2026 ← /2026/01/some-article) is a hub page, and believing it would
  //     collapse a month of reading into one record.
  //
  // Returns the href to treat as this page's identity, or null for "no opinion
  // — use the address bar". normUrl is applied by the caller afterwards, so
  // this function never has to agree with anybody's copy of it.
  const CANON_MIN_PREFIX = 8;             // '/post-sl' — shorter is not a slug
  const trimPath = p => String(p || '').replace(/\/+$/, '');
  function canonicalPageUrl(locationHref, canonicalHref) {
    if (!canonicalHref) return null;
    let loc, can;
    try { loc = new URL(String(locationHref)); } catch { return null; }
    // relative canonicals are legal and common ("/post-slug/")
    try { can = new URL(String(canonicalHref), loc.href); } catch { return null; }
    if (!/^https?:$/.test(loc.protocol) || !/^https?:$/.test(can.protocol)) return null;
    if (can.origin !== loc.origin) return null;
    const cPath = trimPath(can.pathname);
    const lPath = trimPath(loc.pathname);
    if (!cPath) return null;                       // the site root claims everything
    if (cPath === lPath) return can.href;          // the same page, said tidily
    if (cPath.length < CANON_MIN_PREFIX) return null;
    if (!lPath.startsWith(cPath)) return null;
    // what the address bar added must live inside the canonical's last segment
    if (lPath.slice(cPath.length).includes('/')) return null;
    return can.href;
  }

  // ---- registry -----------------------------------------------------------

  const REGISTRY = [GDOCS, PDF, BOOK, CONDE_NAST, NYT];

  function pick(url, env) {
    for (const a of REGISTRY) {
      let m;
      try { m = a.match(url); } catch { m = null; }
      if (m) return a.create(m, env);
    }
    return null;
  }

  const api = {
    pick, REGISTRY,
    // pure, for the node tests
    canonicalPageUrl,
    gdocsId, gdocsScope, gdocsExportUrl, gdocsExportUrls, accountFromUrls,
    stripDocsSuffix, cleanExport, looksHtml, looksZip, bytesToBase64, b64Size,
    gdocsSnapshotHtml,
    TEXT_LIMIT, FULL_LIMIT, AUTHUSER_MAX, EXPORT_URL_MAX, PAGE_CREDENTIALS, DOCX_MAX,
    // web PDFs (pure; the DOM readers take a document, so jsdom-free tests
    // hand them a stub)
    looksPdfUrl, pdfViewerUrl, pdfViewerSrc, pdfNameFromUrl, pdfLayerLines,
    pdfPagesFromDom, pdfContextText, pdfSnapshotHtml, pdfPageOfNode,
    pdfPageLabel, PDF_VIEWER_PATH, PDF_PAGE_ATTR,
    // books (EPUB)
    BOOK_VIEWER_PATH, BOOK_CH_ATTR, BOOK_SNAPSHOT_MAX, BOOK_SNAPSHOT_VERSION, PDF_SNAPSHOT_VERSION,
    BOOK_FIGURE_TYPES, BOOK_FIGURE_MIN_BYTES, BOOK_FIGURE_MAX_BYTES, BOOK_FIGURES_MAX_COUNT, BOOK_FIGURES_MAX_TOTAL, BOOK_COVER_MAX_BYTES, isBookIdentUrl, bookViewerSrc, bookWhere,
    bookLines, bookWalk, bookSections, bookChaptersFromDom, bookSnapshotHtml, bookContextText,
    // local PDFs: the durable identity is the words; the byte hash is the
    // scan fallback and the fast-path cache key
    isFileUrl, isPdfHashUrl, isPdfTextUrl, isPdfIdentUrl, bytesToHex,
    pdfHashUrl, pdfTextUrl, pdfNormalizedText, pdfIdentity, pdfFileName,
    // the reading log's two facts about a paper
    pdfWordCount, pdfDate,
    PDF_HASH_SCHEME, PDF_TEXT_SCHEME, LOCAL_PDF_SITE,
    // Condé Nast's preloaded state (pure: script text in, words out)
    CONDE_NAST_HOSTS, condeNastHost, preloadedState, cnBlocks, cnPiece,
    pieceText, pieceHtml,
    // …and the New York Times'
    NYT_HOSTS, nytHost, nytPreloaded, nytBlocks, nytPiece,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BFPAdapters = api;
})(typeof window !== 'undefined' ? window : globalThis);
