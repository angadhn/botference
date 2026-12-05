// hubnotes.js — the owner's existing Discuss notes, shown on a followed post inside their hosted Hub (2026-12-05).
//
// A note made on a post's own page (or on the Hub's copy of it) is kept on that post's PAGE RECORD in the local companion. On a hosted
// Hub page listed in the extension's options (hubbind.js isHubPage), each followed post's text is marked with that record's address
// (data-blyg-page, the same binding a selection uses); this module asks the companion for that record (the same read-only GET /page
// the drawer uses for the current tab, by the post's address) and
//   - highlights each note's quoted passage inside THAT post's text (the index is built from the post's element, not the document),
//   - lists the notes under the post, with a link to open the post's own page.
// Read-only. Nothing is sent to the hosted Hub and nothing is written to the companion. On any page that is not a listed Hub page,
// nothing is read, asked or drawn.
//
// ONE NAMED STATE PER POST: POST_STATES, held in one field (entry.state), moved only by `moveTo`, which refuses an illegal move.
(function (root) {
  'use strict';

  const POST_STATES = Object.freeze(['none', 'loading', 'shown', 'failed']);
  const POST_MOVES = Object.freeze({
    none: ['loading'],
    loading: ['shown', 'failed'],
    shown: ['loading', 'none'],
    failed: ['loading', 'none'],
  });
  function moveTo(entry, next) {
    if (!POST_STATES.includes(next)) throw new Error('unknown post state: ' + next);
    if (!(POST_MOVES[entry.state] || []).includes(next)) throw new Error('illegal post move: ' + entry.state + ' -> ' + next);
    entry.state = next;
    return entry;
  }

  const LIST_CLASS = 'bfp-ui bfp-hubnotes';
  const MAX_SHOWN = 40;

  function noteLine(doc, t) {
    const li = doc.createElement('li');
    li.style.cssText = 'margin:.25em 0';
    const q = doc.createElement('span');
    q.textContent = '“' + String(t.quote || '').slice(0, 160) + '”';
    q.style.fontStyle = 'italic';
    li.appendChild(q);
    const first = Array.isArray(t.msgs) && t.msgs[0] ? String(t.msgs[0].text || '') : '';
    if (first) li.appendChild(doc.createTextNode(' — ' + first.slice(0, 240)));
    const n = Array.isArray(t.msgs) ? t.msgs.length : 0;
    if (n > 1) { const c = doc.createElement('span'); c.textContent = ' (' + n + ' messages)'; c.style.opacity = '.7'; li.appendChild(c); }
    if (t.status && t.status !== 'open') { const c = doc.createElement('span'); c.textContent = ' [' + t.status + ']'; c.style.opacity = '.7'; li.appendChild(c); }
    return li;
  }

  /**
   * @param o.doc       the document
   * @param o.anchor    BFPAnchor
   * @param o.bind      BFPHubBind
   * @param o.hubs      the owner's hosted Hub addresses
   * @param o.href      this page's address
   * @param o.fetchPage (pageUrl) => Promise<record|null>  the companion's page record for that address (read-only); rejects on failure
   */
  function create(o) {
    const doc = o.doc, A = o.anchor;
    const entries = new Map();   // holder element -> { state, page, list }

    function holders() {
      if (!o.bind.isHubPage(o.href, o.hubs)) return [];
      return Array.from(doc.querySelectorAll('[data-blyg-page]')).filter(h => o.bind.bindingOf(h, o.href, o.hubs));
    }

    function clear(entry, holder) {
      A.unpaintHubNotes(holder);
      if (entry.list && entry.list.parentNode) entry.list.parentNode.removeChild(entry.list);
      entry.list = null;
    }

    function show(entry, holder, rec) {
      clear(entry, holder);
      const threads = (rec && Array.isArray(rec.threads) ? rec.threads : []).filter(t => t && t.quote).slice(0, MAX_SHOWN);
      if (!threads.length) return;
      const index = A.buildTextIndex(holder);
      for (const t of threads) {
        const r = A.locate(index.raw, t);
        if (r && r.ok) A.paintHubNote(index, r.start, r.end, t.id);
      }
      const box = doc.createElement('div');
      box.className = LIST_CLASS;
      box.style.cssText = 'font-size:.85em;margin:.5em 0;padding:.4em .6em;border-left:3px solid #d8b400;background:rgba(216,180,0,.08)';
      const head = doc.createElement('div');
      head.appendChild(doc.createTextNode('Your Discuss notes on this post (' + threads.length + ') · '));
      const a = doc.createElement('a');
      a.href = entry.page; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'open the post’s page';
      head.appendChild(a);
      box.appendChild(head);
      const ul = doc.createElement('ul');
      ul.style.cssText = 'margin:.2em 0 0;padding-left:1.2em';
      for (const t of threads) ul.appendChild(noteLine(doc, t));
      box.appendChild(ul);
      holder.parentNode.insertBefore(box, holder.nextSibling);
      entry.list = box;
    }

    async function load(holder, entry) {
      moveTo(entry, 'loading');
      let rec;
      try { rec = await o.fetchPage(entry.page); } catch { moveTo(entry, 'failed'); return; }
      try { show(entry, holder, rec); moveTo(entry, 'shown'); } catch { moveTo(entry, 'failed'); }
    }

    /** Read every post not yet read; resolves when those are done. Idempotent. */
    function scan() {
      const started = [];
      for (const holder of holders()) {
        let entry = entries.get(holder);
        if (!entry) {
          const b = o.bind.bindingOf(holder, o.href, o.hubs);
          entry = { state: 'none', page: b.page, list: null };
          entries.set(holder, entry);
        }
        if (entry.state === 'none') started.push(load(holder, entry));
      }
      return Promise.all(started);
    }

    /** Ask again for every post already read or failed (a note changed). */
    function refresh() {
      const started = [];
      for (const [holder, entry] of entries) if (entry.state === 'shown' || entry.state === 'failed') started.push(load(holder, entry));
      return Promise.all(started);
    }

    const stateOf = holder => (entries.get(holder) || { state: 'none' }).state;
    return { scan, refresh, stateOf };
  }

  const api = { POST_STATES, POST_MOVES, moveTo, create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BFPHubNotes = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : globalThis));
